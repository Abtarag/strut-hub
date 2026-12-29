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
  { stroke: '#2c5e8a', fill: '#e6eff7', text: '#1d4365', hex3d: 0x2c5e8a }, // A: Steel Blue
  { stroke: '#c85224', fill: '#fcece5', text: '#8f3612', hex3d: 0xd4551f }, // B: Terracotta
  { stroke: '#2b7352', fill: '#e6f4ed', text: '#1b4f37', hex3d: 0x2b7352 }, // C: Forest Sage
  { stroke: '#9b6c19', fill: '#fbf2df', text: '#6d4a0c', hex3d: 0xa6741b }, // D: Ochre Brass
  { stroke: '#684c82', fill: '#f1ebf7', text: '#4a3261', hex3d: 0x6c4f87 }, // E: Plum Slate
  { stroke: '#1b7378', fill: '#e5f4f5', text: '#104e52', hex3d: 0x1b7378 }, // F: Deep Teal
  { stroke: '#8f3f58', fill: '#f8eaef', text: '#65263a', hex3d: 0x8f3f58 }, // G: Berry Iron
  { stroke: '#4d6b2a', fill: '#edf4e4', text: '#354b1b', hex3d: 0x4d6b2a }, // H: Olive Moss
];

export function getGroupPalette(groupId: string): GroupPaletteEntry {
  const code = groupId.charCodeAt(0) - 65;
  const idx = Number.isFinite(code) && code >= 0 ? code % GROUP_PALETTE.length : 0;
  return GROUP_PALETTE[idx];
}

/**
 * Formats a millimeter length into either clean millimeters or carpenter-grade
 * fractional inches (rounded to nearest 1/16").
 */
export function formatLength(mm: number, unit: UnitMode, compact = false): string {
  if (unit === 'mm') {
    if (compact) {
      return Math.abs(mm - Math.round(mm)) < 0.05 ? `${Math.round(mm)}` : mm.toFixed(1);
    }
    return `${mm.toFixed(1)} mm`;
  }

  const totalInches = mm / 25.4;
  const sixteenths = Math.round(totalInches * 16);
  const whole = Math.floor(sixteenths / 16);
  let num = sixteenths % 16;
  let den = 16;

  if (num === 0) {
    return `${whole}"`;
  }
  while (num % 2 === 0 && den > 1) {
    num /= 2;
    den /= 2;
  }
  if (whole === 0) {
    return `${num}/${den}"`;
  }
  return compact ? `${whole} ${num}/${den}"` : `${whole} ${num}/${den}"`;
}

export function formatStockLength(mm: number, unit: UnitMode): string {
  if (unit === 'mm') {
    return mm >= 1000 ? `${(mm / 1000).toFixed(2)} m (${Math.round(mm)} mm)` : `${Math.round(mm)} mm`;
  }
  const inches = mm / 25.4;
  const ft = Math.floor(inches / 12);
  const remIn = Math.round(inches - ft * 12);
  if (ft >= 1 && remIn === 0) {
    return `${ft} ft (${Math.round(inches)}")`;
  }
  if (ft >= 1) {
    return `${ft}' ${remIn}"`;
  }
  return formatLength(mm, 'in');
}

export function formatTotalLength(mm: number, unit: UnitMode): string {
  if (unit === 'mm') {
    return `${(mm / 1000).toFixed(2)} m`;
  }
  const ft = mm / 304.8;
  return `${ft.toFixed(1)} ft`;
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
  recipeSummary: { cutGroup: string; count: number; lengthMm: number }[];
  usedMm: number;
  wasteMm: number;
  yieldPct: number;
  pipes: PipeCutInstance[];
  allEdgeIndices: number[];
}

