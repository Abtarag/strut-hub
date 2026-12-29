import { zipSync, strToU8 } from 'fflate';
import type { FrameParams, SolvedFrame } from '../types';
import {
  buildNested3mfPlates,
  buildSingle3mf,
  type GeneratedPlate,
  type PlateItemSpec,
} from './threemf';
import {
  buildShopCutPatterns,
  formatLength,
  formatStockLength,
  getGroupPalette,
  renderCutLineSvg,
  type UnitMode,
} from './cutDrawings';

export function triggerDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function downloadStl(bytes: Uint8Array, filename: string): void {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  triggerDownload(new Blob([copy.buffer], { type: 'model/stl' }), filename);
}

export function download3mf(bytes: Uint8Array, filename: string): void {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  triggerDownload(
    new Blob([copy.buffer], { type: 'application/vnd.ms-package.3dmanufacturing-3dmodel+xml' }),
    filename,
  );
}

export function downloadSinglePart3mf(
  displayName: string,
  stlBytes: Uint8Array,
  bedSizeMm: number,
  filename: string,
): void {
  const mfBytes = buildSingle3mf(displayName, stlBytes, bedSizeMm);
  download3mf(mfBytes, filename);
}

export function buildPlateSpecs(frame: SolvedFrame, params: FrameParams): PlateItemSpec[] {
  if (params.template_mode) {
    return frame.template_groups.map((g) => ({
      meshKey: g.template_id,
      displayName: `${g.template_id} (${g.degree}-way)`,
      quantity: g.count,
    }));
  }
  return frame.connectors.map((c) => ({
    meshKey: c.id,
    displayName: `${c.id} (${c.branches.length}-way)`,
    quantity: 1,
  }));
}

export function downloadNested3mfExport(
  modelName: string,
  frame: SolvedFrame,
  params: FrameParams,
  stlMap: Map<string, Uint8Array>,
): GeneratedPlate[] {
  const safeBase = modelName.replace(/\.[^.]+$/, '').replace(/[^a-zA-Z0-9_-]+/g, '_');
  const specs = buildPlateSpecs(frame, params);
  const plates = buildNested3mfPlates(specs, stlMap, params.printer_bed_mm);

  if (plates.length === 1) {
    download3mf(plates[0].bytes, `${safeBase}_${plates[0].filename}`);
  } else if (plates.length > 1) {
    const files: Record<string, Uint8Array> = {
      'README_PLATES.txt': strToU8(
        [
          `StrutHub Auto-Nested 3MF Print Plates (${params.printer_bed_mm} x ${params.printer_bed_mm} mm bed)`,
          `========================================================================`,
          `Total plates: ${plates.length}`,
          ...plates.map(
            (p) => `  ${p.filename}: ${p.partCount} parts [${p.partNames.join(', ')}]`,
          ),
        ].join('\n'),
      ),
    };
    for (const p of plates) {
      files[p.filename] = p.bytes;
    }
    const zipped = zipSync(files, { level: 3 });
    const copy = new Uint8Array(zipped.byteLength);
    copy.set(zipped);
    triggerDownload(
      new Blob([copy.buffer], { type: 'application/zip' }),
      `${safeBase}_3mf_plates.zip`,
    );
  }
  return plates;
}

export function buildCutListCsv(frame: SolvedFrame): string {
  const headers = [
    'Assembly Step',
    'Edge ID',
    'Cut Group',
    'Cut Length (mm)',
    'Raw Vertex Distance (mm)',
    'From Connector',
    'From Engraved ID',
    'From Branch',
    'To Connector',
    'To Engraved ID',
    'To Branch',
    'From Offset (mm)',
    'To Offset (mm)',
    'Exposed Pipe Gap (mm)',
    'Open-C Closing Socket',
    'Status',
    'Notes',
  ];
  const rows = frame.edges.map((e) => [
    String(e.assembly_step),
    e.id,
    e.cut_group,
    e.cut_length_mm.toFixed(1),
    e.raw_length_mm.toFixed(1),
    e.from_connector_id,
    e.from_print_id,
    String(e.from_branch),
    e.to_connector_id,
    e.to_print_id,
    String(e.to_branch),
    e.from_offset_mm.toFixed(2),
    e.to_offset_mm.toFixed(2),
    e.sleeve_gap_mm.toFixed(1),
    e.uses_closing_socket ? 'YES' : 'NO',
    e.status.toUpperCase(),
    `"${e.status_note.replace(/"/g, '""')}"`,
  ]);
  return [headers.join(','), ...rows.map((r) => r.join(','))].join('\n');
}

