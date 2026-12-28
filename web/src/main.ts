import './styles.css';
import {
  DEFAULT_FRAME_PARAMS,
  DEFAULT_PREP_PARAMS,
  SAMPLE_MODELS,
  TUBE_PRESETS,
} from './presets';
import type {
  ConnectorSpec,
  FrameParams,
  JointStyle,
  MeshPrepParams,
  PreparedGraph,
  SolvedFrame,
  TubeProfile,
} from './types';
import { WasmWorkerPool } from './workers/workerPool';
import { AssemblyViewport } from './viewport/AssemblyViewport';
import { ConnectorViewport } from './viewport/ConnectorViewport';
import {
  buildCutListCsv,
  downloadNested3mfExport,
  downloadProjectZip,
  downloadSinglePart3mf,
  downloadStl,
  openPrintableGuide,
  triggerDownload,
} from './export/exporters';

class StrutHubApp {
  private pool!: WasmWorkerPool;
  private assemblyView!: AssemblyViewport;
  private connectorView!: ConnectorViewport;

  private rawFileBytes: Uint8Array | null = null;
  private currentModelName = 'geodesic_dome.stl';
  private prepParams: MeshPrepParams = { ...DEFAULT_PREP_PARAMS };
  private frameParams: FrameParams = { ...DEFAULT_FRAME_PARAMS };

  private graph: PreparedGraph | null = null;
  private frame: SolvedFrame | null = null;
  private selectedConnectorIdx = 0;

  private stlCache = new Map<string, Uint8Array>();
  private currentInspectorStl: Uint8Array | null = null;
  private currentInspectorName = 'C1 (3-way)';
  private currentInspectorFilename = 'C1.stl';
  private showingFitGauge = false;
  private inspectorGenToken = 0;
  private solveTimer: number | null = null;
  private prepTimer: number | null = null;

  private assemblyStep: number | null = null; // null = full frame
  private playTimer: number | null = null;
  private editMode = false;
  private undoRemovedStack: number[][] = [];

  constructor() {
    this.renderShell();
    this.pool = new WasmWorkerPool({
      onBackendChange: (backend) => this.updateEngineBadge(backend),
    });
    this.updateEngineBadge(this.pool.getBackend());
    this.mountViewports();
    this.bindEvents();
    this.registerPwaWorker();
    void this.loadSample('geodesic_dome');
  }

  private registerPwaWorker(): void {
    if (
      typeof navigator !== 'undefined' &&
      'serviceWorker' in navigator &&
      location.protocol === 'https:' &&
      !location.hostname.endsWith('scf.usercontent.goog')
    ) {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    }
  }

  private updateEngineBadge(backend: string): void {
    const tag = document.getElementById('engine-tag');
    if (!tag) return;
    if (backend === 'js-csp') {
      tag.textContent = 'Rust JS (CSP)';
      tag.title = 'Host preview CSP disables WebAssembly; automatically running wasm2js pure-JS Rust core.';
    } else {
      tag.textContent = 'Rust WASM';
      tag.title = 'Running native compiled Rust WebAssembly core locally in your browser.';
    }
  }

