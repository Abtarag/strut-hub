import { zipSync, strToU8 } from 'fflate';
import type { FrameParams, SolvedFrame } from '../types';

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

export function buildCutListCsv(frame: SolvedFrame): string {
  const headers = [
    'Edge ID',
    'Cut Group',
    'Cut Length (mm)',
    'Raw Vertex Distance (mm)',
    'From Connector',
    'From Branch',
    'To Connector',
    'To Branch',
    'From Offset (mm)',
    'To Offset (mm)',
    'Exposed Pipe Gap (mm)',
    'Status',
    'Notes',
  ];
  const rows = frame.edges.map((e) => [
    e.id,
    e.cut_group,
    e.cut_length_mm.toFixed(1),
    e.raw_length_mm.toFixed(1),
    e.from_connector_id,
    String(e.from_branch),
    e.to_connector_id,
    String(e.to_branch),
    e.from_offset_mm.toFixed(2),
    e.to_offset_mm.toFixed(2),
    e.sleeve_gap_mm.toFixed(1),
    e.status.toUpperCase(),
    `"${e.status_note.replace(/"/g, '""')}"`,
  ]);
  return [headers.join(','), ...rows.map((r) => r.join(','))].join('\n');
}

export function buildAssemblyReadme(
  modelName: string,
  frame: SolvedFrame,
  params: FrameParams,
): string {
  const lines: string[] = [
    `StrutHub Assembly & Fabrication Package`,
    `=======================================`,
    `Model: ${modelName}`,
    `Physical Dimensions: ${frame.summary.physical_size_mm[0]} x ${frame.summary.physical_size_mm[1]} x ${frame.summary.physical_size_mm[2]} mm`,
    `Pipe / Dowel OD: ${params.pipe_od_mm} mm (Fit clearance: +${params.fit_clearance_mm} mm)`,
    `Socket Wall: ${params.wall_thickness_mm} mm | Engagement Depth: ${params.engagement_depth_mm} mm`,
    `Connectors: ${frame.summary.connector_count} | Struts: ${frame.summary.edge_count}`,
    `Total Cut Length: ${(frame.summary.total_cut_length_mm / 1000).toFixed(2)} m`,
    `Stock Pipes Needed (${params.stock_length_mm} mm, ${params.saw_kerf_mm} mm kerf): ${frame.summary.stock_pipes_needed}`,
    ``,
    `HOW TO READ PRINTED LABELS:`,
    `- Branch 1 on every connector is engraved with "<ConnectorID>-1" (e.g. "C3-1") plus an optional tactile ring near its mouth.`,
    `- All other branches on that connector are engraved with their branch number ("2", "3", "4", ...).`,
    `- Connect each cut strut from "<FromConnector>.<FromBranch>" to "<ToConnector>.<ToBranch>" as listed below.`,
    ``,
    `GROUPED CUT LIST:`,
  ];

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
    lines.push(
      `  ${e.id.padEnd(5)} [Grp ${e.cut_group.padEnd(2)}]  ${e.cut_length_mm
        .toFixed(1)
        .padStart(7)} mm   ${e.from_connector_id}.${e.from_branch} <--> ${e.to_connector_id}.${e.to_branch}`,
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
  const files: Record<string, Uint8Array> = {
    'README_ASSEMBLY.txt': strToU8(buildAssemblyReadme(modelName, frame, params)),
    'cut_list.csv': strToU8(buildCutListCsv(frame)),
  };

  if (fitGaugeStl) {
    files['00_FIT_TEST_GAUGE_PRINT_FIRST.stl'] = fitGaugeStl;
  }

  for (const c of frame.connectors) {
    const stl = connectorStls.get(c.id);
    if (stl) {
      files[`connectors/${c.id}_${c.branches.length}way.stl`] = stl;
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
): void {
  const win = window.open('', '_blank');
  if (!win) return;

  const groupRows = frame.cut_groups
    .map(
      (g) => `<tr>
        <td><strong>${g.group_id}</strong></td>
        <td class="mono">${g.nominal_length_mm.toFixed(1)} mm</td>
        <td class="mono">${g.count}</td>
        <td class="mono small">${g.edge_ids.join(', ')}</td>
      </tr>`,
    )
    .join('');

  const edgeRows = frame.edges
    .map(
      (e) => `<tr>
        <td class="mono"><strong>${e.id}</strong></td>
        <td class="mono">${e.cut_group}</td>
        <td class="mono"><strong>${e.cut_length_mm.toFixed(1)} mm</strong></td>
        <td class="mono">${e.from_connector_id}.${e.from_branch} &harr; ${e.to_connector_id}.${e.to_branch}</td>
        <td class="mono small">${e.from_offset_mm.toFixed(1)} / ${e.to_offset_mm.toFixed(1)} mm</td>
      </tr>`,
    )
    .join('');

  const pipeBars = frame.stock_plan
    .map((p) => {
      const segs = p.cuts_mm
        .map((len, idx) => {
          const pct = Math.max(2, (len / params.stock_length_mm) * 100);
          return `<div class="seg" style="width:${pct.toFixed(2)}%" title="${p.edge_ids[idx]}: ${len} mm">${p.edge_ids[idx]} (${len})</div>`;
        })
        .join('');
      return `<div class="pipe-row">
        <div class="pipe-lbl">Pipe #${p.pipe_index} <span class="muted">(${p.used_mm} / ${params.stock_length_mm} mm, waste ${p.waste_mm} mm)</span></div>
        <div class="pipe-track">${segs}</div>
      </div>`;
    })
    .join('');

  win.document.write(`<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <title>StrutHub Fabrication Guide — ${modelName}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; color: #1a1b1e; max-width: 960px; margin: 28px auto; padding: 0 20px; }
    h1 { font-size: 22px; margin: 0 0 6px; }
    h2 { font-size: 15px; text-transform: uppercase; letter-spacing: 0.06em; margin: 24px 0 10px; border-bottom: 1.5px solid #1a1b1e; padding-bottom: 4px; }
    .meta { display: grid; grid-template-columns: repeat(4, 1fr); gap: 10px; background: #f4f3ef; padding: 12px; border-radius: 6px; font-size: 13px; margin: 14px 0; }
    .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
    .small { font-size: 11px; color: #555; }
    .muted { color: #666; font-size: 12px; }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid #e2dfd7; }
    th { background: #faf9f6; font-weight: 600; }
    .pipe-row { margin-bottom: 10px; }
    .pipe-lbl { font-size: 12px; font-weight: 600; margin-bottom: 3px; }
    .pipe-track { display: flex; gap: 2px; background: #e8e6df; height: 22px; border-radius: 3px; overflow: hidden; padding: 2px; }
    .seg { background: #26619c; color: #fff; font-size: 10px; font-family: monospace; display: flex; align-items: center; justify-content: center; overflow: hidden; white-space: nowrap; border-radius: 2px; }
    @media print { button { display: none; } body { margin: 0; } }
  </style>
</head>
<body>
  <div style="display:flex;justify-content:space-between;align-items:center;">
    <div>
      <h1>StrutHub Fabrication &amp; Cut Guide — ${modelName}</h1>
      <div class="muted">Branch 1 on every connector is engraved <strong>C#-1</strong>; remaining branches are engraved <strong>2, 3, 4...</strong></div>
    </div>
    <button onclick="window.print()" style="padding:8px 14px;background:#d4551f;color:#fff;border:none;border-radius:5px;cursor:pointer;font-weight:600;">Print / Save PDF</button>
  </div>
  <div class="meta">
    <div><strong>Finished Size</strong><br/>${frame.summary.physical_size_mm.join(' × ')} mm</div>
    <div><strong>Tube OD / Fit</strong><br/>${params.pipe_od_mm} mm (+${params.fit_clearance_mm} mm)</div>
    <div><strong>Parts</strong><br/>${frame.summary.connector_count} hubs / ${frame.summary.edge_count} struts</div>
    <div><strong>Raw Stock (${params.stock_length_mm} mm)</strong><br/>${frame.summary.stock_pipes_needed} pipes (${(frame.summary.total_cut_length_mm / 1000).toFixed(2)} m cut)</div>
  </div>
  <h2>Grouped Cut Summary</h2>
  <table><thead><tr><th>Group</th><th>Nominal Cut</th><th>Qty</th><th>Edges</th></tr></thead><tbody>${groupRows}</tbody></table>
  <h2>1D Stock Pipe Cutting Plan (Kerf ${params.saw_kerf_mm} mm)</h2>
  ${pipeBars}
  <h2>Full Assembly Wiring Table</h2>
  <table><thead><tr><th>Edge</th><th>Grp</th><th>Cut Length</th><th>Connects</th><th>Hub Offsets (A/B)</th></tr></thead><tbody>${edgeRows}</tbody></table>
</body>
</html>`);
  win.document.close();
}
