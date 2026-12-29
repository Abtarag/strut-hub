import type { CutGroup, SolvedFrame, StockPipePlan } from '../types';

type EdgeItem = SolvedFrame['edges'][number];

export type UnitMode = 'mm' | 'in';

export interface GroupPaletteEntry {
  stroke: string;
  fill: string;
  text: string;
  hex3d: number;
}

const GROUP_PALETTE: GroupPaletteEntry[] = [
  { stroke: '#2c5e8a', fill: '#eef4fa', text: '#1f496e', hex3d: 0x2c5e8a }, // Steel Blue
  { stroke: '#c85224', fill: '#fdf1eb', text: '#943813', hex3d: 0xd4551f }, // Terracotta
  { stroke: '#2b7352', fill: '#edf6f1', text: '#1e543b', hex3d: 0x2b7352 }, // Forest Sage
  { stroke: '#9b6c19', fill: '#fbf4e4', text: '#6d4a0c', hex3d: 0xa6741b }, // Ochre Brass
  { stroke: '#684c82', fill: '#f3eef8', text: '#4a3261', hex3d: 0x6c4f87 }, // Plum Slate
  { stroke: '#1b7378', fill: '#eaf6f7', text: '#104e52', hex3d: 0x1b7378 }, // Deep Teal
  { stroke: '#8f3f58', fill: '#f9edf1', text: '#65263a', hex3d: 0x8f3f58 }, // Berry Iron
  { stroke: '#4d6b2a', fill: '#f0f5e9', text: '#354b1b', hex3d: 0x4d6b2a }, // Olive Moss
];

export function getGroupPalette(groupId: string): GroupPaletteEntry {
  const code = groupId.charCodeAt(0) - 65;
  const idx = Number.isFinite(code) && code >= 0 ? code % GROUP_PALETTE.length : 0;
  return GROUP_PALETTE[idx];
}

/**
 * Formats millimeters into clean mm or carpenter fractional inches (to 1/16").
 */
export function formatLength(mm: number, unit: UnitMode, compact = false): string {
  if (unit === 'mm') {
    const rounded = Math.abs(mm - Math.round(mm)) < 0.05 ? `${Math.round(mm)}` : mm.toFixed(1);
    return compact ? rounded : `${rounded} mm`;
  }

  const totalInches = mm / 25.4;
  const sixteenths = Math.round(totalInches * 16);
  const whole = Math.floor(sixteenths / 16);
  let num = sixteenths % 16;
  let den = 16;

  if (num === 0) return `${whole}"`;
  while (num % 2 === 0 && den > 1) {
    num /= 2;
    den /= 2;
  }
  if (whole === 0) return `${num}/${den}"`;
  return `${whole} ${num}/${den}"`;
}

export function formatStockLength(mm: number, unit: UnitMode): string {
  if (unit === 'mm') {
    return `${Math.round(mm)} mm`;
  }
  const inches = mm / 25.4;
  const ft = Math.floor(inches / 12);
  const remIn = Math.round(inches - ft * 12);
  if (ft >= 1 && remIn === 0) return `${ft} ft`;
  if (ft >= 1) return `${ft}' ${remIn}"`;
  return formatLength(mm, 'in');
}

export interface PatternSegment {
  cutGroup: string;
  lengthMm: number;
  startMm: number;
  endMm: number;
  sampleEdgeId: string;
  sampleEdgeIndex: number;
}

export interface PipeCutInstance {
  pipeIndex: number;
  usedMm: number;
  wasteMm: number;
  pieces: {
    edgeId: string;
    edgeIndex: number;
    cutGroup: string;
    lengthMm: number;
    connectsLabel: string;
  }[];
}

export interface ShopCutPattern {
  patternNumber: number;
  signature: string;
  repeatCount: number;
  segments: PatternSegment[];
  usedMm: number;
  wasteMm: number;
  pipes: PipeCutInstance[];
}

/**
 * Groups identical stock pipe cut layouts so you see "Do this on 9 pipes"
 * instead of 9 identical repeated diagrams.
 */