/**
 * Deduplicates identical 1D stock-pipe layouts into repeatable workshop Cut Patterns
 * (e.g. "Pattern 1 — Repeat ×9 pipes: 3× A + 2× B"), while preserving every individual
 * pipe instance and its exact Sharpie connector labels for optional expansion.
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

    // Sort segments longest-first (and by group) for cleaner miter-saw cutting flow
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

  // Sort patterns by highest repeat count first so the main batch is right on top
  const entries = Array.from(groupMap.entries()).sort((a, b) => b[1].pipes.length - a[1].pipes.length);

  return entries.map(([sig, data], idx) => {
    const repPipe = data.pipes[0];
    const usedMm = repPipe.used_mm;
    const wasteMm = Math.max(0, stockLengthMm - usedMm);
    const yieldPct = Math.min(100, Math.round((usedMm / Math.max(1, stockLengthMm)) * 1000) / 10);

    // Recipe summary: e.g. 3× A (620.4 mm), 2× B (558.0 mm)
    const recipeMap = new Map<string, { cutGroup: string; count: number; lengthMm: number }>();
    for (const seg of data.firstSegs) {
      const ex = recipeMap.get(seg.cutGroup);
      if (ex) {
        ex.count++;
      } else {
        recipeMap.set(seg.cutGroup, {
          cutGroup: seg.cutGroup,
          count: 1,
          lengthMm: seg.lengthMm,
        });
      }
    }

    const allEdgeIndices: number[] = [];
    const pipeInstances: PipeCutInstance[] = data.pipes.map((p) => {
      const pieces = p.edge_ids.map((eid, i) => {
        const edge = edgeById.get(eid);
        const edgeIdx = edge?.index ?? -1;
        if (edgeIdx >= 0) allEdgeIndices.push(edgeIdx);
        const connects = edge
          ? `${edge.from_connector_id}.${edge.from_branch}↔${edge.to_connector_id}.${edge.to_branch}`
          : eid;
        return {
          edgeId: eid,
          edgeIndex: edgeIdx,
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
      recipeSummary: Array.from(recipeMap.values()),
      usedMm,
      wasteMm,
      yieldPct,
      pipes: pipeInstances,
      allEdgeIndices,
    };
  });
}

/**
 * Generates a precision CAD-style SVG engineering drawing of a stock pipe cut layout:
 * - Drawn tube body with color-coded Cut Group segments & exact piece lengths
 * - Crisp saw-cut kerf marks between segments
 * - 45° diagonal architectural hatching on the leftover offcut
 * - Cumulative tape-measure ruler ticks along the bottom from left end (0 -> end)
 */