  private renderShell(): void {
    const app = document.getElementById('app')!;
    const sampleOptions = SAMPLE_MODELS.map(
      (s) => `<option value="${s.id}">${s.label}</option>`,
    ).join('');
    const presetOptions =
      TUBE_PRESETS.map((p) => `<option value="${p.id}">${p.name}</option>`).join('') +
      `<option value="custom">Custom Dimensions…</option>`;
    const chevronSvg = `<svg class="accordion-chevron" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 4 10 8 6 12"/></svg>`;
    const uploadSvg = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>`;
    const helpDot = (tip: string) =>
      `<button type="button" class="help-dot" data-help="${tip.replace(/"/g, '&quot;')}" aria-label="More info">?</button>`;

    app.innerHTML = `
      <header class="topbar">
        <div class="brand-group">
          <div class="brand">
            <div class="brand-mark" aria-hidden="true">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                <circle cx="12" cy="12" r="3"/>
                <line x1="12" y1="9" x2="12" y2="3"/>
                <line x1="14.6" y1="13.5" x2="20" y2="16.5"/>
                <line x1="9.4" y1="13.5" x2="4" y2="16.5"/>
              </svg>
            </div>
            <h1 class="brand-title">StrutHub <span class="engine-tag" id="engine-tag">Rust WASM</span></h1>
          </div>
          <div class="divider-v"></div>
          <div class="file-controls">
            <input type="file" id="file-input" accept=".stl,.obj" hidden />
            <button id="btn-upload" class="btn btn-upload-prominent" title="Upload your own .STL or .OBJ 3D model">${uploadSvg}<span>Upload 3D Model</span></button>
            <select id="sample-select" class="select-compact" aria-label="Sample 3D Models">
              ${sampleOptions}
            </select>
          </div>
        </div>

        <div class="metrics-strip" id="metrics-strip">
          <div class="metric-item"><span class="lbl">Hubs</span><span class="val" id="m-hubs">—</span></div>
          <div class="metric-item"><span class="lbl">Struts</span><span class="val" id="m-struts">—</span></div>
          <div class="metric-item"><span class="lbl">Pipe</span><span class="val" id="m-length">—</span></div>
          <div class="metric-item"><span class="lbl">Stock</span><span class="val" id="m-stock">—</span></div>
          <span class="pill pill-ok" id="m-status">Ready</span>
        </div>

        <div class="header-actions">
          <button id="btn-fit-gauge" class="btn" title="Preview &amp; print a small 5-size test strip to dial in your printer's pipe fit">Fit Strip</button>
          <button id="btn-print-guide" class="btn" title="Open printable cut list &amp; stock pipe cutting diagram">Guide</button>
          <button id="btn-export-csv" class="btn" title="Download cut list spreadsheet (.csv)">CSV</button>
          <button id="btn-export-3mf" class="btn" title="Auto-nest all hubs onto 3D-printer bed plates (.3mf)">3MF</button>
          <button id="btn-export-zip" class="btn btn-primary">Export ZIP</button>
        </div>
      </header>

      <main class="workbench">
        <aside class="sidebar-left">
          <div class="sidebar-upload-wrap">
            <button type="button" id="btn-sidebar-upload" class="sidebar-upload-btn" title="Click or drag &amp; drop a 3D file anywhere">
              ${uploadSvg}
              <span>Upload 3D Model</span>
              <span class="sidebar-upload-ext">.STL / .OBJ</span>
            </button>
          </div>

          <section class="panel-section">
            <div class="section-header">
              <h2 class="section-title">Frame &amp; Pipe Material</h2>
              <span class="section-meta" id="phys-dim-meta">—</span>
            </div>

            <div class="field">
              <div class="field-row">
                <label for="in-target-size" class="label-with-help">
                  Finished Size
                  ${helpDot('Sets the largest outer dimension (width, depth, or height) of your real-world built frame in millimeters. Strut cut lengths update automatically.')}
                </label>
                <span class="field-val" id="val-target-size">2200 mm</span>
              </div>
              <input id="in-target-size" type="range" min="250" max="4500" step="25" value="2200" />
            </div>

            <div class="field">
              <div class="field-row">
                <label for="in-preset" class="label-with-help">
                  Pipe / Dowel Preset
                  ${helpDot('Pre-fills common hardware-store PVC pipes, steel conduit, wooden dowels, and square tubing. Pick Custom to type your own measured stock size.')}
                </label>
              </div>
              <select id="in-preset" class="input-select">${presetOptions}</select>
            </div>

            <div class="field">
              <div class="field-row">
                <label class="label-with-help">
                  Connector Style
                  ${helpDot('Female Socket wraps around the outside of any pipe or solid dowel (strongest & works with everything). Male Plug inserts inside hollow tubing for a sleek flush outer look.')}
                </label>
              </div>
              <div class="seg-control" id="seg-joint-style" role="group" aria-label="Connector Style">
                <button type="button" class="seg-btn active" data-val="female_socket">Female Socket</button>
                <button type="button" class="seg-btn" data-val="male_plug">Male Plug</button>
              </div>
            </div>

            <div class="field">
              <div class="field-row">
                <label class="label-with-help">
                  Tube Shape
                  ${helpDot('Match the shape of your stock material: round PVC/dowels/conduit or square aluminum/wood tubing.')}
                </label>
              </div>
              <div class="seg-control" id="seg-profile" role="group" aria-label="Tube Shape">
                <button type="button" class="seg-btn active" data-val="round">Round Tube</button>
                <button type="button" class="seg-btn" data-val="square">Square Tube</button>
              </div>
            </div>

            <div class="field field-grid">
              <div>
                <div class="field-row">
                  <label for="in-od" id="lbl-od">Outer Dia (mm)</label>
                </div>
                <input id="in-od" class="input-num" type="number" step="0.1" min="4" max="80" value="21.34" />
              </div>
              <div>
                <div class="field-row">
                  <label for="in-clear" class="label-with-help">
                    Clearance (mm)
                    <button type="button" class="guide-link-btn" id="btn-clearance-guide" title="Open material-by-material clearance guide">Guide</button>
                  </label>
                </div>
                <input id="in-clear" class="input-num" type="number" step="0.05" min="-0.2" max="2.0" value="0.30" />
              </div>
            </div>

            <div class="field field-grid" id="row-pipe-id" style="display:none;">
              <div>
                <label for="in-id" id="lbl-id" class="label-with-help">
                  Inner Dia (mm)
                  ${helpDot('Inside opening of your hollow tube. Male plug pegs are sized to Inner Diameter minus Fit Clearance.')}
                </label>
                <input id="in-id" class="input-num" type="number" step="0.1" min="3" max="75" value="15.80" />
              </div>
              <div style="display:flex;align-items:flex-end;">
                <div class="hint-text" style="margin:0;">Peg = ID − Clearance (flush OD collar).</div>
              </div>
            </div>

            <div class="field field-grid">
              <div>
                <label for="in-ribs" class="label-with-help">
                  Grip Ribs
                  ${helpDot('Thin internal ridges (crush ribs) that gently flex when you push the pipe in—eliminating wobble even if pipe diameters vary slightly.')}
                </label>
                <select id="in-ribs" class="input-select">
                  <option value="0">Off (Smooth)</option>
                  <option value="4" selected>4 Ribs (Grip)</option>
                  <option value="6">6 Ribs (Heavy)</option>
                  <option value="8">8 Ribs (Fine)</option>
                </select>
              </div>
              <div>
                <label for="in-rib-h">Rib Height (mm)</label>
                <input id="in-rib-h" class="input-num" type="number" step="0.05" min="0.15" max="0.85" value="0.35" />
              </div>
            </div>
          </section>

          <details class="accordion" id="acc-socket-opts">
            <summary class="accordion-summary">
              <span class="accordion-left">${chevronSvg}<span class="section-title">Connector &amp; Print</span></span>
              <span class="section-meta" id="meta-socket-opts">3.2mm · Auto</span>
            </summary>
            <div class="accordion-body">
              <div class="field field-grid">
                <div>
                  <label for="in-wall" class="label-with-help">
                    Wall (mm)
                    ${helpDot('Thickness of the 3D-printed socket walls. 3.0–3.5 mm gives strong, durable joints for PVC or wooden frames.')}
                  </label>
                  <input id="in-wall" class="input-num" type="number" step="0.2" min="1.6" max="12" value="3.2" />
                </div>
                <div>
                  <label for="in-engage" class="label-with-help">
                    Depth (mm)
                    ${helpDot('How far each pipe slides into its socket (or how long each male peg is). Deeper = stiffer joints.')}
                  </label>
                  <input id="in-engage" class="input-num" type="number" step="1" min="8" max="80" value="26" />
                </div>
              </div>

              <div class="field field-grid">
                <div>
                  <label for="in-fillet" class="label-with-help">
                    Hub Fillet (mm)
                    ${helpDot('Smooth curved transition where branches meet the center hub. Bigger fillets make connectors much stronger against snapping.')}
                  </label>
                  <input id="in-fillet" class="input-num" type="number" step="0.5" min="1" max="20" value="6.5" />
                </div>
                <div>
                  <label for="in-fastener" class="label-with-help">
                    Bolt Hole (mm)
                    ${helpDot('Adds a cross-hole through every branch so you can lock pipes with a screw, bolt, or pin. Set to 0 for no holes.')}
                  </label>
                  <input id="in-fastener" class="input-num" type="number" step="0.5" min="0" max="10" value="0" />
                </div>
              </div>

              <div class="field">
                <label for="in-quality" class="label-with-help" style="margin-bottom:4px;">
                  3D Print Smoothness
                  ${helpDot('Controls triangle detail of exported STL/3MF files. Auto gives crisp readable engravings while keeping downloads fast.')}
                </label>
                <select id="in-quality" class="input-select">
                  <option value="0" selected>Auto (Balanced Print Quality)</option>
                  <option value="0.65">Fast Draft (0.65 mm)</option>
                  <option value="0.45">Standard Print (0.45 mm)</option>
                  <option value="0.35">Fine Detail (0.35 mm)</option>
                </select>
              </div>

              <label class="checkbox-row">
                <input id="in-closing-sockets" type="checkbox" />
                <span class="label-with-help">Open-C Closing Sockets <span class="pill pill-teal" id="closing-count-pill">Off</span> ${helpDot('Cuts a side drop-in slot on final loop-closing struts so you can snap the last pipe into place without flexing the whole frame.')}</span>
              </label>
              <label class="checkbox-row">
                <input id="in-merge-bridges" type="checkbox" />
                <span class="label-with-help">Merge Colliding Short Edges ${helpDot('Fuses two nearby hubs into one single 3D-printed bridge piece when the edge between them is too short for a pipe.')}</span>
              </label>
              <label class="checkbox-row">
                <input id="in-template-mode" type="checkbox" />
                <span class="label-with-help">Identical Hub Templates <span class="pill pill-info" id="sym-savings-pill">—</span> ${helpDot('Finds hubs with the exact same branch angles and groups them into shared templates (like T1 ×12) so you can print copies of fewer unique files.')}</span>
              </label>
              <label class="checkbox-row">
                <input id="in-labels" type="checkbox" checked />
                <span class="label-with-help">Engraved Branch IDs (<code>C#-1</code>, <code>2, 3…</code>) ${helpDot('Carves the hub ID and branch numbers directly into every 3D-printed connector so assembly is foolproof.')}</span>
              </label>
              <label class="checkbox-row">
                <input id="in-b1ring" type="checkbox" checked />
                <span class="label-with-help">Branch-1 Tactile Ring ${helpDot('Adds a subtle machined groove near the mouth of Branch 1 on Female Sockets so you can spot Branch 1 instantly by touch.')}</span>
              </label>
              <label class="checkbox-row">
                <input id="in-flatbase" type="checkbox" checked />
                <span class="label-with-help">Auto-Orient + Flat Base Pad ${helpDot('Rotates each connector for minimal 3D-printer supports and shaves a tiny flat spot on the bottom for rock-solid bed adhesion.')}</span>
              </label>
            </div>
          </details>

          <details class="accordion" id="acc-mesh-prep">
            <summary class="accordion-summary">
              <span class="accordion-left">${chevronSvg}<span class="section-title">Simplify 3D Model</span></span>
              <span class="section-meta" id="mesh-raw-meta">—</span>
            </summary>
            <div class="accordion-body">
              <div class="field">
                <div class="field-row">
                  <label for="in-coplanar" class="label-with-help">
                    Remove Flat Diagonals
                    ${helpDot('Removes diagonal lines across flat walls (like the X across a square face). Keep at 0° for maximum triangle rigidity, or raise to 2°+ for open square/polygon faces.')}
                  </label>
                  <span class="field-val" id="val-coplanar">0.5°</span>
                </div>
                <input id="in-coplanar" type="range" min="0" max="20" step="0.5" value="0.5" />
              </div>

              <div class="field">
                <div class="field-row">
                  <label for="in-decimate" class="label-with-help">
                    Reduce Complexity
                    ${helpDot('Automatically simplifies high-detail 3D models (via quadric mesh decimation) into fewer hubs and pipes so the physical frame stays practical to build.')}
                  </label>
                  <span class="field-val" id="val-decimate">Full</span>
                </div>
                <input id="in-decimate" type="range" min="0" max="100" step="1" value="100" />
              </div>

              <div class="field">
                <div class="field-row">
                  <label for="in-short-edge" class="label-with-help">
                    Merge Tiny Edges
                    ${helpDot('Collapses very short edges in the uploaded model that would otherwise be too short to cut from pipe.')}
                  </label>
                  <span class="field-val" id="val-short-edge">Off</span>
                </div>
                <input id="in-short-edge" type="range" min="0" max="10" step="0.5" value="0" />
              </div>
            </div>
          </details>

          <details class="accordion" id="acc-stock-bed">
            <summary class="accordion-summary">
              <span class="accordion-left">${chevronSvg}<span class="section-title">Stock Pipe &amp; Printer Bed</span></span>
              <span class="section-meta" id="meta-stock-bed">3048mm · 220mm</span>
            </summary>
            <div class="accordion-body">
              <div class="field field-grid">
                <div>
                  <label for="in-stock" class="label-with-help">
                    Raw Pipe (mm)
                    ${helpDot('Length of each uncut pipe or dowel you buy at the store (e.g. 3048 mm = 10 ft US PVC).')}
                  </label>
                  <input id="in-stock" class="input-num" type="number" step="50" min="300" max="12000" value="3048" />
                </div>
                <div>
                  <label for="in-kerf" class="label-with-help">
                    Saw Kerf (mm)
                    ${helpDot('Width of material turned into dust by your saw blade on each cut (typically 2–3 mm). Automatically included in the Stock Plan.')}
                  </label>
                  <input id="in-kerf" class="input-num" type="number" step="0.5" min="0" max="10" value="3.0" />
                </div>
              </div>
              <div class="field field-grid">
                <div>
                  <label for="in-bed" class="label-with-help">
                    Printer Bed (mm)
                    ${helpDot('Width of your 3D printer build plate (e.g. 220 mm for Ender 3 / Bambu). Flags any hub that is too big to fit.')}
                  </label>
                  <input id="in-bed" class="input-num" type="number" step="10" min="120" max="600" value="220" />
                </div>
                <div>
                  <label for="in-grouptol" class="label-with-help">
                    Group Tol (mm)
                    ${helpDot('Buckets nearly identical strut lengths (within ±this tolerance) into one Cut Group (A, B, C…) to speed up batch cutting.')}
                  </label>
                  <input id="in-grouptol" class="input-num" type="number" step="0.1" min="0.1" max="5" value="0.5" />
                </div>
              </div>
            </div>
          </details>

          <section class="panel-section" style="border-bottom:none;">
            <div class="section-header">
              <h2 class="section-title">Checks &amp; Stability</h2>
              <span class="pill pill-ok" id="stability-pill">—</span>
            </div>
            <div class="diag-list" id="diag-list">
              <div class="hint-text">Analyzing structure…</div>
            </div>
          </section>
        </aside>

        <section class="viewport-stage intro-active" id="viewport-stage">
          <div class="viewport-canvas" id="assembly-canvas"></div>

          <div class="intro-overlay" id="intro-overlay" aria-label="StrutHub overview — click anywhere to explore">
            <div class="intro-top-strip">
              <div class="intro-headline">
                <span>3D Model</span>
                <span class="intro-arrow">→</span>
                <span>Cut Pipes</span>
                <span class="intro-arrow">+</span>
                <span class="hl-accent">3D-Printed Hubs</span>
              </div>
              <div class="intro-diagram" aria-hidden="true">
                <span class="intro-node">
                  <svg width="24" height="24" viewBox="0 0 28 28" fill="none">
                    <polygon points="14,3 24,9 24,19 14,25 4,19 4,9" fill="#f1efe9" stroke="#191b1f" stroke-width="1.7" stroke-linejoin="round"/>
                    <polyline points="4,9 14,15 24,9" stroke="#191b1f" stroke-width="1.4" stroke-linejoin="round"/>
                    <line x1="14" y1="15" x2="14" y2="25" stroke="#191b1f" stroke-width="1.4"/>
                    <line x1="14" y1="3" x2="14" y2="15" stroke="#8b909a" stroke-width="1.1" stroke-dasharray="2 2"/>
                  </svg>
                  STL / OBJ
                </span>
                <span class="intro-arrow">→</span>
                <span class="intro-node">
                  <svg width="28" height="24" viewBox="0 0 32 24" fill="none">
                    <line x1="4" y1="6" x2="28" y2="6" stroke="#8b909a" stroke-width="1.1"/>
                    <line x1="4" y1="4" x2="4" y2="8" stroke="#8b909a" stroke-width="1.2"/>
                    <line x1="28" y1="4" x2="28" y2="8" stroke="#8b909a" stroke-width="1.2"/>
                    <rect x="4" y="11" width="24" height="7" rx="3.5" fill="#26619c" stroke="#1b4875" stroke-width="1.3"/>
                    <ellipse cx="26.2" cy="14.5" rx="1.6" ry="3.1" fill="#8bb7e3"/>
                  </svg>
                  Cut List
                </span>
                <span class="intro-arrow">+</span>
                <span class="intro-node">
                  <svg width="24" height="24" viewBox="0 0 28 28" fill="none">
                    <line x1="14" y1="14" x2="14" y2="4" stroke="#d4551f" stroke-width="4.5" stroke-linecap="round"/>
                    <line x1="14" y1="14" x2="22.8" y2="19.5" stroke="#d4551f" stroke-width="4.5" stroke-linecap="round"/>
                    <line x1="14" y1="14" x2="5.2" y2="19.5" stroke="#d4551f" stroke-width="4.5" stroke-linecap="round"/>
                    <circle cx="14" cy="14" r="4.5" fill="#b84616"/>
                    <circle cx="14" cy="4" r="1.4" fill="#fff"/>
                    <circle cx="22.8" cy="19.5" r="1.4" fill="#fff"/>
                    <circle cx="5.2" cy="19.5" r="1.4" fill="#fff"/>
                  </svg>
                  Labeled Hubs
                </span>
              </div>
            </div>

            <div class="intro-callouts" aria-hidden="true">
              <div class="intro-callout callout-left">
                <span class="dot" style="background:#56a0eb;"></span>
                Cut-to-length pipes
              </div>
              <div class="intro-callout callout-right">
                <span class="dot" style="background:#f27744;"></span>
                3D-printed labeled hubs →
              </div>
            </div>

            <div class="intro-bottom-dock">
              <div class="intro-cta-row">
                <button type="button" class="intro-upload-hero" id="btn-intro-upload">
                  ${uploadSvg}
                  <span>Upload .STL / .OBJ</span>
                </button>
                <button type="button" class="intro-sample-chip" data-intro-sample="pyramid">Pyramid</button>
                <button type="button" class="intro-sample-chip" data-intro-sample="cube">Cube</button>
                <button type="button" class="intro-sample-chip" data-intro-sample="faceted_vase">Lantern</button>
              </div>
              <div class="intro-dismiss-hint">Click anywhere to explore</div>
            </div>
          </div>

          <div class="viewport-overlay-top">
            <div class="viewport-toolbar">
              <button class="toggle-chip active" id="tog-ghost" title="Show translucent original 3D shape">Ghost</button>
              <button class="toggle-chip active" id="tog-labels" title="Show hub ID tags in 3D">IDs</button>
              <button class="toggle-chip" id="tog-xray" title="Make struts translucent to inspect inner hubs">X-Ray</button>
              <button class="toggle-chip" id="tog-stability" title="Show center-of-mass &amp; ground footprint stability">Stability</button>
              <button class="toggle-chip" id="tog-build-order" title="Step through rigid bottom-up assembly sequence">Build Order</button>
              <button class="toggle-chip" id="tog-edit-frame" title="Click hubs to remove them and create openings or doorways">Edit Hubs</button>
              <button class="toggle-chip" id="btn-fit-cam" title="Re-center 3D camera">Reset</button>
            </div>
            <div class="viewport-toolbar" style="padding: 4px 10px; font-family: var(--font-mono); font-size: 11px;" id="model-filename-pill">
              geodesic_dome.stl
            </div>
          </div>

          <div class="viewport-overlay-bottom">
            <div class="viewport-hint" id="viewport-hint">
              Click any hub to inspect · Drag to orbit · Use <strong>Edit Hubs</strong> to remove connectors &amp; make openings
            </div>
            <div class="edit-frame-bar hidden" id="edit-frame-bar">
              <div class="edit-frame-msg">
                <strong>Edit Mode:</strong> Click any hub to remove it (makes openings/doorways). Click faded red spheres to restore.
                <span class="pill pill-err" id="edit-removed-pill">0 removed</span>
              </div>
              <div class="edit-frame-actions">
                <button class="btn btn-sm" id="btn-edit-undo" disabled>Undo</button>
                <button class="btn btn-sm" id="btn-edit-restore-all" disabled>Restore All</button>
                <button class="btn btn-sm btn-primary" id="btn-edit-done">Done</button>
              </div>
            </div>
            <div class="assembly-scrubber hidden" id="assembly-scrubber">
              <button class="btn btn-sm" id="btn-step-play" title="Play rigid-first bottom-up assembly order">▶ Play</button>
              <button class="btn btn-sm" id="btn-step-prev" aria-label="Previous assembly step">◀</button>
              <input id="in-step-slider" class="scrubber-slider" type="range" min="1" max="60" value="1" />
              <button class="btn btn-sm" id="btn-step-next" aria-label="Next assembly step">▶</button>
              <button class="btn btn-sm" id="btn-step-full" title="Show full completed frame">Full</button>
              <span class="scrubber-info" id="scrubber-info">Step 1</span>
            </div>
          </div>
        </section>

        <aside class="sidebar-right">
          <div class="tab-bar" role="tablist">
            <button class="tab-btn active" data-tab="inspector" id="tab-btn-inspector">Connector 3D</button>
            <button class="tab-btn" data-tab="cutlist" id="tab-btn-cutlist">Cut List</button>
            <button class="tab-btn" data-tab="stock" id="tab-btn-stock">Stock Plan</button>
          </div>

          <div class="tab-pane active" id="pane-inspector">
            <div class="inspector-viewer-wrap" id="inspector-viewer-wrap">
              <div class="inspector-canvas" id="connector-canvas"></div>
              <div class="inspector-overlay-top">
                <span class="inspector-badge" id="inspector-stl-badge">C1 · Generating…</span>
                <div style="display:flex;gap:5px;">
                  <button class="btn btn-sm" id="btn-toggle-wire">Wire</button>
                  <button class="btn btn-sm" id="btn-expand-inspector">Expand</button>
                </div>
              </div>
              <div class="inspector-loading" id="inspector-loading">
                <div class="spinner"></div>
                <span>Meshing Rust SDF solid…</span>
              </div>
            </div>

            <div class="connector-selector-bar">
              <div style="display:flex;align-items:center;gap:5px;min-width:0;">
                <button class="btn btn-sm" id="btn-prev-conn" aria-label="Previous connector">◀</button>
                <select id="connector-select" class="select-compact" style="height:27px;max-width:128px;font-family:var(--font-mono);font-weight:600;"></select>
                <button class="btn btn-sm" id="btn-next-conn" aria-label="Next connector">▶</button>
              </div>
              <div style="display:flex;gap:4px;">
                <button class="btn btn-sm btn-danger-subtle" id="btn-remove-selected-hub" title="Remove this connector &amp; its attached struts (create an opening)">Remove</button>
                <button class="btn btn-sm" id="btn-download-single-3mf" title="Download single part as .3MF (millimeters + named)">3MF</button>
                <button class="btn btn-sm btn-primary" id="btn-download-single-stl">STL</button>
              </div>
            </div>

            <div class="connector-stats-grid" id="connector-stats">
              <div class="stat-box"><div class="k">Group</div><div class="v" id="cs-sym">—</div></div>
              <div class="stat-box"><div class="k">Min Angle</div><div class="v" id="cs-ang">—</div></div>
              <div class="stat-box"><div class="k">Print Box</div><div class="v" id="cs-box">—</div></div>
            </div>

            <div class="table-wrap">
              <div class="section-header" style="margin-bottom:6px;">
                <h3 class="section-title">Branch Engravings &amp; Connections</h3>
              </div>
              <table class="data-table">
                <thead>
                  <tr>
                    <th>Engraved</th>
                    <th>Connects To</th>
                    <th>Stop</th>
                    <th>Cut Len</th>
                  </tr>
                </thead>
                <tbody id="branch-tbody"></tbody>
              </table>

              <details class="sub-accordion" id="acc-templates">
                <summary>
                  <span class="section-title">Identical Hub Templates</span>
                  <span class="section-meta" id="templates-meta">—</span>
                </summary>
                <div class="sub-accordion-body">
                  <table class="data-table">
                    <thead>
                      <tr>
                        <th>Template</th>
                        <th>Way</th>
                        <th>Qty</th>
                        <th>Instances</th>
                      </tr>
                    </thead>
                    <tbody id="templates-tbody"></tbody>
                  </table>
                </div>
              </details>
            </div>
          </div>

          <div class="tab-pane" id="pane-cutlist">
            <div class="table-wrap">
              <div class="section-header" style="margin-bottom:6px;">
                <h3 class="section-title">Grouped Cut Summary</h3>
                <span class="section-meta" id="groups-meta">—</span>
              </div>
              <table class="data-table">
                <thead>
                  <tr>
                    <th>Grp</th>
                    <th>Cut Length</th>
                    <th>Qty</th>
                    <th>Struts</th>
                  </tr>
                </thead>
                <tbody id="groups-tbody"></tbody>
              </table>

              <div class="section-header" style="margin:16px 0 6px;">
                <h3 class="section-title">Rigid Build Order &amp; Wiring</h3>
                <span class="section-meta">Click row to locate</span>
              </div>
              <table class="data-table">
                <thead>
                  <tr>
                    <th>Step</th>
                    <th>Cut (mm)</th>
                    <th>From &harr; To</th>
                    <th>Tag</th>
                  </tr>
                </thead>
                <tbody id="edges-tbody"></tbody>
              </table>
            </div>
          </div>

          <div class="tab-pane" id="pane-stock">
            <div class="table-wrap" style="padding-bottom:0;">
              <div class="section-header" style="margin-bottom:4px;">
                <h3 class="section-title">1D Stock Pipe Cutting Plan</h3>
                <span class="section-meta" id="stock-meta">—</span>
              </div>
              <div class="hint-text" style="margin-bottom:8px;">
                Exact Branch-and-Bound 1D cutting-stock optimization accounting for saw kerf (minimizes stock pipes &amp; consolidates offcuts). Click any segment to locate it on the 3D frame.
              </div>
            </div>
            <div class="stock-list" id="stock-list"></div>
          </div>
        </aside>
      </main>

      <!-- Material Fit Clearance Guide Modal -->
      <div class="welcome-backdrop" id="clearance-modal" role="dialog" aria-modal="true" aria-labelledby="clearance-title">
        <div class="guide-card">
          <div class="welcome-header" style="margin-bottom:8px;">
            <div>
              <h2 class="welcome-title" id="clearance-title" style="font-size:16.5px;">Pipe &amp; Dowel Fit Clearance Guide</h2>
              <p class="welcome-sub" style="font-size:12px;">Clearance is the extra gap (mm) added between your tube and the 3D-printed socket to account for printer shrinkage and material tolerances.</p>
            </div>
            <button type="button" class="btn btn-sm" id="btn-clearance-close" aria-label="Close clearance guide">✕</button>
          </div>

          <table class="guide-table">
            <thead>
              <tr>
                <th>Material / Stock</th>
                <th>Recommended</th>
                <th>Feel &amp; Notes</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td><strong>Carbon / Precision Aluminum</strong></td>
                <td class="mono">0.20 – 0.25 mm</td>
                <td>Very consistent diameter; snug press-fit.</td>
              </tr>
              <tr>
                <td><strong>PVC Pipe / EMT Conduit</strong></td>
                <td class="mono">0.25 – 0.35 mm</td>
                <td><strong>0.30 mm</strong> default with 4 Grip Ribs is ideal.</td>
              </tr>
              <tr>
                <td><strong>Wooden Dowels / Wood Strips</strong></td>
                <td class="mono">0.35 – 0.50 mm</td>
                <td>Wood varies with humidity &amp; grain; go slightly looser.</td>
              </tr>
              <tr>
                <td><strong>Permanent Glue / Epoxy</strong></td>
                <td class="mono">+0.10 mm extra</td>
                <td>Leaves thin space for adhesive without binding.</td>
              </tr>
            </tbody>
          </table>

          <div class="hint-text" style="margin-bottom:6px;color:var(--ink-secondary);"><strong>Quick-apply a recommended value:</strong></div>
          <div class="guide-preset-row">
            <button type="button" class="btn btn-sm" data-apply-clearance="0.25">0.25 mm (Metal/Carbon)</button>
            <button type="button" class="btn btn-sm" data-apply-clearance="0.30">0.30 mm (PVC Default)</button>
            <button type="button" class="btn btn-sm" data-apply-clearance="0.40">0.40 mm (Wood Dowel)</button>
            <button type="button" class="btn btn-sm" data-apply-clearance="0.50">0.50 mm (Easy / Glue)</button>
          </div>

          <div class="welcome-footer" style="margin-top:8px;">
            <span>Unsure about your printer? Print a 10-min 5-size test strip first.</span>
            <button type="button" class="btn btn-sm btn-primary" id="btn-guide-fit-strip">Preview Fit Strip</button>
          </div>
        </div>
      </div>

      <!-- Floating Smart Tooltip Popover -->
      <div class="help-popover" id="help-popover" role="tooltip"></div>

      <div class="drop-overlay" id="drop-overlay">
        <div class="drop-card">
          <h2>Drop 3D Model (.STL or .OBJ)</h2>
          <div style="color:var(--ink-secondary);">Processed 100% locally in your browser with Rust WebAssembly</div>
        </div>
      </div>

      <div class="modal-backdrop" id="export-modal">
        <div class="modal-box">
          <h3 style="margin:0;font-size:15px;" id="export-modal-title">Generating All Connector Solids…</h3>
          <div class="hint-text" id="export-modal-sub">Meshing smoothly filleted hubs via Rust SDF engine</div>
          <div class="progress-track"><div class="progress-fill" id="export-progress-fill"></div></div>
          <div class="mono" style="font-size:11.5px;color:var(--ink-secondary);" id="export-progress-txt">0 / 0</div>
        </div>
      </div>
    `;
  }

  private mountViewports(): void {
    const assemblyContainer = document.getElementById('assembly-canvas')!;
    this.assemblyView = new AssemblyViewport(assemblyContainer, {
      onSelectConnector: (idx) => {
        if (this.editMode) {
          this.removeConnectorByIndex(idx);
        } else {
          this.selectConnector(idx);
        }
      },
      onSelectEdge: (idx) => {
        if (!this.editMode) {
          this.selectEdge(idx);
        }
      },
      onRestoreVertex: (rawVertexIdx) => {
        if (this.editMode) {
          this.restoreVertex(rawVertexIdx);
        }
      },
    });

    const connectorContainer = document.getElementById('connector-canvas')!;
    this.connectorView = new ConnectorViewport(connectorContainer);
  }

  private bindEvents(): void {
    const fileInput = document.getElementById('file-input') as HTMLInputElement;
    const viewportStage = document.getElementById('viewport-stage')!;
    const introOverlay = document.getElementById('intro-overlay')!;
    const clearanceModal = document.getElementById('clearance-modal')!;
    const closeClearance = () => clearanceModal.classList.remove('visible');

    let introDismissed = false;
    const dismissIntro = () => {
      if (introDismissed) return;
      introDismissed = true;
      introOverlay.classList.add('dismissed');
      viewportStage.classList.remove('intro-active');
      this.assemblyView.setAutoRotate(false);
    };

    const loadUploadedFile = async (f: File) => {
      dismissIntro();
      const buf = await f.arrayBuffer();
      this.rawFileBytes = new Uint8Array(buf);
      this.currentModelName = f.name;
      this.prepParams.target_triangles = 0;
      (document.getElementById('in-decimate') as HTMLInputElement).value = '100';
      document.getElementById('val-decimate')!.textContent = 'Full';
      this.clearExcludedVertices(false);
      await this.runPrepAndSolve(true);
    };

    const triggerUpload = () => {
      dismissIntro();
      fileInput.click();
    };

    document.getElementById('btn-upload')!.addEventListener('click', triggerUpload);
    document.getElementById('btn-sidebar-upload')!.addEventListener('click', triggerUpload);
    document.getElementById('btn-intro-upload')!.addEventListener('click', (e) => {
      e.stopPropagation();
      triggerUpload();
    });

    // Clicking anywhere on the floating intro overlay smoothly fades it out
    introOverlay.addEventListener('click', () => {
      dismissIntro();
    });

    // Interacting with any sidebar or topbar control also gently clears the intro overlay
    document.querySelectorAll('.sidebar-left, .sidebar-right, .topbar').forEach((panel) => {
      panel.addEventListener('pointerdown', () => dismissIntro(), { passive: true });
    });

    document.querySelectorAll<HTMLButtonElement>('[data-intro-sample]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const sid = btn.dataset.introSample!;
        (document.getElementById('sample-select') as HTMLSelectElement).value = sid;
        dismissIntro();
        void this.loadSample(sid);
      });
    });

    // Material Clearance Guide modal
    document.getElementById('btn-clearance-guide')!.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      dismissIntro();
      clearanceModal.classList.add('visible');
    });
    document.getElementById('btn-clearance-close')!.addEventListener('click', closeClearance);
    clearanceModal.addEventListener('click', (e) => {
      if (e.target === clearanceModal) closeClearance();
    });
    document.querySelectorAll<HTMLButtonElement>('[data-apply-clearance]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const v = parseFloat(btn.dataset.applyClearance!);
        if (!Number.isFinite(v)) return;
        this.frameParams.fit_clearance_mm = v;
        (document.getElementById('in-clear') as HTMLInputElement).value = v.toFixed(2);
        closeClearance();
        this.scheduleSolve();
      });
    });
    document.getElementById('btn-guide-fit-strip')!.addEventListener('click', () => {
      closeClearance();
      void this.previewFitGauge();
    });

    // Global Escape key closes modals, dismisses intro, or exits Edit Mode
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        if (clearanceModal.classList.contains('visible')) {
          closeClearance();
        } else if (!introDismissed) {
          dismissIntro();
        } else if (this.editMode) {
          this.setEditMode(false);
        }
      }
    });

    // Smart fixed-position floating tooltip popover for all `?` help badges
    const popover = document.getElementById('help-popover')!;
    const showHelp = (anchor: HTMLElement) => {
      const text = anchor.dataset.help;
      if (!text) return;
      popover.textContent = text;
      popover.classList.add('visible');
      const rect = anchor.getBoundingClientRect();
      const pw = popover.offsetWidth || 260;
      const ph = popover.offsetHeight || 70;
      let left = rect.right + 10;
      if (left + pw > window.innerWidth - 12) {
        left = Math.max(12, rect.left - pw - 10);
      }
      let top = rect.top - 8;
      if (top + ph > window.innerHeight - 12) {
        top = Math.max(12, window.innerHeight - ph - 12);
      }
      popover.style.left = `${Math.round(left)}px`;
      popover.style.top = `${Math.round(top)}px`;
    };
    const hideHelp = () => popover.classList.remove('visible');

    document.querySelectorAll<HTMLElement>('.help-dot[data-help]').forEach((el) => {
      el.addEventListener('mouseenter', () => showHelp(el));
      el.addEventListener('mouseleave', hideHelp);
      el.addEventListener('focus', () => showHelp(el));
      el.addEventListener('blur', hideHelp);
      el.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        showHelp(el);
      });
    });
    document.addEventListener('click', (e) => {
      if (!(e.target instanceof HTMLElement) || !e.target.closest('.help-dot')) {
        hideHelp();
      }
    });

    fileInput.addEventListener('change', async () => {
      const f = fileInput.files?.[0];
      if (!f) return;
      await loadUploadedFile(f);
      fileInput.value = '';
    });

    const sampleSel = document.getElementById('sample-select') as HTMLSelectElement;
    sampleSel.addEventListener('change', () => {
      dismissIntro();
      void this.loadSample(sampleSel.value);
    });

    // Global drag & drop
    const dropOverlay = document.getElementById('drop-overlay')!;
    let dragDepth = 0;
    window.addEventListener('dragenter', (e) => {
      e.preventDefault();
      dragDepth++;
      dropOverlay.classList.add('visible');
    });
    window.addEventListener('dragover', (e) => e.preventDefault());
    window.addEventListener('dragleave', () => {
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) dropOverlay.classList.remove('visible');
    });
    window.addEventListener('drop', async (e) => {
      e.preventDefault();
      dragDepth = 0;
      dropOverlay.classList.remove('visible');
      const f = e.dataTransfer?.files?.[0];
      if (!f) return;
      await loadUploadedFile(f);
    });

    // Mesh Prep sliders
    const inCoplanar = document.getElementById('in-coplanar') as HTMLInputElement;
    inCoplanar.addEventListener('input', () => {
      this.prepParams.coplanar_angle_deg = parseFloat(inCoplanar.value);
      document.getElementById('val-coplanar')!.textContent = `${this.prepParams.coplanar_angle_deg.toFixed(1)}°`;
      this.schedulePrep();
    });

    const inDecimate = document.getElementById('in-decimate') as HTMLInputElement;
    inDecimate.addEventListener('input', () => {
      const pct = parseInt(inDecimate.value, 10);
      const rawTris = this.graph?.stats.raw_triangles ?? 0;
      if (pct >= 100 || rawTris <= 8) {
        this.prepParams.target_triangles = 0;
        document.getElementById('val-decimate')!.textContent = 'Full';
      } else {
        const target = Math.max(6, Math.round((rawTris * pct) / 100));
        this.prepParams.target_triangles = target;
        document.getElementById('val-decimate')!.textContent = `~${target} tris`;
      }
      this.schedulePrep();
    });

    const inShort = document.getElementById('in-short-edge') as HTMLInputElement;
    inShort.addEventListener('input', () => {
      const pct = parseFloat(inShort.value);
      this.prepParams.min_edge_ratio = pct / 100;
      document.getElementById('val-short-edge')!.textContent = pct <= 0 ? 'Off' : `${pct.toFixed(1)}% diag`;
      this.schedulePrep();
    });

    // Scale, Preset, Joint Style, Profile
    const inTarget = document.getElementById('in-target-size') as HTMLInputElement;
    inTarget.addEventListener('input', () => {
      this.frameParams.target_size_mm = parseFloat(inTarget.value);
      document.getElementById('val-target-size')!.textContent = `${this.frameParams.target_size_mm} mm`;
      this.scheduleSolve();
    });

    const inPreset = document.getElementById('in-preset') as HTMLSelectElement;
    inPreset.addEventListener('change', () => {
      const p = TUBE_PRESETS.find((x) => x.id === inPreset.value);
      if (!p) return;
      this.frameParams.tube_profile = p.profile;
      this.frameParams.pipe_od_mm = p.pipe_od_mm;
      this.frameParams.pipe_id_mm = p.pipe_id_mm;
      this.frameParams.wall_thickness_mm = p.wall_thickness_mm;
      this.frameParams.engagement_depth_mm = p.engagement_depth_mm;
      this.frameParams.fillet_radius_mm = p.fillet_radius_mm;
      this.frameParams.stock_length_mm = p.stock_length_mm;
      this.syncInputsFromParams();
      this.scheduleSolve();
    });

    document.querySelectorAll<HTMLButtonElement>('#seg-joint-style .seg-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.frameParams.joint_style = btn.dataset.val as JointStyle;
        this.syncProfileLabels();
        this.scheduleSolve();
      });
    });

    document.querySelectorAll<HTMLButtonElement>('#seg-profile .seg-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.frameParams.tube_profile = btn.dataset.val as TubeProfile;
        this.syncProfileLabels();
        this.scheduleSolve();
      });
    });

    // Crush Ribs
    const inRibs = document.getElementById('in-ribs') as HTMLSelectElement;
    const inRibH = document.getElementById('in-rib-h') as HTMLInputElement;
    inRibs.addEventListener('change', () => {
      this.frameParams.crush_rib_count = parseInt(inRibs.value, 10) || 0;
      inRibH.disabled = this.frameParams.crush_rib_count === 0;
      this.scheduleSolve();
    });
    inRibH.addEventListener('input', () => {
      const v = parseFloat(inRibH.value);
      if (!Number.isFinite(v)) return;
      this.frameParams.crush_rib_height_mm = v;
      this.scheduleSolve();
    });

    // Quality
    const inQuality = document.getElementById('in-quality') as HTMLSelectElement;
    inQuality.addEventListener('change', () => {
      this.frameParams.voxel_size_mm = parseFloat(inQuality.value) || 0.0;
      this.syncAccordionSummaries();
      this.stlCache.clear();
      void this.refreshConnectorPreview();
    });

    // Kinematics & Template Mode toggles (require re-solve)
    const inClosing = document.getElementById('in-closing-sockets') as HTMLInputElement;
    inClosing.addEventListener('change', () => {
      this.frameParams.enable_closing_sockets = inClosing.checked;
      this.scheduleSolve();
    });

    const inMergeBridges = document.getElementById('in-merge-bridges') as HTMLInputElement;
    inMergeBridges.addEventListener('change', () => {
      this.frameParams.merge_short_edges = inMergeBridges.checked;
      this.scheduleSolve();
    });

    const inTemplate = document.getElementById('in-template-mode') as HTMLInputElement;
    inTemplate.addEventListener('change', () => {
      this.frameParams.template_mode = inTemplate.checked;
      const accTpl = document.getElementById('acc-templates') as HTMLDetailsElement | null;
      if (accTpl && inTemplate.checked) accTpl.open = true;
      this.scheduleSolve();
    });

    const bindNum = (id: string, key: keyof FrameParams, setCustomPreset = false) => {
      const el = document.getElementById(id) as HTMLInputElement;
      el.addEventListener('input', () => {
        const v = parseFloat(el.value);
        if (!Number.isFinite(v)) return;
        (this.frameParams[key] as number) = v;
        if (setCustomPreset) inPreset.value = 'custom';
        this.syncAccordionSummaries();
        this.scheduleSolve();
      });
    };
    bindNum('in-od', 'pipe_od_mm', true);
    bindNum('in-id', 'pipe_id_mm', true);
    bindNum('in-clear', 'fit_clearance_mm');
    bindNum('in-wall', 'wall_thickness_mm');
    bindNum('in-engage', 'engagement_depth_mm');
    bindNum('in-fillet', 'fillet_radius_mm');
    bindNum('in-fastener', 'fastener_hole_mm');
    bindNum('in-stock', 'stock_length_mm');
    bindNum('in-kerf', 'saw_kerf_mm');
    bindNum('in-bed', 'printer_bed_mm');
    bindNum('in-grouptol', 'cut_group_tolerance_mm');

    const bindCheck = (id: string, key: keyof FrameParams) => {
      const el = document.getElementById(id) as HTMLInputElement;
      el.addEventListener('change', () => {
        (this.frameParams[key] as boolean) = el.checked;
        this.stlCache.clear();
        void this.refreshConnectorPreview();
      });
    };
    bindCheck('in-labels', 'enable_labels');
    bindCheck('in-b1ring', 'enable_branch1_ring');
    bindCheck('in-flatbase', 'enable_flat_base');

    // Viewport display toggles
    const togGhost = document.getElementById('tog-ghost')!;
    togGhost.addEventListener('click', () => {
      const active = togGhost.classList.toggle('active');
      this.assemblyView.setDisplayOptions({ ghost: active });
    });

    const togLabels = document.getElementById('tog-labels')!;
    togLabels.addEventListener('click', () => {
      const active = togLabels.classList.toggle('active');
      this.assemblyView.setDisplayOptions({ labels: active });
    });

    const togXray = document.getElementById('tog-xray')!;
    togXray.addEventListener('click', () => {
      const active = togXray.classList.toggle('active');
      this.assemblyView.setDisplayOptions({ xray: active });
    });

    const togStab = document.getElementById('tog-stability')!;
    togStab.addEventListener('click', () => {
      const active = togStab.classList.toggle('active');
      this.assemblyView.setDisplayOptions({ stability: active });
    });

    const togBuildOrder = document.getElementById('tog-build-order')!;
    togBuildOrder.addEventListener('click', () => {
      const active = togBuildOrder.classList.toggle('active');
      if (active && this.editMode) {
        this.setEditMode(false);
      }
      const scrubber = document.getElementById('assembly-scrubber')!;
      const hint = document.getElementById('viewport-hint')!;
      scrubber.classList.toggle('hidden', !active);
      hint.classList.toggle('hidden', active || this.editMode);
      this.stopAssemblyPlayback();
      if (active) {
        this.setAssemblyStep(1);
      } else {
        this.setAssemblyStep(null);
      }
    });

    const togEditFrame = document.getElementById('tog-edit-frame')!;
    togEditFrame.addEventListener('click', () => {
      this.setEditMode(!this.editMode);
    });
    document.getElementById('btn-edit-done')!.addEventListener('click', () => {
      this.setEditMode(false);
    });
    document.getElementById('btn-edit-undo')!.addEventListener('click', () => {
      this.undoLastRemoval();
    });
    document.getElementById('btn-edit-restore-all')!.addEventListener('click', () => {
      this.clearExcludedVertices(true);
    });

    document.getElementById('btn-fit-cam')!.addEventListener('click', () => {
      this.assemblyView.fitCamera();
    });

    // Assembly Step Scrubber controls
    const stepSlider = document.getElementById('in-step-slider') as HTMLInputElement;
    stepSlider.addEventListener('input', () => {
      this.stopAssemblyPlayback();
      const val = parseInt(stepSlider.value, 10);
      const maxSteps = this.frame?.assembly_steps.length ?? 0;
      this.setAssemblyStep(val >= maxSteps ? null : Math.max(1, val));
    });
    document.getElementById('btn-step-prev')!.addEventListener('click', () => {
      this.stopAssemblyPlayback();
      if (!this.frame || this.frame.assembly_steps.length === 0) return;
      const cur = this.assemblyStep ?? this.frame.assembly_steps.length;
      this.setAssemblyStep(Math.max(1, cur - 1));
    });
    document.getElementById('btn-step-next')!.addEventListener('click', () => {
      this.stopAssemblyPlayback();
      if (!this.frame || this.frame.assembly_steps.length === 0) return;
      const max = this.frame.assembly_steps.length;
      const cur = this.assemblyStep === null ? 1 : this.assemblyStep + 1;
      this.setAssemblyStep(cur >= max ? null : cur);
    });
    document.getElementById('btn-step-full')!.addEventListener('click', () => {
      this.stopAssemblyPlayback();
      this.setAssemblyStep(null);
    });
    document.getElementById('btn-step-play')!.addEventListener('click', () => {
      if (this.playTimer !== null) {
        this.stopAssemblyPlayback();
      } else {
        this.startAssemblyPlayback();
      }
    });

    // Right panel tabs
    document.querySelectorAll<HTMLButtonElement>('.tab-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.switchTab(btn.dataset.tab as 'inspector' | 'cutlist' | 'stock');
      });
    });

    // Connector selector controls
    const connSelect = document.getElementById('connector-select') as HTMLSelectElement;
    connSelect.addEventListener('change', () => {
      this.selectConnector(parseInt(connSelect.value, 10));
    });
    document.getElementById('btn-prev-conn')!.addEventListener('click', () => {
      if (!this.frame) return;
      const n = this.frame.connectors.length;
      this.selectConnector((this.selectedConnectorIdx - 1 + n) % n);
    });
    document.getElementById('btn-next-conn')!.addEventListener('click', () => {
      if (!this.frame) return;
      const n = this.frame.connectors.length;
      this.selectConnector((this.selectedConnectorIdx + 1) % n);
    });
    document.getElementById('btn-remove-selected-hub')!.addEventListener('click', () => {
      this.removeConnectorByIndex(this.selectedConnectorIdx);
    });

    let wire = false;
    const btnWire = document.getElementById('btn-toggle-wire')!;
    btnWire.addEventListener('click', () => {
      wire = !wire;
      btnWire.textContent = wire ? 'Solid' : 'Wire';
      this.connectorView.setWireframe(wire);
    });

    const btnExpand = document.getElementById('btn-expand-inspector')!;
    const wrap = document.getElementById('inspector-viewer-wrap')!;
    btnExpand.addEventListener('click', () => {
      const isExp = wrap.classList.toggle('expanded');
      btnExpand.textContent = isExp ? 'Close' : 'Expand';
    });

    // Exports
    document.getElementById('btn-download-single-stl')!.addEventListener('click', () => {
      if (this.currentInspectorStl) {
        downloadStl(this.currentInspectorStl, this.currentInspectorFilename);
      }
    });
    document.getElementById('btn-download-single-3mf')!.addEventListener('click', () => {
      if (this.currentInspectorStl) {
        const mfName = this.currentInspectorFilename.replace(/\.stl$/i, '.3mf');
        downloadSinglePart3mf(
          this.currentInspectorName,
          this.currentInspectorStl,
          this.frameParams.printer_bed_mm,
          mfName,
        );
      }
    });
    document.getElementById('btn-fit-gauge')!.addEventListener('click', () => {
      void this.previewFitGauge();
    });
    document.getElementById('btn-export-csv')!.addEventListener('click', () => {
      if (!this.frame) return;
      const csv = buildCutListCsv(this.frame);
      const base = this.currentModelName.replace(/\.[^.]+$/, '');
      triggerDownload(new Blob([csv], { type: 'text/csv' }), `${base}_cut_list.csv`);
    });
    document.getElementById('btn-print-guide')!.addEventListener('click', () => {
      if (!this.frame) return;
      openPrintableGuide(this.currentModelName, this.frame, this.frameParams);
    });
    document.getElementById('btn-export-3mf')!.addEventListener('click', () => {
      void this.exportBatch('3mf');
    });
    document.getElementById('btn-export-zip')!.addEventListener('click', () => {
      void this.exportBatch('zip');
    });
  }

  private syncProfileLabels(): void {
    const isMale = this.frameParams.joint_style === 'male_plug';
    const isSq = this.frameParams.tube_profile === 'square';
    document.querySelectorAll<HTMLButtonElement>('#seg-joint-style .seg-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.val === this.frameParams.joint_style);
    });
    document.querySelectorAll<HTMLButtonElement>('#seg-profile .seg-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.val === this.frameParams.tube_profile);
    });
    document.getElementById('row-pipe-id')!.style.display = isMale ? 'grid' : 'none';
    document.getElementById('lbl-od')!.textContent = isSq ? 'Outer Width (mm)' : 'Outer Dia (mm)';
    document.getElementById('lbl-id')!.textContent = isSq ? 'Inner Width (mm)' : 'Inner Dia (mm)';
    (document.getElementById('in-closing-sockets') as HTMLInputElement).disabled = isMale;
  }

  private syncAccordionSummaries(): void {
    const qual = this.frameParams.voxel_size_mm > 0 ? `${this.frameParams.voxel_size_mm}mm` : 'Auto';
    const metaSock = document.getElementById('meta-socket-opts');
    if (metaSock) {
      metaSock.textContent = `${this.frameParams.wall_thickness_mm.toFixed(1)}mm · ${qual}`;
    }
    const metaStock = document.getElementById('meta-stock-bed');
    if (metaStock) {
      metaStock.textContent = `${Math.round(this.frameParams.stock_length_mm)}mm · ${Math.round(this.frameParams.printer_bed_mm)}mm`;
    }
  }

  private syncInputsFromParams(): void {
    (document.getElementById('in-target-size') as HTMLInputElement).value = String(
      this.frameParams.target_size_mm,
    );
    document.getElementById('val-target-size')!.textContent = `${this.frameParams.target_size_mm} mm`;
    (document.getElementById('in-od') as HTMLInputElement).value = String(this.frameParams.pipe_od_mm);
    (document.getElementById('in-id') as HTMLInputElement).value = String(this.frameParams.pipe_id_mm);
    (document.getElementById('in-clear') as HTMLInputElement).value = String(
      this.frameParams.fit_clearance_mm,
    );
    (document.getElementById('in-wall') as HTMLInputElement).value = String(
      this.frameParams.wall_thickness_mm,
    );
    (document.getElementById('in-engage') as HTMLInputElement).value = String(
      this.frameParams.engagement_depth_mm,
    );
    (document.getElementById('in-fillet') as HTMLInputElement).value = String(
      this.frameParams.fillet_radius_mm,
    );
    (document.getElementById('in-stock') as HTMLInputElement).value = String(
      this.frameParams.stock_length_mm,
    );
    this.syncProfileLabels();
    this.syncAccordionSummaries();
  }

  private setAssemblyStep(step: number | null): void {
    this.assemblyStep = step;
    this.assemblyView.setAssemblyStep(step);
    const slider = document.getElementById('in-step-slider') as HTMLInputElement;
    const info = document.getElementById('scrubber-info')!;
    const max = this.frame?.assembly_steps.length ?? 0;

    if (step === null || !this.frame || max === 0) {
      slider.value = String(max);
      info.textContent = `Full Frame (${max} struts)`;
      return;
    }

    slider.value = String(step);
    const st = this.frame.assembly_steps[step - 1];
    const edge = st ? this.frame.edges[st.edge_index] : null;
    if (edge && st) {
      const tag = edge.uses_closing_socket
        ? ' · OPEN-C'
        : st.new_connectors.length === 0
          ? ' · LOCK'
          : ` · +${st.new_connectors.map((ci) => this.frame!.connectors[ci]?.id ?? '').join(',')}`;
      info.textContent = `Step ${step}/${max} · ${edge.from_connector_id}.${edge.from_branch}↔${edge.to_connector_id}.${edge.to_branch} (${edge.cut_length_mm.toFixed(0)}mm)${tag}`;
    }
  }

  private startAssemblyPlayback(): void {
    if (!this.frame || this.frame.assembly_steps.length === 0) return;
    const max = this.frame.assembly_steps.length;
    const btn = document.getElementById('btn-step-play')!;
    btn.textContent = '⏸ Pause';
    if (this.assemblyStep === null || this.assemblyStep >= max) {
      this.setAssemblyStep(1);
    }
    this.playTimer = window.setInterval(() => {
      if (!this.frame) {
        this.stopAssemblyPlayback();
        return;
      }
      const next = (this.assemblyStep ?? 0) + 1;
      if (next > this.frame.assembly_steps.length) {
        this.stopAssemblyPlayback();
        this.setAssemblyStep(null);
      } else {
        this.setAssemblyStep(next);
      }
    }, 480);
  }

  private stopAssemblyPlayback(): void {
    if (this.playTimer !== null) {
      clearInterval(this.playTimer);
      this.playTimer = null;
    }
    const btn = document.getElementById('btn-step-play');
    if (btn) btn.textContent = '▶ Play';
  }

  private switchTab(tab: 'inspector' | 'cutlist' | 'stock'): void {
    document.querySelectorAll<HTMLButtonElement>('.tab-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.tab === tab);
    });
    document.querySelectorAll<HTMLElement>('.tab-pane').forEach((p) => {
      p.classList.toggle('active', p.id === `pane-${tab}`);
    });
  }

  private setEditMode(enabled: boolean): void {
    this.editMode = enabled;
    const togEdit = document.getElementById('tog-edit-frame')!;
    const editBar = document.getElementById('edit-frame-bar')!;
    const hint = document.getElementById('viewport-hint')!;
    const togBuild = document.getElementById('tog-build-order')!;
    const scrubber = document.getElementById('assembly-scrubber')!;

    if (enabled && togBuild.classList.contains('active')) {
      togBuild.classList.remove('active');
      scrubber.classList.add('hidden');
      this.stopAssemblyPlayback();
      this.setAssemblyStep(null);
    }

    togEdit.classList.toggle('edit-active', enabled);
    editBar.classList.toggle('hidden', !enabled);
    hint.classList.toggle('hidden', enabled || togBuild.classList.contains('active'));
    this.assemblyView.setEditMode(enabled);
    this.syncEditModeUi();
  }

  private syncEditModeUi(): void {
    const count = this.frameParams.excluded_vertices.length;
    const pill = document.getElementById('edit-removed-pill');
    if (pill) {
      pill.textContent = `${count} removed`;
    }
    const btnUndo = document.getElementById('btn-edit-undo') as HTMLButtonElement | null;
    const btnRestore = document.getElementById('btn-edit-restore-all') as HTMLButtonElement | null;
    if (btnUndo) btnUndo.disabled = this.undoRemovedStack.length === 0;
    if (btnRestore) btnRestore.disabled = count === 0;

    const btnRem = document.getElementById('btn-remove-selected-hub') as HTMLButtonElement | null;
    if (btnRem && this.frame) {
      btnRem.disabled = this.frame.connectors.length <= 2;
    }

    const hint = document.getElementById('viewport-hint');
    if (hint) {
      hint.innerHTML =
        count > 0
          ? `<strong>${count} hub${count > 1 ? 's' : ''} removed</strong> (opening created) · Click <strong>Edit Hubs</strong> to undo or restore`
          : `Click any hub to inspect · Drag to orbit · Use <strong>Edit Hubs</strong> to remove connectors &amp; make openings`;
    }
  }

  private removeConnectorByIndex(connIdx: number): void {
    if (!this.frame || !this.graph) return;
    const conn = this.frame.connectors[connIdx];
    if (!conn || conn.source_vertex_indices.length === 0) return;

    const candidate = new Set(this.frameParams.excluded_vertices);
    for (const vi of conn.source_vertex_indices) {
      candidate.add(vi);
    }
    // Guardrail: ensure at least 1 edge survives before removing
    const remainingEdges = this.graph.edges.filter(([u, v]) => !candidate.has(u) && !candidate.has(v));
    if (remainingEdges.length === 0) {
      this.renderErrorBanner('Cannot remove this hub — at least one strut must remain in the frame.');
      return;
    }

    this.undoRemovedStack.push([...this.frameParams.excluded_vertices]);
    this.frameParams.excluded_vertices = Array.from(candidate);
    this.syncEditModeUi();
    void this.runSolveOnly(false);
  }

  private restoreVertex(rawVertexIdx: number): void {
    if (!this.frameParams.excluded_vertices.includes(rawVertexIdx)) return;
    this.undoRemovedStack.push([...this.frameParams.excluded_vertices]);
    this.frameParams.excluded_vertices = this.frameParams.excluded_vertices.filter(
      (v) => v !== rawVertexIdx,
    );
    this.syncEditModeUi();
    void this.runSolveOnly(false);
  }

  private undoLastRemoval(): void {
    const prev = this.undoRemovedStack.pop();
    if (!prev) return;
    this.frameParams.excluded_vertices = prev;
    this.syncEditModeUi();
    void this.runSolveOnly(false);
  }

  private clearExcludedVertices(reSolve: boolean): void {
    if (this.frameParams.excluded_vertices.length === 0 && this.undoRemovedStack.length === 0) {
      return;
    }
    this.frameParams.excluded_vertices = [];
    this.undoRemovedStack = [];
    this.syncEditModeUi();
    if (reSolve) {
      void this.runSolveOnly(false);
    }
  }

  private async loadSample(sampleId: string): Promise<void> {
    this.stopAssemblyPlayback();
    this.clearExcludedVertices(false);
    const meta = SAMPLE_MODELS.find((s) => s.id === sampleId);
    if (meta) {
      this.frameParams.target_size_mm = meta.targetSizeMm;
      this.prepParams.coplanar_angle_deg = meta.coplanarDeg;
      this.prepParams.target_triangles = 0;
      this.prepParams.min_edge_ratio = 0;
      (document.getElementById('in-coplanar') as HTMLInputElement).value = String(meta.coplanarDeg);
      document.getElementById('val-coplanar')!.textContent = `${meta.coplanarDeg.toFixed(1)}°`;
      (document.getElementById('in-decimate') as HTMLInputElement).value = '100';
      document.getElementById('val-decimate')!.textContent = 'Full';
      (document.getElementById('in-short-edge') as HTMLInputElement).value = '0';
      document.getElementById('val-short-edge')!.textContent = 'Off';
      this.syncInputsFromParams();
    }

    try {
      const bytes = await this.pool.getSampleStl(sampleId);
      this.rawFileBytes = bytes;
      this.currentModelName = `${sampleId}.stl`;
      await this.runPrepAndSolve(true);
    } catch (err) {
      this.renderErrorBanner(String(err));
      console.error('loadSample failed:', err);
    }
  }

  private schedulePrep(): void {
    if (this.prepTimer !== null) clearTimeout(this.prepTimer);
    this.prepTimer = window.setTimeout(() => void this.runPrepAndSolve(false), 110);
  }

  private scheduleSolve(): void {
    if (this.solveTimer !== null) clearTimeout(this.solveTimer);
    this.solveTimer = window.setTimeout(() => void this.runSolveOnly(false), 90);
  }

  private async runPrepAndSolve(refitCamera: boolean): Promise<void> {
    if (!this.rawFileBytes) return;
    try {
      this.clearExcludedVertices(false);
      this.graph = await this.pool.analyzeMesh(
        this.rawFileBytes,
        this.currentModelName,
        this.prepParams,
      );
      document.getElementById('model-filename-pill')!.textContent = this.currentModelName;
      const st = this.graph.stats;
      document.getElementById('mesh-raw-meta')!.textContent =
        `${st.active_vertices}V · ${st.active_edges}E`;

      if (st.active_vertices > 250 && this.prepParams.target_triangles === 0) {
        const accMesh = document.getElementById('acc-mesh-prep') as HTMLDetailsElement | null;
        if (accMesh) accMesh.open = true;
        this.prepParams.target_triangles = 180;
        const pct = Math.max(5, Math.min(95, Math.round((180 / Math.max(1, st.raw_triangles)) * 100)));
        (document.getElementById('in-decimate') as HTMLInputElement).value = String(pct);
        document.getElementById('val-decimate')!.textContent = `~180 tris (auto)`;
        this.graph = await this.pool.analyzeMesh(
          this.rawFileBytes,
          this.currentModelName,
          this.prepParams,
        );
        const st2 = this.graph.stats;
        document.getElementById('mesh-raw-meta')!.textContent =
          `${st2.active_vertices}V · ${st2.active_edges}E`;
      }

      await this.runSolveOnly(refitCamera);
    } catch (err) {
      this.renderErrorBanner(String(err));
    }
  }

  private async runSolveOnly(refitCamera: boolean): Promise<void> {
    if (!this.graph) return;
    try {
      this.stopAssemblyPlayback();
      this.stlCache.clear();
      this.showingFitGauge = false;
      this.frame = await this.pool.solveFrame(this.graph, this.frameParams);
      this.selectedConnectorIdx = Math.min(
        this.selectedConnectorIdx,
        Math.max(0, this.frame.connectors.length - 1),
      );

      // Reset scrubber range; keep step active if Build Order mode is currently toggled ON
      const slider = document.getElementById('in-step-slider') as HTMLInputElement;
      const maxSteps = Math.max(1, this.frame.assembly_steps.length);
      slider.min = '1';
      slider.max = String(maxSteps);
      const buildOrderOn = document.getElementById('tog-build-order')?.classList.contains('active');
      if (buildOrderOn) {
        const nextStep = this.assemblyStep === null ? 1 : Math.min(this.assemblyStep, maxSteps);
        this.setAssemblyStep(nextStep);
      } else {
        this.setAssemblyStep(null);
      }

      this.assemblyView.updateFrame(this.graph, this.frame, this.frameParams, refitCamera);
      this.renderMetricsAndDiagnostics();
      this.renderConnectorSelect();
      this.renderTemplateSummary();
      this.renderCutListAndStock();
      this.selectConnector(this.selectedConnectorIdx);
      this.syncEditModeUi();
    } catch (err) {
      this.renderErrorBanner(String(err));
    }
  }

  private renderErrorBanner(msg: string): void {
    const diagList = document.getElementById('diag-list')!;
    diagList.innerHTML = `<div class="diag-item error"><strong>Error:</strong> ${msg}</div>`;
  }

  private renderMetricsAndDiagnostics(): void {
    if (!this.frame) return;
    const s = this.frame.summary;
    document.getElementById('m-hubs')!.textContent = this.frameParams.template_mode
      ? `${s.unique_template_count}T/${s.connector_count}`
      : String(s.connector_count);
    document.getElementById('m-struts')!.textContent = String(s.edge_count);
    document.getElementById('m-length')!.textContent = `${(s.total_cut_length_mm / 1000).toFixed(2)} m`;
    document.getElementById('m-stock')!.textContent = `${s.stock_pipes_needed} pcs`;
    document.getElementById('phys-dim-meta')!.textContent =
      `${s.physical_size_mm[0].toFixed(0)}×${s.physical_size_mm[1].toFixed(0)}×${s.physical_size_mm[2].toFixed(0)} mm`;

    document.getElementById('sym-savings-pill')!.textContent =
      `${s.unique_template_count} unique / ${s.connector_count}`;

    const closingPill = document.getElementById('closing-count-pill')!;
    closingPill.textContent =
      this.frameParams.joint_style === 'male_plug'
        ? 'Socket only'
        : this.frameParams.enable_closing_sockets
          ? `${s.closing_socket_edge_count} slotted`
          : 'Off';

    const stab = this.frame.stability;
    const stabPill = document.getElementById('stability-pill')!;
    if (stab.is_stable) {
      stabPill.className = 'pill pill-ok';
      stabPill.textContent = `Stable +${stab.stability_margin_mm.toFixed(0)} mm`;
    } else {
      stabPill.className = 'pill pill-warn';
      stabPill.textContent = `Tip Risk ${stab.stability_margin_mm.toFixed(0)} mm`;
    }

    const pill = document.getElementById('m-status')!;
    if (s.error_count > 0) {
      pill.className = 'pill pill-err';
      pill.textContent = `${s.error_count} Error${s.error_count > 1 ? 's' : ''}`;
    } else if (s.warning_count > 0) {
      pill.className = 'pill pill-warn';
      pill.textContent = `${s.warning_count} Warn`;
    } else {
      pill.className = 'pill pill-ok';
      pill.textContent = 'Printable';
    }

    const diagList = document.getElementById('diag-list')!;
    if (this.frame.diagnostics.length === 0) {
      diagList.innerHTML = `<div class="diag-item" style="background:var(--ok-soft);border-color:#bfe3cd;color:var(--ok);">
        All ${s.connector_count} hubs (${s.unique_template_count} unique SO(3) templates) and ${s.edge_count} struts pass clearance, angle (min ${s.min_branch_angle_deg}°), bed, and CoM stability (${stab.ground_contact_count} base points) checks.
      </div>`;
    } else {
      diagList.innerHTML = this.frame.diagnostics
        .map(
          (d, idx) =>
            `<div class="diag-item ${d.severity}" data-diag-idx="${idx}">
              <strong>${d.code.replace(/_/g, ' ')}:</strong> ${d.message}
            </div>`,
        )
        .join('');
      diagList.querySelectorAll<HTMLElement>('[data-diag-idx]').forEach((el) => {
        el.addEventListener('click', () => {
          const d = this.frame!.diagnostics[parseInt(el.dataset.diagIdx!, 10)];
          if (d.edge_indices.length > 0) {
            this.selectEdge(d.edge_indices[0]);
          } else if (d.connector_indices.length > 0) {
            this.selectConnector(d.connector_indices[0]);
          }
        });
      });
    }
  }

  private renderConnectorSelect(): void {
    if (!this.frame) return;
    const sel = document.getElementById('connector-select') as HTMLSelectElement;
    sel.innerHTML = this.frame.connectors
      .map((c) => {
        const flag = c.status === 'error' ? ' [!]' : c.status === 'warn' ? ' [~]' : '';
        const brTag = c.bridge_nodes.length > 1 ? ' ⚡' : '';
        const lbl = this.frameParams.template_mode
          ? `${c.id} [${c.template_id}] (${c.branches.length}w)${brTag}${flag}`
          : `${c.id} (${c.branches.length}-way)${brTag}${flag}`;
        return `<option value="${c.index}">${lbl}</option>`;
      })
      .join('');
    sel.value = String(this.selectedConnectorIdx);
  }

  private renderTemplateSummary(): void {
    if (!this.frame) return;
    const groups = this.frame.template_groups;
    document.getElementById('templates-meta')!.textContent =
      `${groups.length} unique of ${this.frame.connectors.length}`;
    const tbody = document.getElementById('templates-tbody')!;
    tbody.innerHTML = groups
      .map((g) => {
        const chirBadge = g.chirality !== 'achiral' ? ` <span class="pill pill-warn">${g.chirality}</span>` : '';
        const members =
          g.member_ids.slice(0, 5).join(', ') +
          (g.member_ids.length > 5 ? ` +${g.member_ids.length - 5}` : '');
        return `<tr class="clickable" data-conn-idx="${g.canonical_connector_idx}">
          <td class="mono"><strong>${g.template_id}</strong>${chirBadge}</td>
          <td class="mono">${g.degree}w</td>
          <td class="mono"><strong>&times;${g.count}</strong></td>
          <td class="mono" style="font-size:10.5px;color:var(--ink-secondary);">${members}</td>
        </tr>`;
      })
      .join('');

    tbody.querySelectorAll<HTMLElement>('[data-conn-idx]').forEach((row) => {
      row.addEventListener('click', () => {
        this.selectConnector(parseInt(row.dataset.connIdx!, 10));
      });
    });
  }

  private selectConnector(idx: number): void {
    if (!this.frame || idx < 0 || idx >= this.frame.connectors.length) return;
    this.selectedConnectorIdx = idx;
    this.showingFitGauge = false;

    const sel = document.getElementById('connector-select') as HTMLSelectElement;
    sel.value = String(idx);
    this.assemblyView.setSelection(idx, null);

    const conn = this.frame.connectors[idx];
    document.getElementById('cs-sym')!.textContent =
      conn.bridge_nodes.length > 1
        ? `Bridge ${conn.bridge_nodes.length}N`
        : `${conn.template_id} ×${conn.template_count}`;
    document.getElementById('cs-ang')!.textContent = `${conn.min_angle_deg.toFixed(1)}°`;
    document.getElementById('cs-box')!.textContent = `~${conn.approx_span_mm.toFixed(0)} mm`;

    const tbody = document.getElementById('branch-tbody')!;
    tbody.innerHTML = conn.branches
      .map((b) => {
        const edge = this.frame!.edges[b.edge_index];
        const slotTag = b.is_closing_socket
          ? ` <span class="pill pill-teal" style="font-size:9.5px;padding:1px 4px;">C-SLOT</span>`
          : '';
        return `<tr class="clickable" data-edge-idx="${b.edge_index}">
          <td><span class="tag-engraved">${b.label_text}</span>${slotTag}</td>
          <td class="mono">${b.target_connector_id}.${b.target_branch_index}</td>
          <td class="mono">${b.stop_offset_mm.toFixed(1)} mm</td>
          <td class="mono"><strong>${edge.cut_length_mm.toFixed(1)} mm</strong></td>
        </tr>`;
      })
      .join('');

    tbody.querySelectorAll<HTMLElement>('[data-edge-idx]').forEach((row) => {
      row.addEventListener('click', () => {
        this.selectEdge(parseInt(row.dataset.edgeIdx!, 10));
      });
    });

    void this.refreshConnectorPreview();
  }

  private selectEdge(edgeIdx: number): void {
    if (!this.frame || edgeIdx < 0 || edgeIdx >= this.frame.edges.length) return;
    const edge = this.frame.edges[edgeIdx];
    this.assemblyView.setSelection(edge.from_connector_idx, edgeIdx);

    document.querySelectorAll<HTMLElement>('#edges-tbody tr').forEach((tr) => {
      tr.classList.toggle('selected', parseInt(tr.dataset.edgeIdx ?? '-1', 10) === edgeIdx);
    });
  }

  private cacheKeyFor(conn: ConnectorSpec): string {
    return this.frameParams.template_mode ? conn.template_id : conn.id;
  }

  private async refreshConnectorPreview(): Promise<void> {
    if (!this.frame) return;
    if (this.showingFitGauge) {
      await this.previewFitGauge();
      return;
    }

    const conn = this.frame.connectors[this.selectedConnectorIdx];
    const meshTarget = this.frameParams.template_mode
      ? this.frame.connectors.find((c) => c.template_id === conn.template_id && c.is_template_canonical) ?? conn
      : conn;
    const key = this.cacheKeyFor(meshTarget);
    const token = ++this.inspectorGenToken;
    const loading = document.getElementById('inspector-loading')!;
    const badge = document.getElementById('inspector-stl-badge')!;

    let stl = this.stlCache.get(key);
    const qtySuffix = this.frameParams.template_mode ? `_x${meshTarget.template_count}` : '';
    const displayName = `${meshTarget.print_id} (${meshTarget.branches.length}-way)`;
    const fileName = `${meshTarget.print_id}_${meshTarget.branches.length}way${qtySuffix}.stl`;

    if (!stl) {
      loading.classList.add('visible');
      badge.textContent = `${meshTarget.print_id} · Meshing SDF…`;
      const t0 = performance.now();
      try {
        stl = await this.pool.generateConnectorStl(meshTarget, this.frameParams);
        if (token !== this.inspectorGenToken) return;
        this.stlCache.set(key, stl);
        const dt = Math.round(performance.now() - t0);
        const info = this.connectorView.loadBinaryStl(stl);
        this.currentInspectorStl = stl;
        this.currentInspectorName = displayName;
        this.currentInspectorFilename = fileName;
        badge.textContent = `${meshTarget.print_id} · ${info.sizeMm[0].toFixed(0)}×${info.sizeMm[1].toFixed(0)}×${info.sizeMm[2].toFixed(0)} mm · ${(info.triangleCount / 1000).toFixed(1)}k tris (${dt} ms)`;
      } catch (err) {
        badge.textContent = `${meshTarget.print_id} · Error`;
        this.renderErrorBanner(String(err));
        console.error(err);
      } finally {
        if (token === this.inspectorGenToken) {
          loading.classList.remove('visible');
        }
      }
    } else {
      const info = this.connectorView.loadBinaryStl(stl);
      this.currentInspectorStl = stl;
      this.currentInspectorName = displayName;
      this.currentInspectorFilename = fileName;
      badge.textContent = `${meshTarget.print_id} · ${info.sizeMm[0].toFixed(0)}×${info.sizeMm[1].toFixed(0)}×${info.sizeMm[2].toFixed(0)} mm · ${(info.triangleCount / 1000).toFixed(1)}k tris`;
    }
  }

  private async previewFitGauge(): Promise<void> {
    this.showingFitGauge = true;
    this.switchTab('inspector');
    const token = ++this.inspectorGenToken;
    const loading = document.getElementById('inspector-loading')!;
    const badge = document.getElementById('inspector-stl-badge')!;
    loading.classList.add('visible');
    badge.textContent = 'Fit-Test Strip · Meshing…';

    try {
      const stl = await this.pool.generateFitGaugeStl(this.frameParams);
      if (token !== this.inspectorGenToken) return;
      const info = this.connectorView.loadBinaryStl(stl);
      this.currentInspectorStl = stl;
      const modeTag = `${this.frameParams.tube_profile}_${this.frameParams.joint_style}`;
      this.currentInspectorName = `Fit-Test Strip (${modeTag})`;
      this.currentInspectorFilename = `fit_test_gauge_${modeTag}_${this.frameParams.pipe_od_mm}mm.stl`;
      const ribTag =
        this.frameParams.crush_rib_count > 0 ? ` · ${this.frameParams.crush_rib_count} ribs` : '';
      const styleTag = this.frameParams.joint_style === 'male_plug' ? 'Male' : 'Female';
      const profTag = this.frameParams.tube_profile === 'square' ? 'Sq' : 'Rnd';
      badge.textContent = `Fit Gauge (${profTag} ${styleTag}${ribTag}) · ${info.sizeMm[0].toFixed(0)}×${info.sizeMm[1].toFixed(0)}×${info.sizeMm[2].toFixed(0)} mm`;
    } catch (err) {
      badge.textContent = 'Fit-Test Strip · Error';
      this.renderErrorBanner(String(err));
      console.error('previewFitGauge failed:', err);
    } finally {
      if (token === this.inspectorGenToken) {
        loading.classList.remove('visible');
      }
    }
  }

  private renderCutListAndStock(): void {
    if (!this.frame) return;

    document.getElementById('groups-meta')!.textContent = `${this.frame.cut_groups.length} lengths`;
    document.getElementById('groups-tbody')!.innerHTML = this.frame.cut_groups
      .map(
        (g) => `<tr>
          <td><strong>${g.group_id}</strong></td>
          <td class="mono"><strong>${g.nominal_length_mm.toFixed(1)} mm</strong></td>
          <td class="mono">${g.count}</td>
          <td class="mono" style="font-size:10.5px;color:var(--ink-secondary);">${g.edge_ids.slice(0, 6).join(', ')}${g.edge_ids.length > 6 ? ` +${g.edge_ids.length - 6}` : ''}</td>
        </tr>`,
      )
      .join('');

    // Sort Individual Struts by bottom-to-top Assembly Step order!
    const sortedEdges = [...this.frame.edges].sort((a, b) => a.assembly_step - b.assembly_step);
    const edgesTbody = document.getElementById('edges-tbody')!;
    edgesTbody.innerHTML = sortedEdges
      .map((e) => {
        const pillCls =
          e.status === 'error'
            ? 'pill-err'
            : e.status === 'warn'
              ? 'pill-warn'
              : e.uses_closing_socket
                ? 'pill-teal'
                : 'pill-ok';
        const pillTxt =
          e.status !== 'ok' ? e.status.toUpperCase() : e.uses_closing_socket ? 'C-SLOT' : e.cut_group;
        const fromStr = this.frameParams.template_mode
          ? `${e.from_connector_id}(${e.from_print_id}).${e.from_branch}`
          : `${e.from_connector_id}.${e.from_branch}`;
        const toStr = this.frameParams.template_mode
          ? `${e.to_connector_id}(${e.to_print_id}).${e.to_branch}`
          : `${e.to_connector_id}.${e.to_branch}`;
        return `<tr class="clickable" data-edge-idx="${e.index}">
          <td class="mono"><strong>#${e.assembly_step}</strong> <span style="color:var(--ink-muted)">${e.id}</span></td>
          <td class="mono"><strong>${e.cut_length_mm.toFixed(1)}</strong></td>
          <td class="mono">${fromStr} &harr; ${toStr}</td>
          <td><span class="pill ${pillCls}">${pillTxt}</span></td>
        </tr>`;
      })
      .join('');

    edgesTbody.querySelectorAll<HTMLElement>('[data-edge-idx]').forEach((row) => {
      row.addEventListener('click', () => {
        this.selectEdge(parseInt(row.dataset.edgeIdx!, 10));
      });
    });

    document.getElementById('stock-meta')!.textContent =
      `${this.frame.stock_plan.length} pipes · ${(this.frame.summary.total_waste_mm / 1000).toFixed(2)} m scrap`;
    const stockList = document.getElementById('stock-list')!;
    stockList.innerHTML = this.frame.stock_plan
      .map((p) => {
        const segs = p.cuts_mm
          .map((len, i) => {
            const pct = Math.max(3, (len / this.frameParams.stock_length_mm) * 100);
            const eid = p.edge_ids[i];
            const eIdx = this.frame!.edges.find((x) => x.id === eid)?.index ?? -1;
            return `<div class="stock-seg" data-edge-idx="${eIdx}" style="width:${pct.toFixed(2)}%" title="${eid}: ${len.toFixed(1)} mm">${eid}</div>`;
          })
          .join('');
        return `<div class="stock-card">
          <div class="stock-card-hdr">
            <strong>Stock Pipe #${p.pipe_index}</strong>
            <span class="mono" style="color:var(--ink-secondary);">${p.used_mm.toFixed(0)} / ${this.frameParams.stock_length_mm} mm (scrap ${p.waste_mm.toFixed(0)} mm)</span>
          </div>
          <div class="stock-bar-track">${segs}</div>
        </div>`;
      })
      .join('');

    stockList.querySelectorAll<HTMLElement>('[data-edge-idx]').forEach((seg) => {
      seg.addEventListener('click', () => {
        const idx = parseInt(seg.dataset.edgeIdx ?? '-1', 10);
        if (idx >= 0) this.selectEdge(idx);
      });
    });
  }

  private async exportBatch(mode: 'zip' | '3mf'): Promise<void> {
    if (!this.frame) return;
    const modal = document.getElementById('export-modal')!;
    const title = document.getElementById('export-modal-title')!;
    const sub = document.getElementById('export-modal-sub')!;
    const fill = document.getElementById('export-progress-fill')!;
    const txt = document.getElementById('export-progress-txt')!;

    title.textContent =
      mode === '3mf'
        ? `Auto-Nesting 3MF Plates (${this.frameParams.printer_bed_mm} mm bed)…`
        : 'Building Fabrication Package (.zip)…';
    sub.textContent = this.frameParams.template_mode
      ? `Meshing ${this.frame.template_groups.length} unique SO(3) templates (instancing ${this.frame.connectors.length} hubs)`
      : `Meshing ${this.frame.connectors.length} unique labeled hubs via Rust SDF engine`;
    modal.classList.add('visible');

    try {
      const targets: ConnectorSpec[] = this.frameParams.template_mode
        ? this.frame.template_groups.map((g) => this.frame!.connectors[g.canonical_connector_idx])
        : this.frame.connectors;

      const needGauge = mode === 'zip';
      const total = targets.length + (needGauge ? 1 : 0);
      let completed = 0;

      const updateBar = (stageNote?: string) => {
        const pct = Math.round((completed / Math.max(1, total)) * 100);
        fill.style.width = `${pct}%`;
        txt.textContent = stageNote ?? `${completed} / ${total} parts meshed (${pct}%)`;
      };

      const missing = targets.filter((c) => !this.stlCache.has(this.cacheKeyFor(c)));
      completed = targets.length - missing.length;
      updateBar();

      await Promise.all(
        missing.map(async (c) => {
          const stl = await this.pool.generateConnectorStl(c, this.frameParams);
          this.stlCache.set(this.cacheKeyFor(c), stl);
          completed++;
          updateBar();
        }),
      );

      let gauge: Uint8Array | undefined;
      if (needGauge) {
        gauge = await this.pool.generateFitGaugeStl(this.frameParams);
        completed++;
        updateBar('Auto-nesting 3MF build plates & compressing ZIP…');
      } else {
        updateBar('Auto-nesting 3MF build plates…');
      }

      await new Promise((r) => setTimeout(r, 20));

      if (mode === '3mf') {
        downloadNested3mfExport(this.currentModelName, this.frame, this.frameParams, this.stlCache);
      } else {
        downloadProjectZip(this.currentModelName, this.frame, this.frameParams, this.stlCache, gauge);
      }
    } catch (err) {
      this.renderErrorBanner(String(err));
      console.error('Export failed:', err);
    } finally {
      setTimeout(() => modal.classList.remove('visible'), 350);
    }
  }
}

try {
  new StrutHubApp();
} catch (err) {
  const app = document.getElementById('app');
  if (app) {
    app.innerHTML = `<div style="padding:32px;font-family:monospace;color:#c22e2e;">
      <h2>StrutHub Initialization Error</h2>
      <pre style="white-space:pre-wrap;background:#fbe8e8;padding:16px;border-radius:6px;">${String(err)}</pre>
    </div>`;
  }
  console.error(err);
}