export function buildShopCutPatterns(
  frame: SolvedFrame,
  stockLengthMm: number,
  sawKerfMm: number,
): ShopCutPattern[] {
  const edgeById = new Map<string, EdgeItem>();
  for (const e of frame.edges) {
    edgeById.set(e.id, e);
  }

  const groupMap = new Map<string, { pipes: StockPipePlan[]; firstSegs: PatternSegment[] }>();

  for (const pipe of frame.stock_plan) {
    const piecesMeta = pipe.edge_ids.map((eid, i) => {
      const edge = edgeById.get(eid);
      return {
        eid,
        edgeIndex: edge?.index ?? -1,
        cutGroup: edge?.cut_group ?? 'A',
        lengthMm: pipe.cuts_mm[i] ?? edge?.cut_length_mm ?? 0,
      };
    });

    // Order longest cuts first for clean left-to-right cutting
    piecesMeta.sort((a, b) => b.lengthMm - a.lengthMm || a.cutGroup.localeCompare(b.cutGroup));

    const sig = piecesMeta
      .map((p) => `${p.cutGroup}:${Math.round(p.lengthMm * 2) / 2}`)
      .join('|');

    if (!groupMap.has(sig)) {
      let cursor = 0;
      const segs: PatternSegment[] = piecesMeta.map((p, idx) => {
        const startMm = cursor;
        const endMm = startMm + p.lengthMm;
        cursor = endMm + (idx < piecesMeta.length - 1 ? sawKerfMm : 0);
        return {
          cutGroup: p.cutGroup,
          lengthMm: p.lengthMm,
          startMm,
          endMm,
          sampleEdgeId: p.eid,
          sampleEdgeIndex: p.edgeIndex,
        };
      });
      groupMap.set(sig, { pipes: [pipe], firstSegs: segs });
    } else {
      groupMap.get(sig)!.pipes.push(pipe);
    }
  }

  const entries = Array.from(groupMap.entries()).sort((a, b) => b[1].pipes.length - a[1].pipes.length);

  return entries.map(([sig, data], idx) => {
    const repPipe = data.pipes[0];
    const usedMm = repPipe.used_mm;
    const wasteMm = Math.max(0, stockLengthMm - usedMm);

    const pipeInstances: PipeCutInstance[] = data.pipes.map((p) => {
      const pieces = p.edge_ids.map((eid, i) => {
        const edge = edgeById.get(eid);
        const connects = edge
          ? `${edge.from_connector_id}.${edge.from_branch}↔${edge.to_connector_id}.${edge.to_branch}`
          : eid;
        return {
          edgeId: eid,
          edgeIndex: edge?.index ?? -1,
          cutGroup: edge?.cut_group ?? 'A',
          lengthMm: p.cuts_mm[i] ?? edge?.cut_length_mm ?? 0,
          connectsLabel: connects,
        };
      });
      pieces.sort((a, b) => b.lengthMm - a.lengthMm || a.cutGroup.localeCompare(b.cutGroup));
      return {
        pipeIndex: p.pipe_index,
        usedMm: p.used_mm,
        wasteMm: p.waste_mm,
        pieces,
      };
    });

    return {
      patternNumber: idx + 1,
      signature: sig,
      repeatCount: data.pipes.length,
      segments: data.firstSegs,
      usedMm,
      wasteMm,
      pipes: pipeInstances,
    };
  });
}

/**
 * Minimalist architectural dimension-line SVG for a stock pipe cut layout:
 * - One crisp horizontal line (subtle group-colored stroke for cuts, light dashed tail for leftover)
 * - Clean vertical cut ticks slicing straight through the line
 * - Exact piece cut length centered cleanly above each segment
 * - Quiet cumulative tape-measure marks below the ticks (when enabled)
 * Zero boxes, zero fake 3D pipe shading, zero repetitive labels.
 */