export function buildAssemblyReadme(
  modelName: string,
  frame: SolvedFrame,
  params: FrameParams,
  plates?: GeneratedPlate[],
): string {
  const ribInfo =
    params.crush_rib_count > 0
      ? `${params.crush_rib_count} crush ribs (${params.crush_rib_height_mm} mm)`
      : 'Disabled (smooth fit)';
  const jointDesc =
    params.joint_style === 'male_plug'
      ? `Male Plug / Internal Spigot (OD ${params.pipe_od_mm} mm, ID ${params.pipe_id_mm} mm)`
      : `Female Socket / External Sleeve (OD ${params.pipe_od_mm} mm, Wall ${params.wall_thickness_mm} mm)`;
  const stabDesc = frame.stability.is_stable
    ? `STABLE (+${frame.stability.stability_margin_mm} mm margin inside ${frame.stability.ground_contact_count}-point base)`
    : `TIPPING RISK (${frame.stability.stability_margin_mm} mm outside base)`;

  const lines: string[] = [
    `StrutHub Assembly & Fabrication Package`,
    `=======================================`,
    `Model: ${modelName}`,
    `Physical Dimensions: ${frame.summary.physical_size_mm[0]} x ${frame.summary.physical_size_mm[1]} x ${frame.summary.physical_size_mm[2]} mm`,
    `Stock Profile: ${params.tube_profile.toUpperCase()} | ${jointDesc}`,
    `Fit Clearance: ${params.fit_clearance_mm} mm | Crush Ribs: ${ribInfo} | Engagement: ${params.engagement_depth_mm} mm`,
    `Open-C Drop-In Closing Struts: ${frame.summary.closing_socket_edge_count} | Merged Bridge Hubs: ${frame.summary.merged_bridge_count}`,
    `Ground Stability (CoM): ${stabDesc}`,
    `Labeling Mode: ${params.template_mode ? `Symmetric Templates (${frame.summary.unique_template_count} unique templates for ${frame.summary.connector_count} hubs)` : `Unique Instances (${frame.summary.connector_count} hubs)`}`,
    `Total Cut Length: ${(frame.summary.total_cut_length_mm / 1000).toFixed(2)} m`,
    `Stock Pipes Needed (${params.stock_length_mm} mm, ${params.saw_kerf_mm} mm kerf): ${frame.summary.stock_pipes_needed}`,
    ``,
    `HOW TO READ PRINTED LABELS:`,
    `- Branch 1 on every connector is engraved with "<PrintID>-1" (e.g. "${params.template_mode ? 'T1-1' : 'C3-1'}") plus an optional tactile ring near its mouth.`,
    `- All other branches on that connector are engraved with their branch number ("2", "3", "4", ...).`,
    `- Connect each cut strut according to the wiring table below.`,
  ];

  if (params.template_mode) {
    lines.push(``, `SYMMETRIC TEMPLATE PRINT QUANTITIES (Chiral-Safe SO(3)):`);
    for (const g of frame.template_groups) {
      const chir = g.chirality === 'achiral' ? '' : ` [Chiral ${g.chirality}]`;
      lines.push(
        `  ${g.template_id.padEnd(5)} (${g.degree}-way)${chir}: print x${g.count}  -> instances: ${g.member_ids.join(', ')}`,
      );
    }
  }

  if (plates && plates.length > 0) {
    lines.push(``, `AUTO-NESTED 3MF PRINT PLATES (${params.printer_bed_mm} x ${params.printer_bed_mm} mm bed):`);
    for (const p of plates) {
      lines.push(`  plates/${p.filename}: ${p.partCount} parts [${p.partNames.join(', ')}]`);
    }
  }

  lines.push(``, `GROUPED CUT LIST:`);
  for (const g of frame.cut_groups) {
    lines.push(
      `  Group ${g.group_id}: ${g.count} pcs @ ${g.nominal_length_mm.toFixed(1)} mm  [${g.edge_ids.join(', ')}]`,
    );
  }

  lines.push(``, `STOCK PIPE CUTTING PLAN (${params.stock_length_mm} mm raw length):`);
  for (const p of frame.stock_plan) {
    const items = p.edge_ids.map((eid, i) => `${eid}:${p.cuts_mm[i]}mm`).join(' + ');
    lines.push(`  Pipe #${p.pipe_index}: ${items}  (Used ${p.used_mm} mm | Waste ${p.waste_mm} mm)`);
  }

  lines.push(``, `FULL STRUT WIRING TABLE:`);
  for (const e of frame.edges) {
    const fromLbl =
      params.template_mode
        ? `${e.from_connector_id}[${e.from_print_id}].${e.from_branch}`
        : `${e.from_connector_id}.${e.from_branch}`;
    const toLbl =
      params.template_mode
        ? `${e.to_connector_id}[${e.to_print_id}].${e.to_branch}`
        : `${e.to_connector_id}.${e.to_branch}`;
    lines.push(
      `  ${e.id.padEnd(5)} [Grp ${e.cut_group.padEnd(2)}]  ${e.cut_length_mm
        .toFixed(1)
        .padStart(7)} mm   ${fromLbl} <--> ${toLbl}`,
    );
  }

  return lines.join('\n');
}

