import type { ConnectorSpec, FrameParams, SolvedFrame } from '../types';

export interface BuildPrintMetrics {
  plateCount: number;
  filamentGrams: number;
  oversizedConnectorIndices: Set<number>;
  bedMm: number;
  exactStlCoverage: number; // 0..1 fraction computed from actual binary STLs
}

/**
 * Computes exact watertight mesh volume (mm³) from a binary STL using the divergence theorem:
 * V = |1/6 * Σ v0 · (v1 × v2)|
 */
export function computeBinaryStlVolumeMm3(stlBytes: Uint8Array): number {
  if (stlBytes.byteLength < 84) return 0;
  const view = new DataView(stlBytes.buffer, stlBytes.byteOffset, stlBytes.byteLength);
  const triCount = view.getUint32(80, true);
  if (84 + triCount * 50 > stlBytes.byteLength) return 0;

  let sum6 = 0;
  let off = 84;
  for (let i = 0; i < triCount; i++) {
    off += 12; // normal
    const x0 = view.getFloat32(off, true);
    const y0 = view.getFloat32(off + 4, true);
    const z0 = view.getFloat32(off + 8, true);
    const x1 = view.getFloat32(off + 12, true);
    const y1 = view.getFloat32(off + 16, true);
    const z1 = view.getFloat32(off + 20, true);
    const x2 = view.getFloat32(off + 24, true);
    const y2 = view.getFloat32(off + 28, true);
    const z2 = view.getFloat32(off + 32, true);
    off += 38; // 36 vertex bytes + 2 attr bytes

    const cx = y1 * z2 - z1 * y2;
    const cy = z1 * x2 - x1 * z2;
    const cz = x1 * y2 - y1 * x2;
    sum6 += x0 * cx + y0 * cy + z0 * cz;
  }
  return Math.abs(sum6) / 6;
}

/**
 * Analytical hollow-sleeve + solid-core volume estimate (mm³) before full SDF STLs are meshed.
 */
export function estimateAnalyticalConnectorVolumeMm3(
  conn: ConnectorSpec,
  params: FrameParams,
): number {
  const isMale = params.joint_style === 'male_plug';
  const isSquare = params.tube_profile === 'square';
  const shapeFactor = isSquare ? 4 : Math.PI;

  const outerR = isMale
    ? Math.max(params.pipe_od_mm * 0.5, 3)
    : params.pipe_od_mm * 0.5 + params.wall_thickness_mm;
  const innerR = isMale
    ? Math.max((params.pipe_id_mm - params.fit_clearance_mm) * 0.5, 2)
    : Math.max(params.pipe_od_mm * 0.5 + params.fit_clearance_mm * 0.5, 2);

  // Core hub sphere/block
  const coreVol = (4 / 3) * Math.PI * Math.pow(outerR * 1.05, 3) * Math.max(1, conn.bridge_nodes.length);

  let branchVol = 0;
  for (const br of conn.branches) {
    if (isMale) {
      const collarLen = Math.max(br.stop_offset_mm - outerR * 0.7, 2);
      const collarVol = shapeFactor * outerR * outerR * collarLen;
      const pegLen = Math.max(br.sleeve_tip_mm - br.stop_offset_mm, 8);
      const pegVol = shapeFactor * innerR * innerR * pegLen;
      branchVol += collarVol + pegVol;
    } else {
      const wallArea = Math.max(1, shapeFactor * (outerR * outerR - innerR * innerR));
      const baseLen = Math.max(br.stop_offset_mm - outerR * 0.85, 2);
      const baseVol = shapeFactor * outerR * outerR * baseLen;
      const sleeveLen = Math.max(br.sleeve_tip_mm - br.stop_offset_mm, 8);
      branchVol += baseVol + wallArea * sleeveLen;
    }
  }

  return coreVol + branchVol;
}

/**
 * Exact 2D shelf bin-packer matching threemf.ts bed layout, plus realistic PLA filament weight
 * (3 perimeters + 25% gyroid infill on tubular hubs ≈ 0.56 effective solid density × 1.24 g/cm³)
 * and per-connector print-bed overflow detection.
 */
export function estimateBuildPrintMetrics(
  frame: SolvedFrame,
  params: FrameParams,
  stlCache: Map<string, Uint8Array>,
  cacheKeyFor: (c: ConnectorSpec) => string,
  getStlSize: (key: string) => [number, number, number] | undefined,
): BuildPrintMetrics {
  const bedMm = Math.max(120, params.printer_bed_mm);
  const margin = 6;
  const gap = 6;
  const usable = bedMm - margin * 2;
  const oversizedConnectorIndices = new Set<number>();

  // Effective PLA mass density for FDM connectors (1.24 g/cm³ × ~0.56 shell+infill fill ratio)
  const PLA_EFFECTIVE_G_PER_MM3 = (1.24 * 0.56) / 1000;

  let totalVolMm3 = 0;
  let exactCount = 0;
  const footprints: { w: number; h: number }[] = [];

  for (const conn of frame.connectors) {
    const key = cacheKeyFor(conn);
    const stl = stlCache.get(key);
    const sz = getStlSize(key);

    if (stl) {
      totalVolMm3 += computeBinaryStlVolumeMm3(stl);
      exactCount++;
    } else {
      totalVolMm3 += estimateAnalyticalConnectorVolumeMm3(conn, params);
    }

    const w = sz ? sz[0] : Math.max(conn.approx_span_mm * 0.80, 26);
    const h = sz ? sz[1] : Math.max(conn.approx_span_mm * 0.72, 24);
    const z = sz ? sz[2] : Math.max(conn.approx_span_mm * 0.48, 20);

    if (w > usable || h > usable || z > usable) {
      oversizedConnectorIndices.add(conn.index);
    }
    footprints.push({ w: Math.min(w, usable), h: Math.min(h, usable) });
  }

  // Shelf-pack footprints (largest height first) to mirror real 3MF plate count
  footprints.sort((a, b) => b.h - a.h || b.w - a.w);
  let plateCount = footprints.length > 0 ? 1 : 0;
  let curX = 0;
  let curY = 0;
  let rowH = 0;

  for (const fp of footprints) {
    if (curX > 0 && curX + gap + fp.w > usable) {
      curX = 0;
      curY += rowH + gap;
      rowH = 0;
    }
    if (curY > 0 && curY + fp.h > usable) {
      plateCount++;
      curX = 0;
      curY = 0;
      rowH = 0;
    }
    curX += (curX > 0 ? gap : 0) + fp.w;
    rowH = Math.max(rowH, fp.h);
  }

  return {
    plateCount,
    filamentGrams: Math.max(1, Math.round(totalVolMm3 * PLA_EFFECTIVE_G_PER_MM3)),
    oversizedConnectorIndices,
    bedMm,
    exactStlCoverage: frame.connectors.length > 0 ? exactCount / frame.connectors.length : 0,
  };
}