export function renderCutLineSvg(opts: {
  segments: PatternSegment[];
  stockLengthMm: number;
  wasteMm: number;
  unit: UnitMode;
  showTapeMarks?: boolean;
  interactive?: boolean;
  activeCutGroup?: string | null;
}): string {
  const {
    segments,
    stockLengthMm,
    wasteMm,
    unit,
    showTapeMarks = true,
    interactive = true,
    activeCutGroup = null,
  } = opts;

  const W = 640;
  const H = showTapeMarks ? 60 : 40;
  const padL = 8;
  const padR = 10;
  const trackW = W - padL - padR;
  const lineY = 27;

  const toX = (mm: number) =>
    padL + Math.min(1, Math.max(0, mm / Math.max(1, stockLengthMm))) * trackW;

  const segLines: string[] = [];
  const cutTicks: string[] = [];
  const tapeTicks: { x: number; label: string; isStart?: boolean; isEnd?: boolean }[] = [
    { x: padL, label: '0', isStart: true },
  ];

  // Left start end-cap tick
  cutTicks.push(
    `<line x1="${padL}" y1="${lineY - 8}" x2="${padL}" y2="${lineY + 8}" stroke="#181a1f" stroke-width="1.6" />`,
  );

  let lastEndMm = 0;

  segments.forEach((seg, idx) => {
    const x1 = toX(seg.startMm);
    const x2 = toX(seg.endMm);
    const w = Math.max(2, x2 - x1);
    const cx = x1 + w * 0.5;
    const pal = getGroupPalette(seg.cutGroup);
    const lenLabel = formatLength(seg.lengthMm, unit, true);
    const fullLen = formatLength(seg.lengthMm, unit, false);

    const isDimmed = activeCutGroup !== null && activeCutGroup !== seg.cutGroup;
    const isFocused = activeCutGroup !== null && activeCutGroup === seg.cutGroup;
    const segOpacity = isDimmed ? '0.28' : '1';
    const strokeW = isFocused ? '4.5' : '3.5';

    const interactiveAttrs = interactive
      ? `class="cut-line-seg" data-cut-group="${seg.cutGroup}" style="cursor:pointer;opacity:${segOpacity};"`
      : `style="opacity:${segOpacity};"`;

    const showLabel = w >= (unit === 'in' ? 48 : 30);

    segLines.push(`
      <g ${interactiveAttrs}>
        <title>Cut ${fullLen} (mark at ${formatLength(seg.endMm, unit, false)} from left)</title>
        <rect x="${x1.toFixed(1)}" y="${lineY - 22}" width="${w.toFixed(1)}" height="34" fill="transparent" />
        <line x1="${x1.toFixed(1)}" y1="${lineY}" x2="${x2.toFixed(1)}" y2="${lineY}" stroke="${pal.stroke}" stroke-width="${strokeW}" stroke-linecap="butt" />
        ${
          showLabel
            ? `<text x="${cx.toFixed(1)}" y="${lineY - 10}" text-anchor="middle" font-family="IBM Plex Mono, monospace" font-size="11.5" font-weight="${isFocused ? '700' : '600'}" fill="#181a1f">${lenLabel}</text>`
            : ''
        }
      </g>
    `);

    // Crisp vertical cut tick mark across the line
    cutTicks.push(
      `<line x1="${x2.toFixed(1)}" y1="${lineY - 8}" x2="${x2.toFixed(1)}" y2="${lineY + 8}" stroke="#181a1f" stroke-width="1.5" />`,
    );

    tapeTicks.push({
      x: x2,
      label: formatLength(seg.endMm, unit, true),
      isEnd: idx === segments.length - 1,
    });
    lastEndMm = seg.endMm;
  });

  // Leftover offcut tail: clean light dashed continuation to stock end
  const scrapX = toX(lastEndMm);
  const endX = padL + trackW;
  const scrapW = Math.max(0, endX - scrapX);
  let scrapMarkup = '';

  if (scrapW >= 2) {
    const scrapNum = formatLength(wasteMm, unit, true);
    const scrapTxt = scrapW >= (unit === 'in' ? 88 : 74) ? `${scrapNum} left` : scrapNum;
    const showScrapLabel = scrapW >= (unit === 'in' ? 46 : 32);
    scrapMarkup = `
      <g>
        <title>Leftover offcut: ${formatLength(wasteMm, unit, false)}</title>
        <line x1="${scrapX.toFixed(1)}" y1="${lineY}" x2="${endX.toFixed(1)}" y2="${lineY}" stroke="#c2bdb3" stroke-width="1.8" stroke-dasharray="4 3" />
        <line x1="${endX.toFixed(1)}" y1="${lineY - 5}" x2="${endX.toFixed(1)}" y2="${lineY + 5}" stroke="#c2bdb3" stroke-width="1.2" />
        ${
          showScrapLabel
            ? `<text x="${(scrapX + scrapW * 0.5).toFixed(1)}" y="${lineY - 10}" text-anchor="middle" font-family="IBM Plex Mono, monospace" font-size="9.5" font-style="italic" font-weight="500" fill="#9a958b">${scrapTxt}</text>`
            : ''
        }
      </g>
    `;
  }

  // Quiet cumulative tape-measure marks along the bottom (collision-checked)
  const tapeMarkup: string[] = [];
  if (showTapeMarks) {
    let lastLabelX = -100;
    const minSpacing = unit === 'in' ? 52 : 40;
    for (const t of tapeTicks) {
      const anchor = t.isStart ? 'start' : t.x > W - 48 ? 'end' : 'middle';
      if (t.isStart || t.x - lastLabelX >= minSpacing || (t.isEnd && t.x - lastLabelX >= 28)) {
        tapeMarkup.push(
          `<text x="${t.x.toFixed(1)}" y="${lineY + 23}" text-anchor="${anchor}" font-family="IBM Plex Mono, monospace" font-size="9.5" font-weight="500" fill="#7d838e">${t.label}</text>`,
        );
        lastLabelX = t.x;
      }
    }
  }

  return `
    <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Linear pipe cutting diagram" style="display:block;width:100%;height:auto;overflow:visible;">
      ${segLines.join('')}
      ${scrapMarkup}
      ${cutTicks.join('')}
      ${tapeMarkup.join('')}
    </svg>
  `;
}

export function getEdgeIndicesForGroup(frame: SolvedFrame, group: CutGroup): number[] {
  const idSet = new Set(group.edge_ids);
  return frame.edges.filter((e) => idSet.has(e.id)).map((e) => e.index);
}