export function downloadProjectZip(
  modelName: string,
  frame: SolvedFrame,
  params: FrameParams,
  connectorStls: Map<string, Uint8Array>,
  fitGaugeStl?: Uint8Array,
): void {
  const safeBase = modelName.replace(/\.[^.]+$/, '').replace(/[^a-zA-Z0-9_-]+/g, '_');
  const specs = buildPlateSpecs(frame, params);
  const plates = buildNested3mfPlates(specs, connectorStls, params.printer_bed_mm);

  const files: Record<string, Uint8Array> = {
    'README_ASSEMBLY.txt': strToU8(buildAssemblyReadme(modelName, frame, params, plates)),
    'cut_list.csv': strToU8(buildCutListCsv(frame)),
  };

  if (fitGaugeStl) {
    files['00_FIT_TEST_GAUGE_PRINT_FIRST.stl'] = fitGaugeStl;
  }

  for (const p of plates) {
    files[`plates/${p.filename}`] = p.bytes;
  }

  if (params.template_mode) {
    for (const g of frame.template_groups) {
      const stl = connectorStls.get(g.template_id);
      if (stl) {
        files[`connectors/${g.template_id}_${g.degree}way_print_x${g.count}.stl`] = stl;
      }
    }
  } else {
    for (const c of frame.connectors) {
      const stl = connectorStls.get(c.id);
      if (stl) {
        files[`connectors/${c.id}_${c.branches.length}way.stl`] = stl;
      }
    }
  }

  const zipped = zipSync(files, { level: 6 });
  const copy = new Uint8Array(zipped.byteLength);
  copy.set(zipped);
  triggerDownload(new Blob([copy.buffer], { type: 'application/zip' }), `${safeBase}_struthub.zip`);
}

export interface PrintableConnectorCard {
  count: number;
  degree: number;
  chirality: 'achiral' | 'L' | 'R';
  hasMirrorTwin: boolean;
  sizeText: string;
  memberSummary: string;
  imgSrc: string;
  oversized?: boolean;
}

