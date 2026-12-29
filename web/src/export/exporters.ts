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
  formatTotalLength,
  getGroupPalette,
  renderPipeEngineeringSvg,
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

export function openPrintableGuide(
  modelName: string,
  frame: SolvedFrame,
  params: FrameParams,
  unit: UnitMode = 'mm',
): void {
  const win = window.open('', '_blank');
  if (!win) return;

  const patterns = buildShopCutPatterns(frame, params.stock_length_mm, params.saw_kerf_mm);
  const totalRawMm = frame.stock_plan.length * params.stock_length_mm;
  const yieldPct =
    totalRawMm > 0 ? Math.min(100, (frame.summary.total_cut_length_mm / totalRawMm) * 100) : 100;
  const today = new Date().toISOString().slice(0, 10);

  const [dx, dy, dz] = frame.summary.physical_size_mm;
  const physDimStr =
    unit === 'mm'
      ? `${dx.toFixed(0)} × ${dy.toFixed(0)} × ${dz.toFixed(0)} mm`
      : `${(dx / 25.4).toFixed(1)}" × ${(dy / 25.4).toFixed(1)}" × ${(dz / 25.4).toFixed(1)}"`;

  const stopBlockCards = frame.cut_groups
    .map((g) => {
      const pal = getGroupPalette(g.group_id);
      return `<div class="stop-card" style="border-left:4px solid ${pal.stroke};">
        <div class="stop-left">
          <span class="grp-tag" style="background:${pal.fill};color:${pal.text};border-color:${pal.stroke};">${g.group_id}</span>
          <div>
            <div class="stop-len mono">${formatLength(g.nominal_length_mm, unit)}</div>
            <div class="muted">${g.count} pipes needed</div>
          </div>
        </div>
        <div class="stop-check mono">☐ Done</div>
      </div>`;
    })
    .join('');

  const patternDrawings = patterns
    .map((pat) => {
      const svg = renderPipeEngineeringSvg({
        patternId: `print-p${pat.patternNumber}`,
        segments: pat.segments,
        stockLengthMm: params.stock_length_mm,
        sawKerfMm: params.saw_kerf_mm,
        wasteMm: pat.wasteMm,
        unit,
        interactive: false,
      });
      const recipeText = pat.recipeSummary
        .map((r) => `${r.count}× ${r.cutGroup} (${formatLength(r.lengthMm, unit, true)})`)
        .join('  +  ');
      const boxes = Array.from({ length: pat.repeatCount }, (_, i) => `<span>☐ #${pat.pipes[i].pipeIndex}</span>`).join('');
      return `<div class="drawing-plate">
        <div class="plate-hdr">
          <div class="plate-title">
            <strong>PATTERN ${pat.patternNumber}</strong>
            <span class="repeat-pill">CUT × ${pat.repeatCount} ${pat.repeatCount === 1 ? 'PIPE' : 'PIPES'}</span>
            <span class="mono recipe">${recipeText}</span>
          </div>
          <div class="mono muted">${pat.yieldPct.toFixed(1)}% yield · ${formatLength(pat.wasteMm, unit)} offcut</div>
        </div>
        <div class="plate-svg">${svg}</div>
        <div class="plate-checks mono">${boxes}</div>
      </div>`;
    })
    .join('');

  const sortedEdges = [...frame.edges].sort((a, b) => a.assembly_step - b.assembly_step);
  const edgeRows = sortedEdges
    .map((e) => {
      const pal = getGroupPalette(e.cut_group);
      const fromTxt = params.template_mode
        ? `${e.from_connector_id} (${e.from_print_id}).${e.from_branch}`
        : `${e.from_connector_id}.${e.from_branch}`;
      const toTxt = params.template_mode
        ? `${e.to_connector_id} (${e.to_print_id}).${e.to_branch}`
        : `${e.to_connector_id}.${e.to_branch}`;
      return `<tr>
        <td class="mono" style="width:28px;">☐</td>
        <td class="mono"><strong>#${e.assembly_step}</strong></td>
        <td><span class="grp-mini" style="background:${pal.fill};color:${pal.text};border-color:${pal.stroke};">${e.cut_group}</span></td>
        <td class="mono"><strong>${formatLength(e.cut_length_mm, unit)}</strong></td>
        <td class="mono"><strong>${fromTxt} ↔ ${toTxt}</strong></td>
        <td class="mono small">${e.id}</td>
      </tr>`;
    })
    .join('');

  win.document.write(`<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <title>StrutHub Fabrication Drawing — ${modelName}</title>
  <style>
    * { box-sizing: border-box; }
    body { font-family: "IBM Plex Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; color: #181a1f; max-width: 980px; margin: 20px auto; padding: 0 20px 40px; background: #fff; }
    .mono { font-family: "IBM Plex Mono", ui-monospace, SFMono-Regular, Menlo, monospace; }
    .muted { color: #5c626d; font-size: 12px; }
    .small { font-size: 11px; color: #6c727d; }

    /* Engineering Title Block */
    .title-block { border: 2px solid #181a1f; margin-bottom: 20px; }
    .tb-top { display: flex; justify-content: space-between; align-items: center; padding: 12px 16px; border-bottom: 1.5px solid #181a1f; background: #f8f7f3; }
    .tb-top h1 { margin: 0; font-size: 18px; letter-spacing: -0.02em; }
    .tb-sub { font-size: 11.5px; color: #565c66; margin-top: 2px; }
    .tb-grid { display: grid; grid-template-columns: repeat(5, 1fr); }
    .tb-cell { padding: 8px 12px; border-right: 1px solid #c9c5bc; font-size: 12px; }
    .tb-cell:last-child { border-right: none; }
    .tb-k { font-size: 9.5px; text-transform: uppercase; letter-spacing: 0.06em; color: #6b707a; font-weight: 600; margin-bottom: 3px; }
    .tb-v { font-weight: 600; color: #181a1f; }

    h2 { font-size: 12.5px; text-transform: uppercase; letter-spacing: 0.08em; margin: 24px 0 10px; padding-bottom: 5px; border-bottom: 1.5px solid #181a1f; display: flex; justify-content: space-between; }

    .stop-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 10px; margin-bottom: 18px; }
    .stop-card { border: 1px solid #d5d2c9; border-radius: 6px; padding: 10px 12px; display: flex; align-items: center; justify-content: space-between; background: #fcfbf9; }
    .stop-left { display: flex; align-items: center; gap: 10px; }
    .stop-len { font-size: 15px; font-weight: 700; }
    .stop-check { font-size: 12px; color: #565c66; }

    .grp-tag { display: inline-flex; align-items: center; justify-content: center; width: 28px; height: 28px; border-radius: 6px; border: 1.5px solid; font-family: monospace; font-weight: 700; font-size: 14px; }
    .grp-mini { display: inline-flex; align-items: center; justify-content: center; min-width: 20px; height: 20px; padding: 0 5px; border-radius: 4px; border: 1px solid; font-family: monospace; font-weight: 700; font-size: 11px; }

    .drawing-plate { border: 1px solid #c9c5bc; border-radius: 8px; padding: 12px 14px; margin-bottom: 14px; background: #fff; break-inside: avoid; }
    .plate-hdr { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 8px; margin-bottom: 8px; }
    .plate-title { display: flex; align-items: center; gap: 8px; font-size: 13px; }
    .repeat-pill { background: #181a1f; color: #fff; font-family: monospace; font-size: 11px; font-weight: 600; padding: 2px 8px; border-radius: 4px; }
    .recipe { font-size: 12px; color: #444952; }
    .plate-checks { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 8px; padding-top: 8px; border-top: 1px dashed #dcd9d0; font-size: 11.5px; color: #4a4f59; }

    table { width: 100%; border-collapse: collapse; font-size: 12px; }
    th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid #e4e1d9; }
    th { background: #f6f4ef; font-size: 10.5px; text-transform: uppercase; letter-spacing: 0.05em; color: #565c66; }
    .print-btn { padding: 8px 14px; background: #d4551f; color: #fff; border: none; border-radius: 6px; cursor: pointer; font-weight: 600; font-size: 12.5px; }
    @media print { .print-btn { display: none; } body { margin: 0; max-width: none; } }
  </style>
</head>
<body>
  <div class="title-block">
    <div class="tb-top">
      <div>
        <h1>STRUTHUB FABRICATION &amp; CUTTING DRAWING — ${modelName}</h1>
        <div class="tb-sub">Branch 1 on every 3D-printed connector is engraved <strong>${params.template_mode ? 'T#-1' : 'C#-1'}</strong>; remaining sockets are numbered <strong>2, 3, 4…</strong></div>
      </div>
      <button class="print-btn" onclick="window.print()">Print / Save PDF</button>
    </div>
    <div class="tb-grid">
      <div class="tb-cell"><div class="tb-k">Finished Size</div><div class="tb-v mono">${physDimStr}</div></div>
      <div class="tb-cell"><div class="tb-k">Buy Stock Pipes</div><div class="tb-v mono">${frame.stock_plan.length} × ${formatStockLength(params.stock_length_mm, unit)}</div></div>
      <div class="tb-cell"><div class="tb-k">Total Cut / Yield</div><div class="tb-v mono">${formatTotalLength(frame.summary.total_cut_length_mm, unit)} (${yieldPct.toFixed(1)}%)</div></div>
      <div class="tb-cell"><div class="tb-k">Tube / Style</div><div class="tb-v">${params.pipe_od_mm} mm ${params.tube_profile} · ${params.joint_style === 'male_plug' ? 'Male' : 'Female'}</div></div>
      <div class="tb-cell"><div class="tb-k">Units / Date</div><div class="tb-v mono">${unit === 'in' ? 'Inches (1/16")' : 'Millimeters'} · ${today}</div></div>
    </div>
  </div>

  <h2><span>1. Stop-Block Batch Cut Schedule</span><span class="mono muted">${frame.cut_groups.length} saw stops · ${frame.edges.length} pipes total</span></h2>
  <div class="stop-grid">${stopBlockCards}</div>

  <h2><span>2. Stock Pipe Cutting Drawings (Tape Marks From Left End)</span><span class="mono muted">${patterns.length} repeatable pattern${patterns.length > 1 ? 's' : ''} · kerf ${formatLength(params.saw_kerf_mm, unit)}</span></h2>
  ${patternDrawings}

  <h2><span>3. Sharpie Labeling &amp; Bottom-Up Assembly Checklist</span><span class="mono muted">${frame.edges.length} pipes · ${frame.connectors.length} connectors</span></h2>
  <table>
    <thead><tr><th></th><th>Step</th><th>Grp</th><th>Cut Length</th><th>Write on Pipe (Connects)</th><th>ID</th></tr></thead>
    <tbody>${edgeRows}</tbody>
  </table>
</body>
</html>`);
  win.document.close();
}