export function renderPipeEngineeringSvg(opts: {
  patternId: string;
  segments: PatternSegment[];
  stockLengthMm: number;
  sawKerfMm: number;
  wasteMm: number;
  unit: UnitMode;
  interactive?: boolean;
}): string {
  const { patternId, segments, stockLengthMm, sawKerfMm, wasteMm, unit, interactive = true } = opts;

  const W = 640;
  const H = 112;
  const padL = 16;
  const padR = 16;
  const trackW = W - padL - padR;
  const pipeY = 26;
  const pipeH = 34;
  const rulerY = 74;

  const toX = (mm: number) => padL + Math.min(1, Math.max(0, mm / Math.max(1, stockLengthMm))) * trackW;

  const hatchId = `hatch-${patternId.replace(/[^a-zA-Z0-9_-]/g, '')}`;

  const segMarkup: string[] = [];
  const kerfMarkup: string[] = [];
  const tickMarks: { x: number; label: string; isStart?: boolean; isEnd?: boolean }[] = [
    { x: padL, label: '0', isStart: true },
  ];

  let lastEndMm = 0;

  segments.forEach((seg, idx) => {
    const x1 = toX(seg.startMm);
    const x2 = toX(seg.endMm);
    const w = Math.max(2, x2 - x1);
    const pal = getGroupPalette(seg.cutGroup);
    const lenText = formatLength(seg.lengthMm, unit, true);
    const fullLen = formatLength(seg.lengthMm, unit, false);
    const cx = x1 + w * 0.5;
    const interactiveAttrs = interactive
      ? `class="svg-cut-seg" data-cut-group="${seg.cutGroup}" data-edge-idx="${seg.sampleEdgeIndex}" style="cursor:pointer;"`
      : '';

    let labelSvg = '';
    if (w >= 76) {
      labelSvg = `
        <text x="${cx.toFixed(1)}" y="${pipeY + 14.5}" text-anchor="middle" font-family="IBM Plex Mono, monospace" font-size="10.5" font-weight="700" fill="${pal.text}">${seg.cutGroup}</text>
        <text x="${cx.toFixed(1)}" y="${pipeY + 27}" text-anchor="middle" font-family="IBM Plex Mono, monospace" font-size="10" font-weight="600" fill="${pal.text}">${lenText}</text>
      `;
    } else if (w >= 46) {
      labelSvg = `
        <text x="${cx.toFixed(1)}" y="${pipeY + 20.5}" text-anchor="middle" font-family="IBM Plex Mono, monospace" font-size="9.5" font-weight="700" fill="${pal.text}">${seg.cutGroup}·${lenText}</text>
      `;
    } else if (w >= 20) {
      labelSvg = `
        <text x="${cx.toFixed(1)}" y="${pipeY + 21}" text-anchor="middle" font-family="IBM Plex Mono, monospace" font-size="9.5" font-weight="700" fill="${pal.text}">${seg.cutGroup}</text>
      `;
    }

    segMarkup.push(`
      <g ${interactiveAttrs}>
        <title>Group ${seg.cutGroup} · Cut ${fullLen} (tape ${formatLength(seg.startMm, unit, true)} → ${formatLength(seg.endMm, unit, true)})</title>
        <rect x="${x1.toFixed(1)}" y="${pipeY}" width="${w.toFixed(1)}" height="${pipeH}" rx="2" fill="${pal.fill}" stroke="${pal.stroke}" stroke-width="1.4" />
        <line x1="${(x1 + 2).toFixed(1)}" y1="${pipeY + 3.5}" x2="${(x2 - 2).toFixed(1)}" y2="${pipeY + 3.5}" stroke="#ffffff" stroke-opacity="0.65" stroke-width="1.5" />
        ${labelSvg}
      </g>
    `);

    // Saw cut mark line at the right end of this piece
    if (idx < segments.length - 1 || wasteMm > 0.5) {
      kerfMarkup.push(
        `<line x1="${x2.toFixed(1)}" y1="${pipeY - 5}" x2="${x2.toFixed(1)}" y2="${pipeY + pipeH + 6}" stroke="#d4551f" stroke-width="1.1" stroke-dasharray="2.5 2" />`,
      );
    }

    tickMarks.push({
      x: x2,
      label: formatLength(seg.endMm, unit, true),
      isEnd: idx === segments.length - 1,
    });
    lastEndMm = seg.endMm;
  });

  // Diagonal-hatched offcut / scrap region at right end of stock pipe
  const scrapX = toX(lastEndMm);
  const scrapW = Math.max(0, padL + trackW - scrapX);
  let scrapSvg = '';
  if (scrapW >= 2) {
    const scrapTxt = formatLength(wasteMm, unit, true);
    scrapSvg = `
      <g>
        <title>Offcut / leftover: ${formatLength(wasteMm, unit, false)}</title>
        <rect x="${scrapX.toFixed(1)}" y="${pipeY}" width="${scrapW.toFixed(1)}" height="${pipeH}" rx="1.5" fill="url(#${hatchId})" stroke="#9d988e" stroke-width="1" />
        ${
          scrapW >= 54
            ? `<rect x="${(scrapX + scrapW * 0.5 - 24).toFixed(1)}" y="${pipeY + 9}" width="48" height="16" rx="3" fill="#ffffff" fill-opacity="0.9" />
               <text x="${(scrapX + scrapW * 0.5).toFixed(1)}" y="${pipeY + 20.5}" text-anchor="middle" font-family="IBM Plex Mono, monospace" font-size="9.5" font-weight="600" fill="#6b665d">${scrapTxt}</text>`
            : ''
        }
      </g>
    `;
  }

  // Cumulative tape-measure ruler along the bottom (collision-checked so numbers stay crisp)
  const rulerTicks: string[] = [];
  let lastLabelX = -100;
  for (const t of tickMarks) {
    const isMajor = Boolean(t.isStart || t.isEnd);
    rulerTicks.push(
      `<line x1="${t.x.toFixed(1)}" y1="${rulerY - 4}" x2="${t.x.toFixed(1)}" y2="${rulerY + (isMajor ? 5 : 4)}" stroke="${isMajor ? '#181a1f' : '#7b808a'}" stroke-width="${isMajor ? 1.3 : 1}" />`,
    );
    const minSpacing = unit === 'in' ? 48 : 38;
    const anchor = t.isStart ? 'start' : t.x > W - 46 ? 'end' : 'middle';
    if (t.isStart || t.x - lastLabelX >= minSpacing || (t.isEnd && t.x - lastLabelX >= 28)) {
      rulerTicks.push(
        `<text x="${t.x.toFixed(1)}" y="${rulerY + 17}" text-anchor="${anchor}" font-family="IBM Plex Mono, monospace" font-size="9.5" font-weight="${isMajor ? '600' : '500'}" fill="${isMajor ? '#181a1f' : '#565c66'}">${t.label}</text>`,
      );
      lastLabelX = t.x;
    }
  }

  // Top overall stock dimension header
  const stockTitle = `STOCK ${formatStockLength(stockLengthMm, unit)}`;
  const offcutNote =
    wasteMm > 0.5 ? `OFFCUT ${formatLength(wasteMm, unit, false)}` : 'ZERO OFFCUT';

  return `
    <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Pipe cutting drawing" style="display:block;width:100%;height:auto;overflow:visible;">
      <defs>
        <pattern id="${hatchId}" width="6" height="6" patternTransform="rotate(45 0 0)" patternUnits="userSpaceOnUse">
          <rect width="6" height="6" fill="#f3f1eb" />
          <line x1="0" y1="0" x2="0" y2="6" stroke="#b5b0a5" stroke-width="1.3" />
        </pattern>
      </defs>

      <!-- Top technical dimension callout -->
      <line x1="${padL}" y1="12" x2="${padL + trackW}" y2="12" stroke="#c5c1b7" stroke-width="1" />
      <line x1="${padL}" y1="8" x2="${padL}" y2="16" stroke="#9d988e" stroke-width="1.1" />
      <line x1="${padL + trackW}" y1="8" x2="${padL + trackW}" y2="16" stroke="#9d988e" stroke-width="1.1" />
      <text x="${padL + 6}" y="9" font-family="IBM Plex Mono, monospace" font-size="9" font-weight="600" fill="#6b707a" letter-spacing="0.03em">${stockTitle}</text>
      <text x="${padL + trackW - 6}" y="9" text-anchor="end" font-family="IBM Plex Mono, monospace" font-size="9" font-weight="600" fill="#6b707a" letter-spacing="0.03em">${offcutNote}</text>

      <!-- Stock pipe outline & segments -->
      <rect x="${padL}" y="${pipeY}" width="${trackW}" height="${pipeH}" rx="2.5" fill="#f5f3ee" stroke="#9d988e" stroke-width="1.1" />
      ${segMarkup.join('')}
      ${scrapSvg}
      ${kerfMarkup.join('')}

      <!-- Bottom tape-measure cumulative scale -->
      <line x1="${padL}" y1="${rulerY}" x2="${padL + trackW}" y2="${rulerY}" stroke="#b8b4aa" stroke-width="1" />
      ${rulerTicks.join('')}
      <text x="${padL + trackW}" y="${H - 2}" text-anchor="end" font-family="IBM Plex Mono, monospace" font-size="8.5" fill="#8a909b">TAPE MARKS FROM LEFT END (KERF ${formatLength(sawKerfMm, unit, false)})</text>
    </svg>
  `;
}

export function getEdgeIndicesForGroup(frame: SolvedFrame, group: CutGroup): number[] {
  const idSet = new Set(group.edge_ids);
  return frame.edges.filter((e) => idSet.has(e.id)).map((e) => e.index);
}