export function openPrintableGuide(
  modelName: string,
  frame: SolvedFrame,
  params: FrameParams,
  unit: UnitMode = 'mm',
  connectorCards: PrintableConnectorCard[] = [],
  printSummary?: { plateCount: number; filamentGrams: number },
): void {
  const win = window.open('', '_blank');
  if (!win) return;

  const patterns = buildShopCutPatterns(frame, params.stock_length_mm, params.saw_kerf_mm);
  const [dx, dy, dz] = frame.summary.physical_size_mm;
  const physDimStr =
    unit === 'mm'
      ? `${dx.toFixed(0)} × ${dy.toFixed(0)} × ${dz.toFixed(0)} mm`
      : `${(dx / 25.4).toFixed(1)}" × ${(dy / 25.4).toFixed(1)}" × ${(dz / 25.4).toFixed(1)}"`;

  const lengthSummaryRows = frame.cut_groups
    .map((g) => {
      const pal = getGroupPalette(g.group_id);
      return `<div class="len-item">
        <span class="len-swatch" style="background:${pal.stroke};"></span>
        <span class="mono"><strong>${formatLength(g.nominal_length_mm, unit)}</strong></span>
        <span class="mono len-qty">× ${g.count}</span>
        <span class="check-box mono">☐</span>
      </div>`;
    })
    .join('');

  const patternRows = patterns
    .map((pat) => {
      const svg = renderCutLineSvg({
        segments: pat.segments,
        stockLengthMm: params.stock_length_mm,
        wasteMm: pat.wasteMm,
        unit,
        showTapeMarks: true,
        interactive: false,
      });
      const leftover = pat.wasteMm > 0.5 ? `${formatLength(pat.wasteMm, unit)} leftover` : 'no leftover';
      const checks = pat.pipes.map((p) => `<span>☐ ${p.pipeIndex}</span>`).join('');
      return `<div class="cut-row">
        <div class="cut-qty mono">× ${pat.repeatCount}</div>
        <div class="cut-row-main">
          <div class="cut-row-svg">${svg}</div>
          <div class="cut-row-meta mono">
            <span class="pipe-checks">${checks}</span>
            <span class="muted">${leftover}</span>
          </div>
        </div>
      </div>`;
    })
    .join('');

  const connectorSectionHtml =
    connectorCards.length > 0
      ? `<h2><span>3. Connectors to 3D Print (${frame.connectors.length} total)</span><span class="muted" style="text-transform:none;letter-spacing:0;">${connectorCards.length} unique ${connectorCards.length === 1 ? 'shape' : 'shapes'}${printSummary ? ` · ~${printSummary.filamentGrams} g PLA · ~${printSummary.plateCount} ${printSummary.plateCount === 1 ? 'plate' : 'plates'}` : ''}</span></h2>
        <div class="conn-grid">
          ${connectorCards
            .map(
              (c) => `<div class="conn-item">
                <div class="conn-img-wrap">
                  ${c.imgSrc ? `<img src="${c.imgSrc}" alt="${c.degree}-way connector" />` : ''}
                  <span class="conn-qty mono">× ${c.count}</span>
                </div>
                <div class="conn-meta">
                  <div class="conn-meta-row">
                    <strong>${c.degree}-way${c.hasMirrorTwin ? ` (${c.chirality})` : ''}</strong>
                    <span class="mono muted">${c.sizeText}</span>
                  </div>
                  <div class="conn-meta-row">
                    <span class="mono muted">${c.memberSummary}</span>
                    <span class="mono">☐</span>
                  </div>
                </div>
              </div>`,
            )
            .join('')}
        </div>`
      : '';

  const asmSectionNum = connectorCards.length > 0 ? '4' : '3';
  const sortedEdges = [...frame.edges].sort((a, b) => a.assembly_step - b.assembly_step);
  const edgeItems = sortedEdges
    .map((e) => {
      const pal = getGroupPalette(e.cut_group);
      const fromTxt = params.template_mode
        ? `${e.from_connector_id}(${e.from_print_id}).${e.from_branch}`
        : `${e.from_connector_id}.${e.from_branch}`;
      const toTxt = params.template_mode
        ? `${e.to_connector_id}(${e.to_print_id}).${e.to_branch}`
        : `${e.to_connector_id}.${e.to_branch}`;
      return `<div class="asm-row">
        <span class="mono">☐</span>
        <span class="mono muted">#${e.assembly_step}</span>
        <span class="len-dot" style="background:${pal.stroke};"></span>
        <span class="mono"><strong>${formatLength(e.cut_length_mm, unit)}</strong></span>
        <span class="mono asm-conn">${fromTxt} ↔ ${toTxt}</span>
      </div>`;
    })
    .join('');

  win.document.write(`<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <title>Cut Sheet — ${modelName}</title>
  <style>
    * { box-sizing: border-box; }
    body { font-family: "IBM Plex Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; color: #181a1f; max-width: 880px; margin: 24px auto; padding: 0 20px 40px; background: #fff; }
    .mono { font-family: "IBM Plex Mono", ui-monospace, SFMono-Regular, Menlo, monospace; }
    .muted { color: #666c76; font-size: 11.5px; }

    .hdr { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; padding-bottom: 14px; border-bottom: 2px solid #181a1f; margin-bottom: 16px; }
    .hdr h1 { margin: 0 0 4px; font-size: 20px; letter-spacing: -0.02em; }
    .summary { display: flex; flex-wrap: wrap; gap: 18px; font-size: 13px; margin-bottom: 22px; padding: 10px 14px; background: #f7f6f2; border-radius: 6px; }

    h2 { font-size: 12.5px; text-transform: uppercase; letter-spacing: 0.06em; margin: 24px 0 10px; color: #444952; display: flex; justify-content: space-between; align-items: baseline; }

    .len-list { display: grid; grid-template-columns: repeat(auto-fill, minmax(210px, 1fr)); gap: 8px; }
    .len-item { display: flex; align-items: center; gap: 10px; padding: 9px 12px; border: 1px solid #d9d6ce; border-radius: 6px; font-size: 13px; }
    .len-swatch { width: 10px; height: 10px; border-radius: 2px; flex-shrink: 0; }
    .len-qty { color: #565c66; font-weight: 600; }
    .check-box { margin-left: auto; color: #666; }

    .cut-row { display: grid; grid-template-columns: 64px 1fr; gap: 12px; align-items: start; padding: 14px 0 12px; border-bottom: 1px solid #e4e1d9; break-inside: avoid; }
    .cut-row:last-child { border-bottom: none; }
    .cut-qty { font-size: 17px; font-weight: 700; color: #181a1f; padding-top: 22px; letter-spacing: -0.02em; }
    .cut-row-meta { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 8px; margin-top: 6px; font-size: 11px; color: #666c76; }
    .pipe-checks { display: flex; flex-wrap: wrap; gap: 9px; }

    .conn-grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 10px; }
    .conn-item { border: 1px solid #d9d6ce; border-radius: 7px; overflow: hidden; break-inside: avoid; }
    .conn-img-wrap { position: relative; aspect-ratio: 4 / 3; background: #f4f2ec; border-bottom: 1px solid #e6e3db; }
    .conn-img-wrap img { width: 100%; height: 100%; object-fit: cover; display: block; }
    .conn-qty { position: absolute; top: 5px; left: 5px; padding: 1px 6px; border-radius: 4px; background: rgba(255,255,255,0.92); border: 1px solid #d5d2ca; font-size: 11px; font-weight: 700; }
    .conn-meta { padding: 6px 8px; font-size: 11.5px; display: flex; flex-direction: column; gap: 2px; }
    .conn-meta-row { display: flex; justify-content: space-between; align-items: baseline; gap: 4px; }

    .asm-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 4px 24px; font-size: 12px; }
    .asm-row { display: flex; align-items: center; gap: 8px; padding: 5px 0; border-bottom: 1px solid #eceae3; }
    .len-dot { width: 7px; height: 7px; border-radius: 50%; flex-shrink: 0; }
    .asm-conn { margin-left: auto; color: #2b303a; }

    .print-btn { padding: 8px 14px; background: #181a1f; color: #fff; border: none; border-radius: 6px; cursor: pointer; font-weight: 600; font-size: 12.5px; }
    @media print { .print-btn { display: none; } body { margin: 0; max-width: none; } }
  </style>
</head>
<body>
  <div class="hdr">
    <div>
      <h1>Cut Sheet — ${modelName}</h1>
      <div class="muted">Finished size: ${physDimStr} · Tube: ${params.pipe_od_mm} mm ${params.tube_profile} · ${frame.connectors.length} connectors</div>
    </div>
    <button class="print-btn" onclick="window.print()">Print / Save PDF</button>
  </div>

  <div class="summary">
    <div><strong>Buy:</strong> ${frame.stock_plan.length} pipes (${formatStockLength(params.stock_length_mm, unit)} each)</div>
    <div><strong>Cut:</strong> ${frame.edges.length} pieces</div>
    <div><strong>Print:</strong> ${frame.connectors.length} connectors${printSummary ? ` (~${printSummary.filamentGrams} g PLA)` : ''}</div>
    <div><strong>Units:</strong> ${unit === 'in' ? 'Inches (1/16")' : 'Millimeters'}</div>
  </div>

  <h2><span>1. Pieces to Cut</span></h2>
  <div class="len-list">${lengthSummaryRows}</div>

  <h2><span>2. How to Cut Your ${frame.stock_plan.length} Pipes</span><span class="muted" style="text-transform:none;letter-spacing:0;">Piece lengths above · Tape marks from left end below</span></h2>
  ${patternRows}

  ${connectorSectionHtml}

  <h2><span>${asmSectionNum}. Assembly Order &amp; Pipe Labels</span><span class="muted" style="text-transform:none;letter-spacing:0;">Match to engraved connector IDs (${params.template_mode ? 'T#-1' : 'C#-1'}, 2, 3…)</span></h2>
  <div class="asm-grid">${edgeItems}</div>
</body>
</html>`);
  win.document.close();
}
