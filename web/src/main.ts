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
import { AssemblyViewport, type ScaleRefKind } from './viewport/AssemblyViewport';
import { ConnectorViewport } from './viewport/ConnectorViewport';
import { ConnectorThumbnailer } from './viewport/ConnectorThumbnailer';
import {
  buildCutListCsv,
  downloadNested3mfExport,
  downloadProjectZip,
  downloadSinglePart3mf,
  downloadStl,
  openPrintableGuide,
  triggerDownload,
  type PrintableConnectorCard,
} from './export/exporters';
import {
  buildShopCutPatterns,
  formatLength,
  formatStockLength,
  getEdgeIndicesForGroup,
  getGroupPalette,
  renderCutLineSvg,
  type UnitMode,
} from './export/cutDrawings';
import { estimateBuildPrintMetrics } from './export/printMetrics';
import { clearSession, loadSession, saveSession } from './persistence';

type WorkspaceMode = 'design' | 'edit' | 'export';
type SheetTab = 'stock' | 'connectors' | 'cutlist' | 'downloads';
type ConnectorGalleryMode = 'grouped' | 'all';

interface EditSnapshot {
  vertices: number[];
  edges: [number, number][];
}

class StrutHubApp {
  private pool!: WasmWorkerPool;
  private assemblyView!: AssemblyViewport;
  private connectorView!: ConnectorViewport;
  private thumbnailer = new ConnectorThumbnailer();

  private expertMode = false;
  private editMode = false;
  private whisperDismissed = false;
  private cutUnit: UnitMode = 'mm';
  private showTapeMarks = true;
  private currentScaleRef: ScaleRefKind = 'human';
  private completedEdgeIds = new Set<string>();
  private activeCutGroupFilter: string | null = null;
  private activeSheetTab: SheetTab = 'stock';
  private connectorGalleryMode: ConnectorGalleryMode = 'grouped';
  private activeConnectorHighlightKey: string | null = null;
  private galleryRenderToken = 0;
  private galleryRendering = false;
  private openStlModalFn: (() => void) | null = null;

  private rawFileBytes: Uint8Array | null = null;
  private currentModelKind: 'sample' | 'upload' = 'sample';
  private currentSampleId = 'geodesic_dome';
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
  private saveTimer: number | null = null;
  private restoringSession = false;
  private assemblyStep: number | null = null;
  private playTimer: number | null = null;
  private undoEditStack: EditSnapshot[] = [];

  constructor() {
    this.renderShell();
    this.mountViewports();
    this.bindEvents();
    void this.boot();
  }

  private async boot(): Promise<void> {
    try {
      this.pool = new WasmWorkerPool();
      const restored = await this.tryRestoreSession();
      if (!restored) {
        await this.loadSample('geodesic_dome', false);
      }
      this.registerServiceWorker();
    } catch (err) {
      this.renderErrorBanner(`Failed to start geometry engine: ${String(err)}`);
      console.error(err);
    }
  }

  private registerServiceWorker(): void {
    if (!('serviceWorker' in navigator)) return;
    if (window.location.protocol !== 'https:') {
      navigator.serviceWorker
        .getRegistrations()
        .then((regs) => regs.forEach((r) => void r.unregister()))
        .catch(() => {});
      return;
    }
    const base = import.meta.env.BASE_URL || './';
    navigator.serviceWorker.register(`${base}sw.js`).catch(() => {});
  }

  private renderShell(): void {
    const app = document.getElementById('app')!;
    const sampleOptions = SAMPLE_MODELS.map(
      (s) => `<option value="${s.id}">${s.label}</option>`,
    ).join('');
    const presetOptions =
      TUBE_PRESETS.map((p) => `<option value="${p.id}">${p.name}</option>`).join('') +
      `<option value="custom">Custom Dimensions…</option>`;

    const uploadSvg = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>`;
    const chevDownSvg = `<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="4 6 8 10 12 6"/></svg>`;
    const expandSvg = `<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="10 2 14 2 14 6"/><polyline points="6 14 2 14 2 10"/><line x1="14" y1="2" x2="9.5" y2="6.5"/><line x1="2" y1="14" x2="6.5" y2="9.5"/></svg>`;
    const helpDot = (tip: string) =>
      `<button type="button" class="help-dot" data-help="${tip.replace(/"/g, '&quot;')}" aria-label="More info">?</button>`;

    app.innerHTML = `
      <header class="topbar">
        <div class="brand">
          <div class="brand-mark" aria-hidden="true">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
              <circle cx="12" cy="12" r="3"/>
              <line x1="12" y1="9" x2="12" y2="3"/>
              <line x1="14.6" y1="13.5" x2="20" y2="16.5"/>
              <line x1="9.4" y1="13.5" x2="4" y2="16.5"/>
            </svg>
          </div>
          <h1 class="brand-title">StrutHub</h1>
          <span class="brand-file" id="brand-file">geodesic_dome.stl</span>
        </div>

        <nav class="mode-tabs" role="tablist" aria-label="Workspace">
          <button type="button" class="mode-tab active" data-mode="design" id="nav-design" role="tab" aria-selected="true">Design</button>
          <button type="button" class="mode-tab" data-mode="edit" id="nav-edit" role="tab" aria-selected="false">
            Edit Model
            <span class="tab-dot" id="edit-tab-dot" title="Hubs removed"></span>
          </button>
          <button type="button" class="mode-tab" data-mode="export" id="nav-export" role="tab" aria-selected="false">Cut &amp; Export</button>
        </nav>

        <div class="topbar-right">
          <label class="expert-toggle" title="Show advanced print, geometry, and cutting-stock parameters">
            <input type="checkbox" id="tog-expert" />
            <span class="switch-track"></span>
            <span>Expert</span>
          </label>

          <div class="export-menu-wrap">
            <button type="button" class="btn btn-dark" id="btn-export-menu" aria-haspopup="true" aria-expanded="false">
              <span>Export</span>
              ${chevDownSvg}
            </button>
            <div class="export-popover" id="export-popover" role="menu">
              <button type="button" class="export-menu-item" id="menu-export-zip" role="menuitem">
                <strong>Download Project (.ZIP)</strong>
                <span>All connector STLs, print plates &amp; cut list</span>
              </button>
              <button type="button" class="export-menu-item" id="menu-print-guide" role="menuitem">
                <strong>Print Cut Sheet</strong>
                <span>Pipe cutting lines, connectors &amp; assembly order</span>
              </button>
              <div class="export-menu-sep"></div>
              <button type="button" class="export-menu-item" id="menu-open-export-tab" role="menuitem">
                <strong>All Export Options →</strong>
                <span>3MF plates, CSV spreadsheet &amp; fit test strip</span>
              </button>
            </div>
          </div>
        </div>
      </header>

      <input type="file" id="file-input" accept=".stl,.obj" hidden />

      <main class="workspace">
        <section class="viewport-stage" id="viewport-stage">
          <div class="viewport-canvas" id="assembly-canvas"></div>

          <div class="canvas-whisper" id="canvas-whisper">
            Drag to orbit · Drop an .STL or .OBJ anywhere to start
          </div>

          <!-- DESIGN FLOATING PANEL (MODEL & SIZE) -->
          <aside class="floating-panel" id="panel-design" aria-label="Model Controls">
            <div class="panel-block">
              <div class="block-head">
                <h2 class="block-title">Model</h2>
                <span class="block-meta" id="phys-dim-meta">—</span>
              </div>
              <button type="button" class="btn btn-primary upload-primary-btn" id="btn-upload">
                ${uploadSvg}
                <span>Upload .STL / .OBJ</span>
              </button>
              <select id="sample-select" class="input-select" aria-label="Sample 3D Models">
                ${sampleOptions}
              </select>
              <div class="model-reset-row hidden" id="model-reset-row">
                <span id="autosave-status">Saved locally</span>
                <button type="button" class="guide-link" id="btn-reset-project">Reset Project</button>
              </div>
            </div>

            <div class="panel-block">
              <div class="field" style="margin-bottom:0;">
                <div class="field-row">
                  <label for="in-target-size" class="label-with-help">
                    <span id="lbl-target-size">Finished Size (mm)</span>
                    ${helpDot('Sets the largest outer dimension of your built frame. All pipe cut lengths scale automatically.')}
                  </label>
                </div>
                <div class="size-input-row">
                  <input id="in-target-size" type="range" min="250" max="4500" step="25" value="2200" />
                  <input id="in-target-size-num" class="input-num" type="number" step="25" min="150" max="10000" value="2200" aria-label="Finished size" />
                </div>
              </div>

              <div id="basic-error-banner" class="hidden" style="margin-top:10px;"></div>
            </div>

            <!-- EXPERT ONLY: Diagnostics & Stability -->
            <div class="panel-block expert-only">
              <div class="block-head">
                <h2 class="block-title">Structure Checks</h2>
                <span class="block-meta" id="stability-meta">—</span>
              </div>
              <div id="diag-list"></div>
            </div>
          </aside>

          <!-- EDIT MODEL FLOATING PANEL -->
          <aside class="floating-panel hidden" id="panel-edit" aria-label="Edit Model Controls">
            <div class="panel-block">
              <div class="block-head">
                <h2 class="block-title">Scale Model</h2>
                <span class="block-meta" id="edit-dim-meta">—</span>
              </div>
              <div class="field">
                <div class="field-row">
                  <label for="in-edit-size" id="lbl-edit-size">Finished Size (mm)</label>
                </div>
                <div class="size-input-row">
                  <input id="in-edit-size" type="range" min="250" max="4500" step="25" value="2200" />
                  <input id="in-edit-size-num" class="input-num" type="number" step="25" min="150" max="10000" value="2200" aria-label="Finished size" />
                </div>
              </div>
            </div>

            <div class="panel-block">
              <div class="block-head">
                <h2 class="block-title">Remove Hubs &amp; Pipes</h2>
                <span class="block-meta" id="edit-mesh-meta">—</span>
              </div>
              <div class="hint-note">
                Click any <strong>hub</strong> or <strong>single pipe</strong> on the 3D frame to carve doorways or openings. Click red ghosts to restore.
              </div>
              <div class="edit-status-row">
                <span>Removed</span>
                <strong class="mono" id="edit-removed-count">0</strong>
              </div>
              <div class="edit-btn-row">
                <button type="button" class="btn btn-sm" id="btn-edit-undo" disabled>Undo</button>
                <button type="button" class="btn btn-sm" id="btn-edit-restore-all" disabled>Restore All</button>
              </div>
            </div>

            <div class="panel-block">
              <div class="block-head">
                <h2 class="block-title">Simplify Model</h2>
              </div>
              <div class="field">
                <div class="field-row">
                  <label for="in-decimate">Mesh Detail</label>
                  <span class="field-val" id="val-decimate">Full</span>
                </div>
                <input id="in-decimate" type="range" min="5" max="100" step="5" value="100" />
                <div class="hint-note" style="margin-top:4px;">
                  Reduces dense 3D files into fewer, easier-to-build struts and hubs.
                </div>
              </div>

              <div class="field expert-only" style="margin-top:12px;">
                <div class="field-row">
                  <label for="in-coplanar" class="label-with-help">
                    Merge Flat Faces
                    ${helpDot('Removes diagonal split lines across flat rectangular faces (e.g. turning two triangles on a box face into one square).')}
                  </label>
                  <span class="field-val" id="val-coplanar">1.0°</span>
                </div>
                <input id="in-coplanar" type="range" min="0" max="20" step="0.5" value="1.0" />
              </div>

              <div class="field expert-only">
                <div class="field-row">
                  <label for="in-short-edge">Drop Tiny Edges</label>
                  <span class="field-val" id="val-short-edge">Off</span>
                </div>
                <input id="in-short-edge" type="range" min="0" max="15" step="0.5" value="0" />
              </div>
            </div>
          </aside>

          <!-- BOTTOM-CENTER MINIMAL VIEW DOCK WITH SCALE REFERENCE SWITCHER -->
          <div class="viewport-bottom-dock" id="viewport-bottom-dock">
            <div class="assembly-scrubber hidden" id="assembly-scrubber">
              <button type="button" class="btn btn-sm" id="btn-step-play">▶ Play</button>
              <button type="button" class="btn btn-sm btn-icon" id="btn-step-prev" aria-label="Previous step">◀</button>
              <input id="in-step-slider" class="scrubber-slider" type="range" min="1" max="60" value="1" />
              <button type="button" class="btn btn-sm btn-icon" id="btn-step-next" aria-label="Next step">▶</button>
              <button type="button" class="btn btn-sm" id="btn-step-full">Full</button>
              <span class="scrubber-info" id="scrubber-info">Step 1</span>
            </div>

            <div class="view-pill-bar">
              <button type="button" class="view-chip active" id="tog-ghost" title="Show translucent original shape">Ghost</button>
              <button type="button" class="view-chip active" id="tog-labels" title="Show hub IDs on the 3D frame">Labels</button>

              <div class="scale-menu-wrap">
                <button type="button" class="view-chip active" id="btn-scale-menu" aria-haspopup="true" aria-expanded="false" title="Show a real-world object beside the model for scale">
                  <span id="scale-menu-label">Scale: Human</span>
                  ${chevDownSvg}
                </button>
                <div class="scale-popover" id="scale-popover" role="menu">
                  <button type="button" class="scale-option" data-scale-ref="none" role="menuitem">
                    <span>Off</span><small>Hidden</small>
                  </button>
                  <button type="button" class="scale-option active" data-scale-ref="human" role="menuitem">
                    <span>Human Figure</span><small>1.75 m</small>
                  </button>
                  <button type="button" class="scale-option" data-scale-ref="chair" role="menuitem">
                    <span>Dining Chair</span><small>0.84 m</small>
                  </button>
                  <button type="button" class="scale-option" data-scale-ref="desk" role="menuitem">
                    <span>Work Table</span><small>0.75 m</small>
                  </button>
                  <button type="button" class="scale-option" data-scale-ref="can" role="menuitem">
                    <span>Soda Can</span><small>122 mm</small>
                  </button>
                </div>
              </div>

              <button type="button" class="view-chip" id="tog-build-order" title="Step through rigid bottom-up assembly">Build Order</button>
              <button type="button" class="view-chip expert-only-inline" id="tog-xray" title="Make pipes translucent">X-Ray</button>
              <button type="button" class="view-chip expert-only-inline" id="tog-stability" title="Show center of mass &amp; support footprint">Stability</button>
              <button type="button" class="view-chip" id="btn-fit-cam" title="Reset 3D camera">Reset</button>
            </div>
          </div>
        </section>

        <!-- RIGHT QUARTER-SCREEN DOCKED CONNECTOR PANEL (DESIGN MODE) -->
        <aside class="connector-dock" id="connector-dock" aria-label="Selected Connector Preview and Settings">
          <div class="hub-viewer-wrap" id="hub-viewer-slot">
            <div class="hub-canvas" id="connector-canvas"></div>
            <div class="hub-viewer-actions">
              <button type="button" class="hub-viewer-chip expert-only-inline" id="btn-toggle-wire">Wire</button>
              <button type="button" class="hub-viewer-chip" id="btn-open-stl-modal" title="Inspect connector in a larger modal view">
                ${expandSvg}
                <span>Full View</span>
              </button>
            </div>
            <div class="hub-loading" id="inspector-loading">
              <div class="spinner"></div>
              <span>Generating…</span>
            </div>
          </div>

          <div class="hub-controls-bar">
            <button type="button" class="btn btn-sm btn-icon" id="btn-prev-conn" aria-label="Previous hub">◀</button>
            <select id="connector-select" class="input-select" aria-label="Select Hub"></select>
            <button type="button" class="btn btn-sm btn-icon" id="btn-next-conn" aria-label="Next hub">▶</button>
            <button type="button" class="btn btn-sm btn-primary" id="btn-download-single-stl">STL</button>
            <button type="button" class="btn btn-sm expert-only-inline" id="btn-download-single-3mf">3MF</button>
          </div>

          <div class="hub-meta-bar">
            <span id="hub-size-txt">—</span>
            <span id="hub-sub-txt">Click any hub</span>
          </div>

          <!-- PIPE & CONNECTOR PARAMETERS RIGHT UNDERNEATH THE 3D PREVIEW -->
          <div class="panel-block">
            <div class="block-head">
              <h2 class="block-title">Pipe &amp; Connector</h2>
            </div>

            <div class="field">
              <div class="field-row">
                <label for="in-preset">Pipe / Dowel</label>
              </div>
              <select id="in-preset" class="input-select">${presetOptions}</select>
            </div>

            <div class="field">
              <div class="field-row">
                <label>Tube Shape</label>
              </div>
              <div class="seg-control" id="seg-profile" role="group" aria-label="Tube Shape">
                <button type="button" class="seg-btn active" data-val="round">Round</button>
                <button type="button" class="seg-btn" data-val="square">Square</button>
              </div>
            </div>

            <div class="field">
              <div class="field-row">
                <label class="label-with-help">
                  Connector Style
                  ${helpDot('Female Socket wraps around the outside of any pipe or wooden dowel. Male Plug inserts inside hollow tubing for a flush look.')}
                </label>
              </div>
              <div class="seg-control" id="seg-joint-style" role="group" aria-label="Connector Style">
                <button type="button" class="seg-btn active" data-val="female_socket">Female Socket</button>
                <button type="button" class="seg-btn" data-val="male_plug">Male Plug</button>
              </div>
            </div>

            <div class="field field-grid" style="margin-bottom:0;">
              <div>
                <div class="field-row">
                  <label for="in-od" id="lbl-od">Outer Dia (mm)</label>
                </div>
                <input id="in-od" class="input-num" type="number" step="0.1" min="4" max="80" value="21.34" />
              </div>

              <div id="row-pipe-id" style="display:none;">
                <div class="field-row">
                  <label for="in-id" id="lbl-id" class="label-with-help">
                    Inner Dia (mm)
                    ${helpDot('Inside opening of your hollow tube. Male plug pegs are sized to Inner Diameter minus Fit Clearance.')}
                  </label>
                </div>
                <input id="in-id" class="input-num" type="number" step="0.1" min="3" max="75" value="15.80" />
              </div>

              <div>
                <div class="field-row">
                  <label for="in-clear">Clearance</label>
                  <button type="button" class="guide-link" id="btn-clearance-guide">Guide</button>
                </div>
                <input id="in-clear" class="input-num" type="number" step="0.05" min="-0.2" max="2.0" value="0.30" />
              </div>
            </div>
          </div>

          <!-- EXPERT ONLY: Detailed Connector & Print Settings -->
          <div class="panel-block expert-only">
            <div class="block-head">
              <h2 class="block-title">Print &amp; Geometry</h2>
            </div>

            <div class="field field-grid">
              <div>
                <div class="field-row">
                  <label for="in-ribs" class="label-with-help">
                    Grip Ribs
                    ${helpDot('Thin internal ridges that flex when pushing pipes in, removing wobble even if pipe diameters vary slightly.')}
                  </label>
                </div>
                <select id="in-ribs" class="input-select">
                  <option value="0">Off</option>
                  <option value="4" selected>4 Ribs</option>
                  <option value="6">6 Ribs</option>
                  <option value="8">8 Ribs</option>
                </select>
              </div>
              <div>
                <div class="field-row"><label for="in-rib-h">Rib H (mm)</label></div>
                <input id="in-rib-h" class="input-num" type="number" step="0.05" min="0.15" max="0.85" value="0.35" />
              </div>
            </div>

            <div class="field field-grid">
              <div>
                <div class="field-row"><label for="in-wall">Wall (mm)</label></div>
                <input id="in-wall" class="input-num" type="number" step="0.2" min="1.6" max="12" value="3.2" />
              </div>
              <div>
                <div class="field-row"><label for="in-engage">Depth (mm)</label></div>
                <input id="in-engage" class="input-num" type="number" step="1" min="8" max="80" value="26" />
              </div>
            </div>

            <div class="field field-grid">
              <div>
                <div class="field-row"><label for="in-fillet">Fillet (mm)</label></div>
                <input id="in-fillet" class="input-num" type="number" step="0.5" min="0" max="16" value="6.5" />
              </div>
              <div>
                <div class="field-row"><label for="in-fastener">Bolt Hole (mm)</label></div>
                <input id="in-fastener" class="input-num" type="number" step="0.5" min="0" max="10" value="0" />
              </div>
            </div>

            <div class="field">
              <div class="field-row"><label for="in-quality">STL Resolution</label></div>
              <select id="in-quality" class="input-select">
                <option value="0" selected>Auto (Adaptive)</option>
                <option value="0.7">Draft (Fast)</option>
                <option value="0.5">Standard (0.5 mm)</option>
                <option value="0.38">Fine (0.38 mm)</option>
              </select>
            </div>

            <div class="field" style="margin-top:10px;">
              <label class="check-row"><input id="in-labels" type="checkbox" checked /> Engrave hub &amp; branch IDs</label>
              <label class="check-row"><input id="in-b1ring" type="checkbox" checked /> Branch-1 tactile collar ring</label>
              <label class="check-row"><input id="in-flatbase" type="checkbox" checked /> Flat bottom for support-free printing</label>
              <label class="check-row"><input id="in-closing-sockets" type="checkbox" /> Slotted closing sockets (drop-in pipes)</label>
              <label class="check-row"><input id="in-merge-bridges" type="checkbox" /> Merge ultra-short edges into bridge hubs</label>
              <label class="check-row"><input id="in-template-mode" type="checkbox" /> Group identical hubs into reusable templates</label>
            </div>
          </div>

          <!-- EXPERT ONLY: Branch Engraving Table -->
          <div class="hub-expert-details expert-only" id="hub-expert-details">
            <div class="block-head" style="margin-bottom:6px;">
              <h2 class="block-title">Branch Engravings</h2>
            </div>
            <table class="data-table" style="margin-bottom:0;font-size:11px;">
              <thead>
                <tr>
                  <th style="padding:4px 5px;">ID</th>
                  <th style="padding:4px 5px;">To</th>
                  <th style="padding:4px 5px;">Stop</th>
                  <th style="padding:4px 5px;">Cut</th>
                </tr>
              </thead>
              <tbody id="branch-tbody"></tbody>
            </table>
          </div>
        </aside>

        <!-- CUT & EXPORT SHEET -->
        <section class="export-sheet" id="export-sheet" aria-label="Cutting Guide and Exports">
          <div class="sheet-header">
            <div class="sheet-top-row">
              <h2 class="sheet-title">Cut &amp; Export</h2>
              <div class="sheet-header-actions">
                <div class="unit-seg" id="seg-cut-units" role="group" aria-label="Measurement Units">
                  <button type="button" class="unit-btn active" data-unit="mm">mm</button>
                  <button type="button" class="unit-btn" data-unit="in">in (1/16")</button>
                </div>
                <button type="button" class="btn btn-sm btn-primary" id="btn-top-blueprint">Print Cut Sheet</button>
              </div>
            </div>

            <div class="buy-summary-bar">
              <div class="buy-summary-main" id="buy-summary-main">—</div>
            </div>

            <div class="sheet-tabs" role="tablist">
              <button type="button" class="sheet-tab active" data-sheet="stock" role="tab">Cutting Guide</button>
              <button type="button" class="sheet-tab" data-sheet="connectors" id="tab-connectors" role="tab">Connectors</button>
              <button type="button" class="sheet-tab" data-sheet="cutlist" role="tab">All Pieces</button>
              <button type="button" class="sheet-tab" data-sheet="downloads" role="tab">Export Files</button>
            </div>
          </div>

          <!-- CUTTING GUIDE PANE (DEFAULT ACTIVE) -->
          <div class="sheet-pane active" id="sheet-stock">
            <div class="stock-controls-row">
              <div class="stock-left-controls">
                <div style="width:128px;">
                  <div class="field-row"><label for="in-stock" id="lbl-stock">Pipe Length (mm)</label></div>
                  <input id="in-stock" class="input-num" type="number" step="50" min="300" max="6000" value="3048" />
                </div>
                <div class="stock-quick-pills">
                  <button type="button" class="btn btn-sm" data-stock-preset="3048">10 ft</button>
                  <button type="button" class="btn btn-sm" data-stock-preset="2438">8 ft</button>
                  <button type="button" class="btn btn-sm" data-stock-preset="2000">2 m</button>
                  <button type="button" class="btn btn-sm" data-stock-preset="1219">4 ft</button>
                </div>
              </div>

              <label class="tape-toggle" title="Show cumulative tape-measure marks measured from the left end of the pipe">
                <input type="checkbox" id="tog-tape-marks" checked />
                <span>Tape marks</span>
              </label>
            </div>

            <div class="field-grid expert-only-grid" style="grid-template-columns:1fr 1fr 1fr;margin-bottom:14px;">
              <div>
                <div class="field-row"><label for="in-kerf">Saw Kerf (mm)</label></div>
                <input id="in-kerf" class="input-num" type="number" step="0.5" min="0" max="8" value="3.0" />
              </div>
              <div>
                <div class="field-row"><label for="in-bed">Printer Bed (mm)</label></div>
                <input id="in-bed" class="input-num" type="number" step="10" min="120" max="500" value="220" />
              </div>
              <div>
                <div class="field-row"><label for="in-grouptol">Group Tol (mm)</label></div>
                <input id="in-grouptol" class="input-num" type="number" step="0.1" min="0.1" max="5" value="0.5" />
              </div>
            </div>

            <div class="cut-guide-head">
              <span>Pipes</span>
              <div class="cut-guide-head-right">
                <span>Cuts per pipe</span>
                <span class="cut-guide-head-hint" id="cut-guide-legend">Lengths above · Tape marks below</span>
              </div>
            </div>

            <div class="pattern-list" id="stock-list"></div>

            <div class="cut-color-key" id="cut-color-key"></div>

            <div class="cut-guide-footnote">
              <span>Dashed tail = leftover offcut</span>
              <span>Click any length to highlight in 3D</span>
            </div>
          </div>

          <!-- CONNECTORS VISUAL GALLERY PANE -->
          <div class="sheet-pane" id="sheet-connectors">
            <div class="conn-gallery-bar">
              <div class="conn-view-seg" id="seg-conn-view" role="group" aria-label="Connector Grouping">
                <button type="button" class="conn-view-btn active" data-conn-view="grouped" id="btn-conn-grouped">By Shape</button>
                <button type="button" class="conn-view-btn" data-conn-view="all" id="btn-conn-all">All</button>
              </div>
              <button type="button" class="btn btn-sm" id="btn-render-all-stls" title="Calculate exact 3D-printable STL meshes now so you can preview every connector and export faster">
                Render Print STLs
              </button>
            </div>

            <div class="conn-render-bar" id="conn-render-bar">
              <div class="conn-render-fill" id="conn-render-fill"></div>
            </div>

            <div class="conn-gallery-grid" id="connector-gallery-grid"></div>

            <div class="cut-guide-footnote">
              <span id="conn-gallery-foot">—</span>
              <span>Click a card to locate in 3D</span>
            </div>
          </div>

          <!-- ALL PIECES PANE -->
          <div class="sheet-pane" id="sheet-cutlist">
            <div class="sheet-section-title">
              <span>Lengths to Cut</span>
              <span class="mono" id="groups-meta">—</span>
            </div>
            <div class="stop-block-grid" id="stop-block-grid"></div>

            <div class="sheet-section-title" style="margin-top:6px;">
              <span>Where Each Piece Goes (Assembly Order)</span>
              <span style="text-transform:none;font-weight:400;">Click a row to highlight in 3D</span>
            </div>
            <div class="filter-pills" id="cut-filter-pills"></div>
            <table class="data-table">
              <thead>
                <tr>
                  <th style="width:28px;"></th>
                  <th>Step</th>
                  <th>Length</th>
                  <th>Connects</th>
                </tr>
              </thead>
              <tbody id="edges-tbody"></tbody>
            </table>
          </div>

          <!-- EXPORT FILES PANE -->
          <div class="sheet-pane" id="sheet-downloads">
            <div class="download-list">
              <div class="download-row">
                <div class="download-info">
                  <strong>Printable Cut Sheet (PDF / Print)</strong>
                  <span>Clean cutting lines, shopping list, and assembly checklist ready to print.</span>
                </div>
                <button type="button" class="btn btn-primary" id="btn-sheet-guide">Print Cut Sheet</button>
              </div>

              <div class="download-row">
                <div class="download-info">
                  <strong>All Project Files (.ZIP)</strong>
                  <span>Every 3D-printable connector STL, print plates, cut list CSV, and fit test strip.</span>
                </div>
                <button type="button" class="btn" id="btn-sheet-zip">Download ZIP</button>
              </div>

              <div class="download-row">
                <div class="download-info">
                  <strong>3D-Printer Plates (.3MF)</strong>
                  <span>All connectors arranged onto printer beds with zero overlaps.</span>
                </div>
                <button type="button" class="btn" id="btn-sheet-3mf">Download 3MF</button>
              </div>

              <div class="download-row">
                <div class="download-info">
                  <strong>Cut List Spreadsheet (.CSV)</strong>
                  <span>Exact pipe cut lengths and connector pairs for spreadsheets.</span>
                </div>
                <button type="button" class="btn" id="btn-sheet-csv">Download CSV</button>
              </div>

              <div class="download-row">
                <div class="download-info">
                  <strong>5-Size Fit Test Strip</strong>
                  <span>Quick 10-minute test print to verify snug pipe fit on your printer.</span>
                </div>
                <button type="button" class="btn" id="btn-sheet-fit">Preview Strip</button>
              </div>
            </div>
          </div>
        </section>
      </main>

      <!-- Material Fit Clearance Guide Modal -->
      <div class="modal-backdrop" id="clearance-modal" role="dialog" aria-modal="true" aria-labelledby="clearance-title">
        <div class="guide-card">
          <div class="modal-hdr">
            <div>
              <h2 id="clearance-title">Pipe &amp; Dowel Fit Clearance Guide</h2>
              <p>Extra gap (mm) added between your tube and the printed connector to account for printer tolerances.</p>
            </div>
            <button type="button" class="btn btn-sm btn-icon" id="btn-clearance-close" aria-label="Close">✕</button>
          </div>

          <table class="data-table" style="margin-bottom:12px;">
            <thead>
              <tr>
                <th>Material</th>
                <th>Recommended</th>
                <th>Notes</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td><strong>Carbon / Aluminum</strong></td>
                <td class="mono">0.20 – 0.25 mm</td>
                <td>Precise diameter; snug press-fit.</td>
              </tr>
              <tr>
                <td><strong>PVC / Steel Conduit</strong></td>
                <td class="mono">0.25 – 0.35 mm</td>
                <td><strong>0.30 mm</strong> default works well on most printers.</td>
              </tr>
              <tr>
                <td><strong>Wooden Dowels</strong></td>
                <td class="mono">0.35 – 0.50 mm</td>
                <td>Wood varies slightly; give it a touch more room.</td>
              </tr>
              <tr>
                <td><strong>Glued / Epoxied</strong></td>
                <td class="mono">+0.10 mm extra</td>
                <td>Leaves thin space for adhesive.</td>
              </tr>
            </tbody>
          </table>

          <div class="guide-preset-row">
            <button type="button" class="btn btn-sm" data-apply-clearance="0.25">0.25 mm (Metal)</button>
            <button type="button" class="btn btn-sm" data-apply-clearance="0.30">0.30 mm (PVC)</button>
            <button type="button" class="btn btn-sm" data-apply-clearance="0.40">0.40 mm (Wood)</button>
            <button type="button" class="btn btn-sm" data-apply-clearance="0.50">0.50 mm (Easy)</button>
          </div>

          <div class="modal-footer">
            <span>Not sure? Print the 10-minute 5-size test strip first.</span>
            <button type="button" class="btn btn-sm btn-primary" id="btn-guide-fit-strip">Preview Fit Strip</button>
          </div>
        </div>
      </div>

      <!-- Unmistakable Full-View Connector STL Modal Overlay -->
      <div class="stl-modal-backdrop" id="stl-modal" role="dialog" aria-modal="true" aria-labelledby="stl-modal-title">
        <div class="stl-modal-card">
          <div class="stl-modal-header">
            <div class="stl-modal-title-group">
              <h3 id="stl-modal-title">Connector C1 (3-way)</h3>
              <span id="stl-modal-dims">—</span>
            </div>
            <div class="stl-modal-actions">
              <button type="button" class="btn btn-sm" id="btn-modal-wire">Wireframe</button>
              <button type="button" class="btn btn-sm btn-primary" id="btn-modal-stl">Download STL</button>
              <button type="button" class="btn btn-sm btn-dark" id="btn-close-stl-modal">✕ Close</button>
            </div>
          </div>
          <div class="stl-modal-body" id="stl-modal-canvas-slot">
            <div class="stl-modal-hint">Drag to orbit · Scroll to zoom · Click outside or press Esc to close</div>
          </div>
        </div>
      </div>

      <!-- Floating Tooltip Popover -->
      <div class="help-popover" id="help-popover" role="tooltip"></div>

      <!-- Global Drag & Drop Overlay -->
      <div class="drop-overlay" id="drop-overlay">
        <div class="drop-card">
          <h2>Drop 3D Model (.STL or .OBJ)</h2>
          <div style="color:var(--ink-secondary);">Processed locally in your browser</div>
        </div>
      </div>

      <!-- Export Progress Modal -->
      <div class="modal-backdrop" id="export-modal">
        <div class="modal-box">
          <h3 style="margin:0;font-size:15px;" id="export-modal-title">Generating Connectors…</h3>
          <div class="hint-note" id="export-modal-sub" style="margin-top:4px;">Building printable solids locally</div>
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
        if (this.editMode) {
          this.removeEdgeByIndex(idx);
        } else {
          this.selectEdge(idx);
        }
      },
      onRestoreVertex: (rawVertexIdx) => {
        if (this.editMode) {
          this.restoreVertex(rawVertexIdx);
        }
      },
      onRestoreEdge: (edgePair) => {
        if (this.editMode) {
          this.restoreEdge(edgePair);
        }
      },
    });

    const connectorContainer = document.getElementById('connector-canvas')!;
    this.connectorView = new ConnectorViewport(connectorContainer);
  }

  private dismissWhisper(): void {
    if (this.whisperDismissed) return;
    this.whisperDismissed = true;
    document.getElementById('canvas-whisper')?.classList.add('hidden');
  }

  private setWorkspaceMode(mode: WorkspaceMode): void {
    this.dismissWhisper();

    document.querySelectorAll<HTMLButtonElement>('.mode-tab').forEach((btn) => {
      const isAct = btn.dataset.mode === mode;
      btn.classList.toggle('active', isAct);
      btn.setAttribute('aria-selected', String(isAct));
    });

    const panelDesign = document.getElementById('panel-design')!;
    const panelEdit = document.getElementById('panel-edit')!;
    const connectorDock = document.getElementById('connector-dock')!;
    const exportSheet = document.getElementById('export-sheet')!;

    panelDesign.classList.toggle('hidden', mode !== 'design');
    panelEdit.classList.toggle('hidden', mode !== 'edit');
    connectorDock.classList.toggle('hidden', mode !== 'design');
    exportSheet.classList.toggle('visible', mode === 'export');

    // Automatically activate Edit Hubs interaction when in Edit Model tab
    const shouldEdit = mode === 'edit';
    if (this.editMode !== shouldEdit) {
      this.setEditMode(shouldEdit);
    }

    if (mode !== 'export') {
      if (this.activeCutGroupFilter !== null) {
        this.activeCutGroupFilter = null;
        this.assemblyView.setHighlightedEdges(null);
      }
      if (this.activeConnectorHighlightKey !== null) {
        this.activeConnectorHighlightKey = null;
        this.assemblyView.setHighlightedConnectors(null);
      }
    } else if (this.activeSheetTab === 'connectors') {
      this.renderConnectorGallery();
    }

    // Re-fit camera smoothly when switching workspace layouts
    requestAnimationFrame(() => {
      this.assemblyView.fitCamera();
    });
  }

  private setSheetTab(tab: SheetTab): void {
    this.activeSheetTab = tab;
    document.querySelectorAll<HTMLButtonElement>('.sheet-tab').forEach((b) => {
      b.classList.toggle('active', b.dataset.sheet === tab);
    });
    document.querySelectorAll<HTMLElement>('.sheet-pane').forEach((p) => {
      p.classList.toggle('active', p.id === `sheet-${tab}`);
    });
    if (tab !== 'connectors' && this.activeConnectorHighlightKey !== null) {
      this.activeConnectorHighlightKey = null;
      this.assemblyView.setHighlightedConnectors(null);
    }
    if (tab === 'connectors') {
      this.renderConnectorGallery();
    }
  }

  private setExpertMode(enabled: boolean): void {
    this.expertMode = enabled;
    document.getElementById('app')!.classList.toggle('expert-mode', enabled);
    // Re-render hub meta line so triangle/template detail appears or hides cleanly
    this.updateHubMetaDisplay();
    this.scheduleAutoSave();
  }

  private bindEvents(): void {
    const fileInput = document.getElementById('file-input') as HTMLInputElement;
    const clearanceModal = document.getElementById('clearance-modal')!;
    const closeClearance = () => clearanceModal.classList.remove('visible');

    // Dismiss first-visit whisper on any canvas interaction
    document.getElementById('assembly-canvas')!.addEventListener(
      'pointerdown',
      () => this.dismissWhisper(),
      { passive: true },
    );

    // Topbar 3-tab navigation
    document.querySelectorAll<HTMLButtonElement>('.mode-tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.setWorkspaceMode(btn.dataset.mode as WorkspaceMode);
      });
    });

    // Expert Mode switch
    const togExpert = document.getElementById('tog-expert') as HTMLInputElement;
    togExpert.addEventListener('change', () => {
      this.setExpertMode(togExpert.checked);
    });

    // Topbar Export popover menu
    const btnExportMenu = document.getElementById('btn-export-menu')!;
    const exportPopover = document.getElementById('export-popover')!;
    const closeExportMenu = () => {
      exportPopover.classList.remove('open');
      btnExportMenu.setAttribute('aria-expanded', 'false');
    };
    btnExportMenu.addEventListener('click', (e) => {
      e.stopPropagation();
      const open = exportPopover.classList.toggle('open');
      btnExportMenu.setAttribute('aria-expanded', String(open));
    });
    window.addEventListener('click', (e) => {
      if (!exportPopover.contains(e.target as Node) && e.target !== btnExportMenu) {
        closeExportMenu();
      }
    });

    const triggerCsv = () => {
      if (!this.frame) return;
      const csv = buildCutListCsv(this.frame);
      const base = this.currentModelName.replace(/\.[^.]+$/, '');
      triggerDownload(new Blob([csv], { type: 'text/csv' }), `${base}_cut_list.csv`);
    };
    const triggerGuide = () => {
      if (!this.frame) return;
      const { cards, metrics } = this.buildPrintableConnectorData();
      openPrintableGuide(
        this.currentModelName,
        this.frame,
        this.frameParams,
        this.cutUnit,
        cards,
        { plateCount: metrics.plateCount, filamentGrams: metrics.filamentGrams },
      );
    };

    document.getElementById('menu-export-zip')!.addEventListener('click', () => {
      closeExportMenu();
      void this.exportBatch('zip');
    });
    document.getElementById('menu-print-guide')!.addEventListener('click', () => {
      closeExportMenu();
      triggerGuide();
    });
    document.getElementById('menu-open-export-tab')!.addEventListener('click', () => {
      closeExportMenu();
      this.setWorkspaceMode('export');
      this.setSheetTab('downloads');
    });

    // Cut & Export sheet sub-tabs, unit switcher (mm / in), and download buttons
    document.querySelectorAll<HTMLButtonElement>('.sheet-tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.setSheetTab(btn.dataset.sheet as SheetTab);
      });
    });
    document.querySelectorAll<HTMLButtonElement>('#seg-cut-units .unit-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.cutUnit = btn.dataset.unit as UnitMode;
        document.querySelectorAll<HTMLButtonElement>('#seg-cut-units .unit-btn').forEach((b) => {
          b.classList.toggle('active', b === btn);
        });
        this.syncUnitInputs();
        this.renderSummaryAndDiagnostics();
        this.renderCutListAndStock();
        if (this.activeSheetTab === 'connectors') {
          this.renderConnectorGallery();
        }
        this.scheduleAutoSave();
      });
    });
    document.querySelectorAll<HTMLButtonElement>('#seg-conn-view .conn-view-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.connectorGalleryMode = btn.dataset.connView as ConnectorGalleryMode;
        document.querySelectorAll<HTMLButtonElement>('#seg-conn-view .conn-view-btn').forEach((b) => {
          b.classList.toggle('active', b === btn);
        });
        this.activeConnectorHighlightKey = null;
        this.assemblyView.setHighlightedConnectors(null);
        this.renderConnectorGallery();
      });
    });
    document.getElementById('btn-render-all-stls')!.addEventListener('click', () => {
      void this.renderAllConnectorStls();
    });
    const togTape = document.getElementById('tog-tape-marks') as HTMLInputElement;
    togTape.addEventListener('change', () => {
      this.showTapeMarks = togTape.checked;
      this.renderCutListAndStock();
      this.scheduleAutoSave();
    });
    document.getElementById('btn-top-blueprint')!.addEventListener('click', triggerGuide);
    document.getElementById('btn-sheet-zip')!.addEventListener('click', () => void this.exportBatch('zip'));
    document.getElementById('btn-sheet-3mf')!.addEventListener('click', () => void this.exportBatch('3mf'));
    document.getElementById('btn-sheet-csv')!.addEventListener('click', triggerCsv);
    document.getElementById('btn-sheet-guide')!.addEventListener('click', triggerGuide);
    document.getElementById('btn-sheet-fit')!.addEventListener('click', () => void this.previewFitGauge());

    // Stock length quick-preset chips
    document.querySelectorAll<HTMLButtonElement>('[data-stock-preset]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const len = parseFloat(btn.dataset.stockPreset!);
        if (!Number.isFinite(len)) return;
        this.frameParams.stock_length_mm = len;
        this.syncUnitInputs();
        this.scheduleSolve();
      });
    });

    document.getElementById('btn-reset-project')!.addEventListener('click', () => {
      void this.resetProject();
    });

    // Single Upload button + global drag & drop
    const loadUploadedFile = async (f: File) => {
      this.dismissWhisper();
      const buf = await f.arrayBuffer();
      this.rawFileBytes = new Uint8Array(buf);
      this.currentModelKind = 'upload';
      this.currentModelName = f.name;
      this.prepParams.target_triangles = 0;
      (document.getElementById('in-decimate') as HTMLInputElement).value = '100';
      document.getElementById('val-decimate')!.textContent = 'Full';
      this.clearExcludedVertices(false);
      await this.runPrepAndSolve(true);
      this.scheduleAutoSave();
    };

    document.getElementById('btn-upload')!.addEventListener('click', () => {
      this.dismissWhisper();
      fileInput.click();
    });
    fileInput.addEventListener('change', async () => {
      const f = fileInput.files?.[0];
      if (!f) return;
      await loadUploadedFile(f);
      fileInput.value = '';
    });

    const sampleSel = document.getElementById('sample-select') as HTMLSelectElement;
    sampleSel.addEventListener('change', () => {
      this.dismissWhisper();
      void this.loadSample(sampleSel.value);
    });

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

    // Clearance Guide modal
    document.getElementById('btn-clearance-guide')!.addEventListener('click', (e) => {
      e.preventDefault();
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

    // Scale Reference Object Switcher in Bottom View Dock
    const btnScaleMenu = document.getElementById('btn-scale-menu')!;
    const scalePopover = document.getElementById('scale-popover')!;
    const scaleLabel = document.getElementById('scale-menu-label')!;
    const scaleDisplayNames: Record<ScaleRefKind, string> = {
      none: 'Scale',
      human: 'Scale: Human',
      chair: 'Scale: Chair',
      desk: 'Scale: Desk',
      can: 'Scale: Can',
    };
    const closeScaleMenu = () => {
      scalePopover.classList.remove('open');
      btnScaleMenu.setAttribute('aria-expanded', 'false');
    };
    btnScaleMenu.addEventListener('click', (e) => {
      e.stopPropagation();
      const open = scalePopover.classList.toggle('open');
      btnScaleMenu.setAttribute('aria-expanded', String(open));
    });
    window.addEventListener('click', (e) => {
      if (!scalePopover.contains(e.target as Node) && !btnScaleMenu.contains(e.target as Node)) {
        closeScaleMenu();
      }
    });
    document.querySelectorAll<HTMLButtonElement>('[data-scale-ref]').forEach((opt) => {
      opt.addEventListener('click', () => {
        const kind = opt.dataset.scaleRef as ScaleRefKind;
        this.currentScaleRef = kind;
        this.assemblyView.setScaleRef(kind);
        scaleLabel.textContent = scaleDisplayNames[kind];
        btnScaleMenu.classList.toggle('active', kind !== 'none');
        document.querySelectorAll<HTMLButtonElement>('[data-scale-ref]').forEach((b) => {
          b.classList.toggle('active', b === opt);
        });
        closeScaleMenu();
        this.scheduleAutoSave();
      });
    });

    // Full-View STL Modal Overlay helpers (reparents #connector-canvas cleanly with zero flicker)
    const stlModal = document.getElementById('stl-modal')!;
    const modalSlot = document.getElementById('stl-modal-canvas-slot')!;
    const dockSlot = document.getElementById('hub-viewer-slot')!;
    const connCanvas = document.getElementById('connector-canvas')!;
    const closeStlModal = () => {
      if (!stlModal.classList.contains('visible')) return;
      stlModal.classList.remove('visible');
      dockSlot.insertBefore(connCanvas, dockSlot.firstChild);
    };
    const openStlModal = () => {
      this.syncStlModalHeader();
      modalSlot.insertBefore(connCanvas, modalSlot.firstChild);
      stlModal.classList.add('visible');
    };
    this.openStlModalFn = openStlModal;
    document.getElementById('btn-open-stl-modal')!.addEventListener('click', openStlModal);
    document.getElementById('btn-close-stl-modal')!.addEventListener('click', closeStlModal);
    stlModal.addEventListener('click', (e) => {
      if (e.target === stlModal) closeStlModal();
    });

    // Escape closes modals & menus cleanly
    window.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      closeExportMenu();
      closeScaleMenu();
      if (stlModal.classList.contains('visible')) {
        closeStlModal();
      } else if (clearanceModal.classList.contains('visible')) {
        closeClearance();
      }
    });

    // Floating tooltip popover for `?` help dots
    const popover = document.getElementById('help-popover')!;
    const showHelp = (anchor: HTMLElement) => {
      const text = anchor.dataset.help;
      if (!text) return;
      popover.textContent = text;
      popover.classList.add('visible');
      const rect = anchor.getBoundingClientRect();
      const pw = popover.offsetWidth || 250;
      const ph = popover.offsetHeight || 64;
      let left = rect.right + 10;
      if (left + pw > window.innerWidth - 12) {
        left = Math.max(12, rect.left - pw - 10);
      }
      const top = Math.max(12, Math.min(window.innerHeight - ph - 12, rect.top - 6));
      popover.style.left = `${left}px`;
      popover.style.top = `${top}px`;
    };
    const hideHelp = () => popover.classList.remove('visible');
    document.querySelectorAll<HTMLElement>('.help-dot').forEach((dot) => {
      dot.addEventListener('mouseenter', () => showHelp(dot));
      dot.addEventListener('mouseleave', hideHelp);
      dot.addEventListener('focus', () => showHelp(dot));
      dot.addEventListener('blur', hideHelp);
    });

    // Edit Model controls (Remove Hubs + Simplify)
    document.getElementById('btn-edit-undo')!.addEventListener('click', () => this.undoLastRemoval());
    document.getElementById('btn-edit-restore-all')!.addEventListener('click', () => {
      this.clearExcludedVertices(true);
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

    const inCoplanar = document.getElementById('in-coplanar') as HTMLInputElement;
    inCoplanar.addEventListener('input', () => {
      this.prepParams.coplanar_angle_deg = parseFloat(inCoplanar.value);
      document.getElementById('val-coplanar')!.textContent = `${this.prepParams.coplanar_angle_deg.toFixed(1)}°`;
      this.schedulePrep();
    });

    const inShort = document.getElementById('in-short-edge') as HTMLInputElement;
    inShort.addEventListener('input', () => {
      const pct = parseFloat(inShort.value);
      this.prepParams.min_edge_ratio = pct / 100;
      document.getElementById('val-short-edge')!.textContent = pct <= 0 ? 'Off' : `${pct.toFixed(1)}%`;
      this.schedulePrep();
    });

    // Design & Edit Model controls: Size (synced two-way in mm or in), Preset, Joint Style, Tube Shape
    const inTarget = document.getElementById('in-target-size') as HTMLInputElement;
    const inTargetNum = document.getElementById('in-target-size-num') as HTMLInputElement;
    const inEditSize = document.getElementById('in-edit-size') as HTMLInputElement;
    const inEditSizeNum = document.getElementById('in-edit-size-num') as HTMLInputElement;
    const applyTargetSizeMm = (rawMm: number, skipEl?: HTMLInputElement) => {
      if (!Number.isFinite(rawMm)) return;
      const clampedMm = Math.max(150, Math.min(10000, Math.round(rawMm)));
      this.frameParams.target_size_mm = clampedMm;
      const sliderVal = String(Math.max(250, Math.min(4500, clampedMm)));
      inTarget.value = sliderVal;
      inEditSize.value = sliderVal;
      const displayVal =
        this.cutUnit === 'in'
          ? String(Math.round((clampedMm / 25.4) * 10) / 10)
          : String(clampedMm);
      if (skipEl !== inTargetNum) inTargetNum.value = displayVal;
      if (skipEl !== inEditSizeNum) inEditSizeNum.value = displayVal;
      this.scheduleSolve();
    };
    inTarget.addEventListener('input', () => applyTargetSizeMm(parseFloat(inTarget.value)));
    inEditSize.addEventListener('input', () => applyTargetSizeMm(parseFloat(inEditSize.value)));
    inTargetNum.addEventListener('input', () => {
      const v = parseFloat(inTargetNum.value);
      if (!Number.isFinite(v)) return;
      applyTargetSizeMm(this.cutUnit === 'in' ? v * 25.4 : v, inTargetNum);
    });
    inEditSizeNum.addEventListener('input', () => {
      const v = parseFloat(inEditSizeNum.value);
      if (!Number.isFinite(v)) return;
      applyTargetSizeMm(this.cutUnit === 'in' ? v * 25.4 : v, inEditSizeNum);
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

    // Expert connector controls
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

    const inQuality = document.getElementById('in-quality') as HTMLSelectElement;
    inQuality.addEventListener('change', () => {
      this.frameParams.voxel_size_mm = parseFloat(inQuality.value) || 0.0;
      this.stlCache.clear();
      this.thumbnailer.clearCache();
      void this.refreshConnectorPreview();
      this.scheduleAutoSave();
    });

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
      this.scheduleSolve();
    });

    const bindNum = (id: string, key: keyof FrameParams, setCustomPreset = false) => {
      const el = document.getElementById(id) as HTMLInputElement;
      el.addEventListener('input', () => {
        const v = parseFloat(el.value);
        if (!Number.isFinite(v)) return;
        (this.frameParams[key] as number) = v;
        if (setCustomPreset) inPreset.value = 'custom';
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
    bindNum('in-kerf', 'saw_kerf_mm');
    bindNum('in-bed', 'printer_bed_mm');
    bindNum('in-grouptol', 'cut_group_tolerance_mm');

    // Unit-aware Stock Pipe Length input (mm or inches)
    const inStock = document.getElementById('in-stock') as HTMLInputElement;
    inStock.addEventListener('input', () => {
      const v = parseFloat(inStock.value);
      if (!Number.isFinite(v) || v <= 0) return;
      this.frameParams.stock_length_mm = Math.round(this.cutUnit === 'in' ? v * 25.4 : v);
      this.scheduleSolve();
    });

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

    // Bottom-center view dock toggles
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
      const scrubber = document.getElementById('assembly-scrubber')!;
      scrubber.classList.toggle('hidden', !active);
      this.stopAssemblyPlayback();
      this.setAssemblyStep(active ? 1 : null);
    });

    document.getElementById('btn-fit-cam')!.addEventListener('click', () => {
      this.assemblyView.fitCamera();
    });

    // Assembly Step Scrubber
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

    // Floating Hub Preview controls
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

    let wire = false;
    const btnWire = document.getElementById('btn-toggle-wire')!;
    const btnModalWire = document.getElementById('btn-modal-wire')!;
    const toggleWire = () => {
      wire = !wire;
      btnWire.textContent = wire ? 'Solid' : 'Wire';
      btnModalWire.textContent = wire ? 'Solid' : 'Wireframe';
      this.connectorView.setWireframe(wire);
    };
    btnWire.addEventListener('click', toggleWire);
    btnModalWire.addEventListener('click', toggleWire);

    const downloadCurrentStl = () => {
      if (this.currentInspectorStl) {
        downloadStl(this.currentInspectorStl, this.currentInspectorFilename);
      }
    };
    document.getElementById('btn-download-single-stl')!.addEventListener('click', downloadCurrentStl);
    document.getElementById('btn-modal-stl')!.addEventListener('click', downloadCurrentStl);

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
    document.getElementById('row-pipe-id')!.style.display = isMale ? 'block' : 'none';
    document.getElementById('lbl-od')!.textContent = isSq ? 'Outer Width (mm)' : 'Outer Dia (mm)';
    document.getElementById('lbl-id')!.textContent = isSq ? 'Inner Width (mm)' : 'Inner Dia (mm)';
    (document.getElementById('in-closing-sockets') as HTMLInputElement).disabled = isMale;
  }

  private syncUnitInputs(): void {
    const isIn = this.cutUnit === 'in';
    const unitTag = isIn ? 'in' : 'mm';

    const lblTarget = document.getElementById('lbl-target-size');
    const lblEdit = document.getElementById('lbl-edit-size');
    const lblStock = document.getElementById('lbl-stock');
    if (lblTarget) lblTarget.textContent = `Finished Size (${unitTag})`;
    if (lblEdit) lblEdit.textContent = `Finished Size (${unitTag})`;
    if (lblStock) lblStock.textContent = `Pipe Length (${unitTag})`;

    const sizeSliderVal = String(Math.max(250, Math.min(4500, this.frameParams.target_size_mm)));
    (document.getElementById('in-target-size') as HTMLInputElement).value = sizeSliderVal;
    (document.getElementById('in-edit-size') as HTMLInputElement).value = sizeSliderVal;

    const sizeDisplay = isIn
      ? String(Math.round((this.frameParams.target_size_mm / 25.4) * 10) / 10)
      : String(Math.round(this.frameParams.target_size_mm));

    for (const id of ['in-target-size-num', 'in-edit-size-num']) {
      const el = document.getElementById(id) as HTMLInputElement | null;
      if (!el) continue;
      el.step = isIn ? '1' : '25';
      el.min = isIn ? '6' : '150';
      el.max = isIn ? '400' : '10000';
      el.value = sizeDisplay;
    }

    const inStock = document.getElementById('in-stock') as HTMLInputElement | null;
    if (inStock) {
      inStock.step = isIn ? '1' : '50';
      inStock.min = isIn ? '12' : '300';
      inStock.max = isIn ? '240' : '6000';
      inStock.value = isIn
        ? String(Math.round((this.frameParams.stock_length_mm / 25.4) * 10) / 10)
        : String(Math.round(this.frameParams.stock_length_mm));
    }
  }

  private syncInputsFromParams(): void {
    this.syncUnitInputs();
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
    (document.getElementById('in-fastener') as HTMLInputElement).value = String(
      this.frameParams.fastener_hole_mm,
    );
    (document.getElementById('in-kerf') as HTMLInputElement).value = String(
      this.frameParams.saw_kerf_mm,
    );
    (document.getElementById('in-bed') as HTMLInputElement).value = String(
      this.frameParams.printer_bed_mm,
    );
    (document.getElementById('in-grouptol') as HTMLInputElement).value = String(
      this.frameParams.cut_group_tolerance_mm,
    );
    (document.getElementById('in-ribs') as HTMLSelectElement).value = String(
      this.frameParams.crush_rib_count,
    );
    const inRibH = document.getElementById('in-rib-h') as HTMLInputElement;
    inRibH.value = String(this.frameParams.crush_rib_height_mm);
    inRibH.disabled = this.frameParams.crush_rib_count === 0;
    (document.getElementById('in-closing-sockets') as HTMLInputElement).checked =
      this.frameParams.enable_closing_sockets;
    (document.getElementById('in-merge-bridges') as HTMLInputElement).checked =
      this.frameParams.merge_short_edges;
    (document.getElementById('in-template-mode') as HTMLInputElement).checked =
      this.frameParams.template_mode;
    (document.getElementById('in-labels') as HTMLInputElement).checked =
      this.frameParams.enable_labels;
    (document.getElementById('in-b1ring') as HTMLInputElement).checked =
      this.frameParams.enable_branch1_ring;
    (document.getElementById('in-flatbase') as HTMLInputElement).checked =
      this.frameParams.enable_flat_base;
    this.syncProfileLabels();
  }

  private scheduleAutoSave(): void {
    if (this.restoringSession) return;
    if (this.saveTimer !== null) clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => {
      this.saveTimer = null;
      const resetRow = document.getElementById('model-reset-row');
      if (resetRow) resetRow.classList.remove('hidden');
      void saveSession({
        version: 1,
        savedAt: Date.now(),
        modelKind: this.currentModelKind,
        sampleId: this.currentSampleId,
        modelName: this.currentModelName,
        uploadedBytes: this.currentModelKind === 'upload' && this.rawFileBytes ? this.rawFileBytes : undefined,
        prepParams: { ...this.prepParams },
        frameParams: {
          ...this.frameParams,
          excluded_vertices: [...this.frameParams.excluded_vertices],
          excluded_edges: this.frameParams.excluded_edges.map(([a, b]) => [a, b] as [number, number]),
          closing_edge_indices: [...this.frameParams.closing_edge_indices],
        },
        cutUnit: this.cutUnit,
        showTapeMarks: this.showTapeMarks,
        expertMode: this.expertMode,
        scaleRefKind: this.currentScaleRef,
      });
    }, 350);
  }

  private async tryRestoreSession(): Promise<boolean> {
    const saved = await loadSession();
    if (!saved) return false;
    this.restoringSession = true;
    try {
      this.prepParams = { ...DEFAULT_PREP_PARAMS, ...saved.prepParams };
      this.frameParams = {
        ...DEFAULT_FRAME_PARAMS,
        ...saved.frameParams,
        excluded_vertices: Array.isArray(saved.frameParams?.excluded_vertices)
          ? saved.frameParams.excluded_vertices
          : [],
        excluded_edges: Array.isArray(saved.frameParams?.excluded_edges)
          ? saved.frameParams.excluded_edges
          : [],
      };
      this.cutUnit = saved.cutUnit === 'in' ? 'in' : 'mm';
      this.showTapeMarks = saved.showTapeMarks ?? true;
      this.currentScaleRef = saved.scaleRefKind ?? 'human';
      this.currentModelKind = saved.modelKind === 'upload' && saved.uploadedBytes ? 'upload' : 'sample';
      this.currentSampleId = saved.sampleId || 'geodesic_dome';
      this.currentModelName = saved.modelName || `${this.currentSampleId}.stl`;

      // Sync UI chrome to restored preferences
      document.querySelectorAll<HTMLButtonElement>('#seg-cut-units .unit-btn').forEach((b) => {
        b.classList.toggle('active', b.dataset.unit === this.cutUnit);
      });
      (document.getElementById('tog-tape-marks') as HTMLInputElement).checked = this.showTapeMarks;
      (document.getElementById('tog-expert') as HTMLInputElement).checked = Boolean(saved.expertMode);
      this.setExpertMode(Boolean(saved.expertMode));

      const scaleDisplayNames: Record<ScaleRefKind, string> = {
        none: 'Scale',
        human: 'Scale: Human',
        chair: 'Scale: Chair',
        desk: 'Scale: Desk',
        can: 'Scale: Can',
      };
      this.assemblyView.setScaleRef(this.currentScaleRef);
      document.getElementById('scale-menu-label')!.textContent = scaleDisplayNames[this.currentScaleRef];
      document.getElementById('btn-scale-menu')!.classList.toggle('active', this.currentScaleRef !== 'none');
      document.querySelectorAll<HTMLButtonElement>('[data-scale-ref]').forEach((b) => {
        b.classList.toggle('active', b.dataset.scaleRef === this.currentScaleRef);
      });

      (document.getElementById('sample-select') as HTMLSelectElement).value = this.currentSampleId;
      (document.getElementById('in-coplanar') as HTMLInputElement).value = String(
        this.prepParams.coplanar_angle_deg,
      );
      document.getElementById('val-coplanar')!.textContent =
        `${this.prepParams.coplanar_angle_deg.toFixed(1)}°`;
      (document.getElementById('in-short-edge') as HTMLInputElement).value = String(
        this.prepParams.min_edge_ratio * 100,
      );
      document.getElementById('val-short-edge')!.textContent =
        this.prepParams.min_edge_ratio <= 0
          ? 'Off'
          : `${(this.prepParams.min_edge_ratio * 100).toFixed(1)}%`;

      this.syncInputsFromParams();

      if (this.currentModelKind === 'upload' && saved.uploadedBytes) {
        this.rawFileBytes = new Uint8Array(saved.uploadedBytes);
      } else {
        this.rawFileBytes = await this.pool.getSampleStl(this.currentSampleId);
      }

      this.dismissWhisper();
      document.getElementById('model-reset-row')?.classList.remove('hidden');
      await this.runPrepAndSolve(true, false);
      return true;
    } catch {
      return false;
    } finally {
      this.restoringSession = false;
    }
  }

  private async resetProject(): Promise<void> {
    await clearSession();
    this.restoringSession = true;
    try {
      this.prepParams = { ...DEFAULT_PREP_PARAMS };
      this.frameParams = { ...DEFAULT_FRAME_PARAMS, excluded_vertices: [], excluded_edges: [] };
      this.cutUnit = 'mm';
      this.showTapeMarks = true;
      this.currentScaleRef = 'human';
      this.undoEditStack = [];

      document.querySelectorAll<HTMLButtonElement>('#seg-cut-units .unit-btn').forEach((b) => {
        b.classList.toggle('active', b.dataset.unit === 'mm');
      });
      (document.getElementById('tog-tape-marks') as HTMLInputElement).checked = true;
      (document.getElementById('in-preset') as HTMLSelectElement).value = TUBE_PRESETS[0].id;
      (document.getElementById('sample-select') as HTMLSelectElement).value = 'geodesic_dome';
      this.assemblyView.setScaleRef('human');
      document.getElementById('scale-menu-label')!.textContent = 'Scale: Human';
      document.getElementById('btn-scale-menu')!.classList.add('active');
      document.querySelectorAll<HTMLButtonElement>('[data-scale-ref]').forEach((b) => {
        b.classList.toggle('active', b.dataset.scaleRef === 'human');
      });
      document.getElementById('model-reset-row')?.classList.add('hidden');
      await this.loadSample('geodesic_dome', false);
    } finally {
      this.restoringSession = false;
    }
  }

  private setAssemblyStep(step: number | null): void {
    this.assemblyStep = step;
    this.assemblyView.setAssemblyStep(step);
    const slider = document.getElementById('in-step-slider') as HTMLInputElement;
    const info = document.getElementById('scrubber-info')!;
    const max = this.frame?.assembly_steps.length ?? 0;

    if (step === null || !this.frame || max === 0) {
      slider.value = String(max);
      info.textContent = `Full (${max})`;
      return;
    }

    slider.value = String(step);
    const st = this.frame.assembly_steps[step - 1];
    const edge = st ? this.frame.edges[st.edge_index] : null;
    if (edge) {
      info.textContent = `${step}/${max} · ${edge.from_connector_id}–${edge.to_connector_id} (${formatLength(edge.cut_length_mm, this.cutUnit)})`;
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

  private setEditMode(enabled: boolean): void {
    this.editMode = enabled;
    const togBuild = document.getElementById('tog-build-order')!;
    const scrubber = document.getElementById('assembly-scrubber')!;
    if (enabled && togBuild.classList.contains('active')) {
      togBuild.classList.remove('active');
      scrubber.classList.add('hidden');
      this.stopAssemblyPlayback();
      this.setAssemblyStep(null);
    }
    this.assemblyView.setEditMode(enabled);
    this.syncEditModeUi();
  }

  private snapshotEdits(): EditSnapshot {
    return {
      vertices: [...this.frameParams.excluded_vertices],
      edges: this.frameParams.excluded_edges.map(([a, b]) => [a, b] as [number, number]),
    };
  }

  private syncEditModeUi(): void {
    const vCount = this.frameParams.excluded_vertices.length;
    const eCount = this.frameParams.excluded_edges.length;
    const total = vCount + eCount;
    const parts: string[] = [];
    if (vCount > 0) parts.push(`${vCount} ${vCount === 1 ? 'hub' : 'hubs'}`);
    if (eCount > 0) parts.push(`${eCount} ${eCount === 1 ? 'pipe' : 'pipes'}`);
    document.getElementById('edit-removed-count')!.textContent = total === 0 ? '0' : parts.join(', ');
    document.getElementById('edit-tab-dot')!.classList.toggle('visible', total > 0);
    (document.getElementById('btn-edit-undo') as HTMLButtonElement).disabled =
      this.undoEditStack.length === 0;
    (document.getElementById('btn-edit-restore-all') as HTMLButtonElement).disabled = total === 0;
  }

  private countSurvivingEdges(exclVerts: Set<number>, exclEdges: [number, number][]): number {
    if (!this.graph) return 0;
    const edgeSet = new Set(exclEdges.map(([a, b]) => (a < b ? `${a}:${b}` : `${b}:${a}`)));
    let count = 0;
    for (const [u, v] of this.graph.edges) {
      if (exclVerts.has(u) || exclVerts.has(v)) continue;
      if (edgeSet.has(u < v ? `${u}:${v}` : `${v}:${u}`)) continue;
      count++;
    }
    return count;
  }

  private removeConnectorByIndex(connIdx: number): void {
    if (!this.frame || !this.graph) return;
    const conn = this.frame.connectors[connIdx];
    if (!conn || conn.source_vertex_indices.length === 0) return;

    const candidate = new Set(this.frameParams.excluded_vertices);
    for (const vi of conn.source_vertex_indices) {
      candidate.add(vi);
    }
    if (this.countSurvivingEdges(candidate, this.frameParams.excluded_edges) === 0) {
      this.renderErrorBanner('At least one pipe must remain in the frame.');
      return;
    }

    this.undoEditStack.push(this.snapshotEdits());
    this.frameParams.excluded_vertices = Array.from(candidate);
    this.syncEditModeUi();
    void this.runSolveOnly(false);
  }

  private removeEdgeByIndex(edgeIdx: number): void {
    if (!this.frame || !this.graph) return;
    const edge = this.frame.edges[edgeIdx];
    if (!edge) return;
    const fromConn = this.frame.connectors[edge.from_connector_idx];
    const toConn = this.frame.connectors[edge.to_connector_idx];
    if (!fromConn || !toConn) return;

    const fromSet = new Set(fromConn.source_vertex_indices);
    const toSet = new Set(toConn.source_vertex_indices);
    const matchedRaw: [number, number][] = [];
    for (const [u, v] of this.graph.edges) {
      if ((fromSet.has(u) && toSet.has(v)) || (fromSet.has(v) && toSet.has(u))) {
        matchedRaw.push(u < v ? [u, v] : [v, u]);
      }
    }
    if (matchedRaw.length === 0) return;

    const nextEdges: [number, number][] = [...this.frameParams.excluded_edges];
    const existingKeys = new Set(nextEdges.map(([a, b]) => `${a}:${b}`));
    for (const [a, b] of matchedRaw) {
      const k = `${a}:${b}`;
      if (!existingKeys.has(k)) {
        existingKeys.add(k);
        nextEdges.push([a, b]);
      }
    }

    const exclVerts = new Set(this.frameParams.excluded_vertices);
    if (this.countSurvivingEdges(exclVerts, nextEdges) === 0) {
      this.renderErrorBanner('At least one pipe must remain in the frame.');
      return;
    }

    this.undoEditStack.push(this.snapshotEdits());
    this.frameParams.excluded_edges = nextEdges;
    this.syncEditModeUi();
    void this.runSolveOnly(false);
  }

  private restoreVertex(rawVertexIdx: number): void {
    if (!this.frameParams.excluded_vertices.includes(rawVertexIdx)) return;
    this.undoEditStack.push(this.snapshotEdits());
    this.frameParams.excluded_vertices = this.frameParams.excluded_vertices.filter(
      (v) => v !== rawVertexIdx,
    );
    this.syncEditModeUi();
    void this.runSolveOnly(false);
  }

  private restoreEdge(edgePair: [number, number]): void {
    const targetKey =
      edgePair[0] < edgePair[1] ? `${edgePair[0]}:${edgePair[1]}` : `${edgePair[1]}:${edgePair[0]}`;
    const hasIt = this.frameParams.excluded_edges.some(([a, b]) => {
      const k = a < b ? `${a}:${b}` : `${b}:${a}`;
      return k === targetKey;
    });
    if (!hasIt) return;

    this.undoEditStack.push(this.snapshotEdits());
    this.frameParams.excluded_edges = this.frameParams.excluded_edges.filter(([a, b]) => {
      const k = a < b ? `${a}:${b}` : `${b}:${a}`;
      return k !== targetKey;
    });
    this.syncEditModeUi();
    void this.runSolveOnly(false);
  }

  private undoLastRemoval(): void {
    const prev = this.undoEditStack.pop();
    if (!prev) return;
    this.frameParams.excluded_vertices = prev.vertices;
    this.frameParams.excluded_edges = prev.edges;
    this.syncEditModeUi();
    void this.runSolveOnly(false);
  }

  private clearExcludedVertices(reSolve: boolean): void {
    if (
      this.frameParams.excluded_vertices.length === 0 &&
      this.frameParams.excluded_edges.length === 0 &&
      this.undoEditStack.length === 0
    ) {
      return;
    }
    this.frameParams.excluded_vertices = [];
    this.frameParams.excluded_edges = [];
    this.undoEditStack = [];
    this.syncEditModeUi();
    if (reSolve) {
      void this.runSolveOnly(false);
    }
  }

  private async loadSample(sampleId: string, persist = true): Promise<void> {
    this.stopAssemblyPlayback();
    this.clearExcludedVertices(false);
    this.currentModelKind = 'sample';
    this.currentSampleId = sampleId;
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
      if (persist) {
        this.scheduleAutoSave();
      }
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

  private async runPrepAndSolve(refitCamera: boolean, clearEdits = true): Promise<void> {
    if (!this.rawFileBytes) return;
    try {
      if (clearEdits) {
        this.clearExcludedVertices(false);
      }
      this.graph = await this.pool.analyzeMesh(
        this.rawFileBytes,
        this.currentModelName,
        this.prepParams,
      );
      document.getElementById('brand-file')!.textContent = this.currentModelName;

      const st = this.graph.stats;
      if (st.active_vertices > 250 && this.prepParams.target_triangles === 0) {
        this.prepParams.target_triangles = 180;
        const pct = Math.max(5, Math.min(95, Math.round((180 / Math.max(1, st.raw_triangles)) * 100)));
        (document.getElementById('in-decimate') as HTMLInputElement).value = String(pct);
        document.getElementById('val-decimate')!.textContent = `~180 tris (auto)`;
        this.graph = await this.pool.analyzeMesh(
          this.rawFileBytes,
          this.currentModelName,
          this.prepParams,
        );
      }

      document.getElementById('edit-mesh-meta')!.textContent =
        `${this.graph.stats.active_vertices} hubs · ${this.graph.stats.active_edges} pipes`;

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
      this.thumbnailer.clearCache();
      this.galleryRenderToken++;
      this.galleryRendering = false;
      this.showingFitGauge = false;
      this.frame = await this.pool.solveFrame(this.graph, this.frameParams);
      this.selectedConnectorIdx = Math.min(
        this.selectedConnectorIdx,
        Math.max(0, this.frame.connectors.length - 1),
      );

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

      this.completedEdgeIds.clear();
      this.activeCutGroupFilter = null;
      this.activeConnectorHighlightKey = null;

      this.assemblyView.updateFrame(this.graph, this.frame, this.frameParams, refitCamera);
      this.renderSummaryAndDiagnostics();
      this.renderConnectorSelect();
      this.renderCutListAndStock();
      if (this.activeSheetTab === 'connectors') {
        this.renderConnectorGallery();
      }
      this.selectConnector(this.selectedConnectorIdx);
      this.syncEditModeUi();
      if (!refitCamera) {
        this.scheduleAutoSave();
      }
    } catch (err) {
      this.renderErrorBanner(String(err));
    }
  }

  private renderErrorBanner(msg: string): void {
    const basicErr = document.getElementById('basic-error-banner')!;
    basicErr.className = 'inline-alert error';
    basicErr.textContent = msg;
    const diagList = document.getElementById('diag-list');
    if (diagList) {
      diagList.innerHTML = `<div class="inline-alert error">${msg}</div>`;
    }
  }

  private renderSummaryAndDiagnostics(): void {
    if (!this.frame) return;
    const s = this.frame.summary;
    const [dx, dy, dz] = s.physical_size_mm;
    const dimText =
      this.cutUnit === 'in'
        ? `${(dx / 25.4).toFixed(0)}"×${(dy / 25.4).toFixed(0)}"×${(dz / 25.4).toFixed(0)}"`
        : `${(dx / 1000).toFixed(1)}×${(dy / 1000).toFixed(1)}×${(dz / 1000).toFixed(1)} m`;
    document.getElementById('phys-dim-meta')!.textContent = dimText;
    const editDim = document.getElementById('edit-dim-meta');
    if (editDim) editDim.textContent = dimText;

    document.getElementById('edit-mesh-meta')!.textContent =
      `${s.connector_count} hubs · ${s.edge_count} pipes`;

    // Basic mode stays completely calm unless there is an actual blocking error
    const basicErr = document.getElementById('basic-error-banner')!;
    const realErrors = this.frame.diagnostics.filter((d) => d.severity === 'error');
    if (realErrors.length > 0) {
      basicErr.className = 'inline-alert error';
      basicErr.textContent = realErrors[0].message;
    } else {
      basicErr.className = 'hidden';
      basicErr.textContent = '';
    }

    // Expert diagnostics panel
    const stab = this.frame.stability;
    document.getElementById('stability-meta')!.textContent = stab.is_stable
      ? `Stable (+${stab.stability_margin_mm.toFixed(0)} mm)`
      : `Tip risk (${stab.stability_margin_mm.toFixed(0)} mm)`;

    const diagList = document.getElementById('diag-list')!;
    if (this.frame.diagnostics.length === 0) {
      diagList.innerHTML = `<div class="inline-alert ok">All ${s.connector_count} hubs &amp; ${s.edge_count} pipes pass clearance, bed, and stability checks.</div>`;
    } else {
      diagList.innerHTML = this.frame.diagnostics
        .map(
          (d, idx) =>
            `<div class="inline-alert ${d.severity}" data-diag-idx="${idx}">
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
        const flag = c.status === 'error' ? ' [!]' : '';
        const lbl = this.frameParams.template_mode
          ? `${c.id} [${c.template_id}] (${c.branches.length}-way)${flag}`
          : `${c.id} (${c.branches.length}-way)${flag}`;
        return `<option value="${c.index}">${lbl}</option>`;
      })
      .join('');
    sel.value = String(this.selectedConnectorIdx);
  }

  private lastStlInfo: { sizeMm: [number, number, number]; tris: number } | null = null;

  private updateHubMetaDisplay(): void {
    const sizeEl = document.getElementById('hub-size-txt')!;
    const subEl = document.getElementById('hub-sub-txt')!;
    if (this.showingFitGauge && this.lastStlInfo) {
      const [x, y, z] = this.lastStlInfo.sizeMm;
      sizeEl.textContent = `Fit Strip · ${x.toFixed(0)}×${y.toFixed(0)}×${z.toFixed(0)} mm`;
      subEl.textContent = '5 clearances';
      this.syncStlModalHeader();
      return;
    }
    if (!this.frame || !this.lastStlInfo) return;
    const conn = this.frame.connectors[this.selectedConnectorIdx];
    const [x, y, z] = this.lastStlInfo.sizeMm;
    sizeEl.textContent = `${x.toFixed(0)} × ${y.toFixed(0)} × ${z.toFixed(0)} mm`;
    subEl.textContent = this.expertMode
      ? `${conn.template_id} ×${conn.template_count} · ${(this.lastStlInfo.tris / 1000).toFixed(0)}k tris`
      : `${conn.branches.length} pipes`;
    this.syncStlModalHeader();
  }

  private syncStlModalHeader(): void {
    const titleEl = document.getElementById('stl-modal-title');
    const dimsEl = document.getElementById('stl-modal-dims');
    if (!titleEl || !dimsEl) return;
    titleEl.textContent = this.showingFitGauge
      ? this.currentInspectorName
      : `Connector ${this.currentInspectorName}`;
    if (this.lastStlInfo) {
      const [x, y, z] = this.lastStlInfo.sizeMm;
      dimsEl.textContent = `${x.toFixed(0)} × ${y.toFixed(0)} × ${z.toFixed(0)} mm`;
    } else {
      dimsEl.textContent = '—';
    }
  }

  private selectConnector(idx: number): void {
    if (!this.frame || idx < 0 || idx >= this.frame.connectors.length) return;
    this.selectedConnectorIdx = idx;
    this.showingFitGauge = false;

    const sel = document.getElementById('connector-select') as HTMLSelectElement;
    sel.value = String(idx);
    this.assemblyView.setSelection(idx, null);

    // Populate Expert-only branch engravings table
    const conn = this.frame.connectors[idx];
    const tbody = document.getElementById('branch-tbody')!;
    tbody.innerHTML = conn.branches
      .map((b) => {
        const edge = this.frame!.edges[b.edge_index];
        return `<tr class="clickable" data-edge-idx="${b.edge_index}">
          <td class="mono" style="padding:5px;"><strong>${b.label_text}</strong></td>
          <td class="mono" style="padding:5px;">${b.target_connector_id}.${b.target_branch_index}</td>
          <td class="mono" style="padding:5px;">${b.stop_offset_mm.toFixed(1)}</td>
          <td class="mono" style="padding:5px;"><strong>${edge.cut_length_mm.toFixed(0)} mm</strong></td>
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

    let stl = this.stlCache.get(key);
    const qtySuffix = this.frameParams.template_mode ? `_x${meshTarget.template_count}` : '';
    const displayName = `${meshTarget.print_id} (${meshTarget.branches.length}-way)`;
    const fileName = `${meshTarget.print_id}_${meshTarget.branches.length}way${qtySuffix}.stl`;

    if (!stl) {
      loading.classList.add('visible');
      try {
        stl = await this.pool.generateConnectorStl(meshTarget, this.frameParams);
        if (token !== this.inspectorGenToken) return;
        this.stlCache.set(key, stl);
        const info = this.connectorView.loadBinaryStl(stl);
        this.currentInspectorStl = stl;
        this.currentInspectorName = displayName;
        this.currentInspectorFilename = fileName;
        this.lastStlInfo = { sizeMm: info.sizeMm, tris: info.triangleCount };
        this.updateHubMetaDisplay();
      } catch (err) {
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
      this.lastStlInfo = { sizeMm: info.sizeMm, tris: info.triangleCount };
      this.updateHubMetaDisplay();
    }
  }

  private async previewFitGauge(): Promise<void> {
    this.setWorkspaceMode('design');

    this.showingFitGauge = true;
    const token = ++this.inspectorGenToken;
    const loading = document.getElementById('inspector-loading')!;
    loading.classList.add('visible');

    try {
      const stl = await this.pool.generateFitGaugeStl(this.frameParams);
      if (token !== this.inspectorGenToken) return;
      const info = this.connectorView.loadBinaryStl(stl);
      this.currentInspectorStl = stl;
      const modeTag = `${this.frameParams.tube_profile}_${this.frameParams.joint_style}`;
      this.currentInspectorName = `Fit-Test Strip (${modeTag})`;
      this.currentInspectorFilename = `fit_test_gauge_${modeTag}_${this.frameParams.pipe_od_mm}mm.stl`;
      this.lastStlInfo = { sizeMm: info.sizeMm, tris: info.triangleCount };
      this.updateHubMetaDisplay();
    } catch (err) {
      this.renderErrorBanner(String(err));
      console.error('previewFitGauge failed:', err);
    } finally {
      if (token === this.inspectorGenToken) {
        loading.classList.remove('visible');
      }
    }
  }

  private toggleCutGroupHighlight(groupId: string | null): void {
    if (!this.frame) return;
    if (groupId === null || this.activeCutGroupFilter === groupId) {
      this.activeCutGroupFilter = null;
      this.assemblyView.setHighlightedEdges(null);
    } else {
      this.activeCutGroupFilter = groupId;
      const grp = this.frame.cut_groups.find((g) => g.group_id === groupId);
      if (grp) {
        const pal = getGroupPalette(groupId);
        this.assemblyView.setHighlightedEdges(getEdgeIndicesForGroup(this.frame, grp), pal.hex3d);
      }
    }
    this.renderCutListAndStock();
  }

  private renderCutListAndStock(): void {
    if (!this.frame) return;
    const frame = this.frame;
    const unit = this.cutUnit;
    const stockLen = this.frameParams.stock_length_mm;
    const kerf = this.frameParams.saw_kerf_mm;

    const patterns = buildShopCutPatterns(frame, stockLen, kerf);

    // Highlight active quick stock preset button
    document.querySelectorAll<HTMLButtonElement>('[data-stock-preset]').forEach((btn) => {
      const presetVal = parseFloat(btn.dataset.stockPreset ?? '0');
      btn.classList.toggle('active', Math.abs(stockLen - presetVal) < 2);
    });

    // 1. Plain shopping + printing summary strip
    const buyMain = document.getElementById('buy-summary-main')!;
    const pipeWord = frame.stock_plan.length === 1 ? 'pipe' : 'pipes';
    const connWord = frame.connectors.length === 1 ? 'connector' : 'connectors';
    buyMain.innerHTML = `
      <span>Buy <strong>${frame.stock_plan.length} ${pipeWord}</strong> (${formatStockLength(stockLen, unit)} each)</span>
      <span class="buy-sep">·</span>
      <span><strong>${frame.edges.length}</strong> pieces</span>
      <span class="buy-sep">·</span>
      <span>Print <strong>${frame.connectors.length} ${connWord}</strong></span>
    `;

    const connTab = document.getElementById('tab-connectors');
    if (connTab) {
      connTab.textContent = `Connectors (${frame.connectors.length})`;
    }

    const legendEl = document.getElementById('cut-guide-legend');
    if (legendEl) {
      legendEl.textContent = this.showTapeMarks
        ? 'Lengths above · Tape marks below'
        : 'Lengths above · Ticks show cuts';
    }

    // 2. Cutting Guide tab: Crisp 2-Column (× N | Dimension Line)
    const stockList = document.getElementById('stock-list')!;
    stockList.innerHTML = patterns
      .map((pat) => {
        const pipeWordRow = pat.repeatCount === 1 ? '1 pipe' : `${pat.repeatCount} pipes`;
        const svg = renderCutLineSvg({
          segments: pat.segments,
          stockLengthMm: stockLen,
          wasteMm: pat.wasteMm,
          unit,
          showTapeMarks: this.showTapeMarks,
          interactive: true,
          activeCutGroup: this.activeCutGroupFilter,
        });

        return `<div class="cut-guide-row">
          <div class="cut-qty" title="Repeat this cut layout on ${pipeWordRow}">× ${pat.repeatCount}</div>
          <div class="cut-line-svg-wrap">${svg}</div>
        </div>`;
      })
      .join('');

    // Clicking any cut segment on the dimension line highlights that length on the 3D frame & all lines
    stockList.querySelectorAll<SVGElement>('.cut-line-seg').forEach((seg) => {
      seg.addEventListener('click', () => {
        const grp = seg.getAttribute('data-cut-group');
        if (grp) this.toggleCutGroupHighlight(grp);
      });
    });

    // Clickable color key strip beneath the cut lines
    const colorKey = document.getElementById('cut-color-key');
    if (colorKey) {
      colorKey.innerHTML = frame.cut_groups
        .map((g) => {
          const pal = getGroupPalette(g.group_id);
          const isActive = this.activeCutGroupFilter === g.group_id;
          return `<button type="button" class="cut-key-chip ${isActive ? 'active' : ''}" data-key-grp="${g.group_id}">
            <span class="cut-key-dot" style="background:${pal.stroke};"></span>
            <span>${formatLength(g.nominal_length_mm, unit)}</span>
            <span class="cut-key-count">× ${g.count}</span>
          </button>`;
        })
        .join('');

      colorKey.querySelectorAll<HTMLButtonElement>('[data-key-grp]').forEach((btn) => {
        btn.addEventListener('click', () => {
          this.toggleCutGroupHighlight(btn.dataset.keyGrp!);
        });
      });
    }

    // 3. All Pieces tab: Length-First Summary Cards
    document.getElementById('groups-meta')!.textContent =
      `${frame.cut_groups.length} ${frame.cut_groups.length === 1 ? 'length' : 'lengths'}`;

    const stopGrid = document.getElementById('stop-block-grid')!;
    stopGrid.innerHTML = frame.cut_groups
      .map((g) => {
        const pal = getGroupPalette(g.group_id);
        const isActive = this.activeCutGroupFilter === g.group_id;
        return `<div class="stop-block-card ${isActive ? 'highlighted' : ''}" data-stop-group="${g.group_id}" style="border-left-color:${pal.stroke};">
          <div class="stop-block-top">
            <div>
              <div class="stop-len-val">${formatLength(g.nominal_length_mm, unit)}</div>
              <div class="stop-qty-val"><strong>${g.count} pieces</strong></div>
            </div>
          </div>
          <div class="stop-block-foot">
            <span>${isActive ? 'Highlighted in 3D · Click to clear' : 'Click to show on 3D model'}</span>
          </div>
        </div>`;
      })
      .join('');

    stopGrid.querySelectorAll<HTMLElement>('[data-stop-group]').forEach((card) => {
      card.addEventListener('click', () => {
        this.toggleCutGroupHighlight(card.dataset.stopGroup!);
      });
    });

    // 4. Filter Pills (by actual length!) + Assembly Order Table
    const filterWrap = document.getElementById('cut-filter-pills')!;
    filterWrap.innerHTML =
      `<button type="button" class="filter-pill ${this.activeCutGroupFilter === null ? 'active' : ''}" data-filter-grp="">All (${frame.edges.length})</button>` +
      frame.cut_groups
        .map(
          (g) =>
            `<button type="button" class="filter-pill ${this.activeCutGroupFilter === g.group_id ? 'active' : ''}" data-filter-grp="${g.group_id}">${formatLength(g.nominal_length_mm, unit)} (${g.count})</button>`,
        )
        .join('');

    filterWrap.querySelectorAll<HTMLButtonElement>('[data-filter-grp]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const grp = btn.dataset.filterGrp || null;
        if (grp === null) {
          this.activeCutGroupFilter = null;
          this.assemblyView.setHighlightedEdges(null);
          this.renderCutListAndStock();
        } else {
          this.toggleCutGroupHighlight(grp);
        }
      });
    });

    const sortedEdges = [...frame.edges]
      .filter((e) => !this.activeCutGroupFilter || e.cut_group === this.activeCutGroupFilter)
      .sort((a, b) => a.assembly_step - b.assembly_step);

    const edgesTbody = document.getElementById('edges-tbody')!;
    edgesTbody.innerHTML = sortedEdges
      .map((e) => {
        const pal = getGroupPalette(e.cut_group);
        const done = this.completedEdgeIds.has(e.id);
        const fromStr = `${e.from_connector_id}.${e.from_branch}`;
        const toStr = `${e.to_connector_id}.${e.to_branch}`;
        return `<tr class="clickable ${done ? 'cut-done' : ''}" data-edge-idx="${e.index}">
          <td><input type="checkbox" class="edge-done-chk" data-edge-id="${e.id}" ${done ? 'checked' : ''} aria-label="Mark ${e.id} cut" /></td>
          <td class="mono"><strong>#${e.assembly_step}</strong></td>
          <td class="mono"><span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:${pal.stroke};margin-right:7px;"></span><strong>${formatLength(e.cut_length_mm, unit)}</strong></td>
          <td class="mono">${fromStr} ↔ ${toStr}</td>
        </tr>`;
      })
      .join('');

    edgesTbody.querySelectorAll<HTMLInputElement>('.edge-done-chk').forEach((chk) => {
      chk.addEventListener('click', (ev) => ev.stopPropagation());
      chk.addEventListener('change', () => {
        const eid = chk.dataset.edgeId!;
        if (chk.checked) this.completedEdgeIds.add(eid);
        else this.completedEdgeIds.delete(eid);
        this.renderCutListAndStock();
      });
    });

    edgesTbody.querySelectorAll<HTMLElement>('[data-edge-idx]').forEach((row) => {
      row.addEventListener('click', () => {
        this.selectEdge(parseInt(row.dataset.edgeIdx!, 10));
      });
    });
  }

  private getConnectorExportTargets(): ConnectorSpec[] {
    if (!this.frame) return [];
    if (this.frameParams.template_mode) {
      return this.frame.template_groups.map((g) => this.frame!.connectors[g.canonical_connector_idx]);
    }
    // Put canonical representatives of each unique shape first so grouped cards upgrade immediately
    const seen = new Set<number>();
    const ordered: ConnectorSpec[] = [];
    for (const g of this.frame.template_groups) {
      const c = this.frame.connectors[g.canonical_connector_idx];
      if (c && !seen.has(c.index)) {
        seen.add(c.index);
        ordered.push(c);
      }
    }
    for (const c of this.frame.connectors) {
      if (!seen.has(c.index)) {
        seen.add(c.index);
        ordered.push(c);
      }
    }
    return ordered;
  }

  private updateRenderStlsButton(): void {
    const btn = document.getElementById('btn-render-all-stls') as HTMLButtonElement | null;
    if (!btn || !this.frame) return;

    if (this.galleryRendering) return;

    const targets = this.getConnectorExportTargets();
    const cachedCount = targets.filter((c) => this.stlCache.has(this.cacheKeyFor(c))).length;
    const allReady = targets.length > 0 && cachedCount >= targets.length;

    btn.disabled = allReady;
    btn.classList.toggle('btn-stls-ready', allReady);
    btn.textContent = allReady ? 'All STLs Ready ✓' : 'Render Print STLs';
  }

  private hasMirrorTwinGroup(g: SolvedFrame['template_groups'][number]): boolean {
    if (!this.frame || g.chirality === 'achiral') return false;
    const opp = g.chirality === 'L' ? 'R' : 'L';
    return this.frame.template_groups.some((other) => other.degree === g.degree && other.chirality === opp);
  }

  private computeCurrentPrintMetrics() {
    if (!this.frame) {
      return {
        plateCount: 0,
        filamentGrams: 0,
        oversizedConnectorIndices: new Set<number>(),
        bedMm: Math.max(120, this.frameParams.printer_bed_mm),
        exactStlCoverage: 0,
      };
    }
    return estimateBuildPrintMetrics(
      this.frame,
      this.frameParams,
      this.stlCache,
      (c) => this.cacheKeyFor(c),
      (key) => this.thumbnailer.getCachedStlThumbnail(key)?.sizeMm,
    );
  }

  private updateConnectorGalleryFooter(): void {
    if (!this.frame) return;
    const frame = this.frame;
    const metrics = this.computeCurrentPrintMetrics();
    const foot = document.getElementById('conn-gallery-foot');
    if (!foot) return;

    const shapesWord = frame.template_groups.length === 1 ? 'shape' : 'shapes';
    const plateWord = metrics.plateCount === 1 ? 'plate' : 'plates';
    const approxPrefix = metrics.exactStlCoverage >= 0.99 ? '' : '~';
    const warnSuffix =
      metrics.oversizedConnectorIndices.size > 0
        ? ` · ${metrics.oversizedConnectorIndices.size} exceed ${metrics.bedMm} mm bed`
        : '';

    foot.textContent = `${frame.connectors.length} connectors · ${frame.template_groups.length} ${shapesWord} · ${approxPrefix}${metrics.filamentGrams} g PLA · ${metrics.plateCount} ${plateWord} (${metrics.bedMm} mm bed)${warnSuffix}`;
    foot.style.color = metrics.oversizedConnectorIndices.size > 0 ? '#a12020' : '';
  }

  private buildPrintableConnectorData(): {
    cards: PrintableConnectorCard[];
    metrics: ReturnType<StrutHubApp['computeCurrentPrintMetrics']>;
  } {
    if (!this.frame) {
      return { cards: [], metrics: this.computeCurrentPrintMetrics() };
    }
    const frame = this.frame;
    const unit = this.cutUnit;
    const geomTag = `${this.frameParams.joint_style}:${this.frameParams.tube_profile}:${this.frameParams.pipe_od_mm}:${this.frameParams.pipe_id_mm}:${this.frameParams.wall_thickness_mm}:${this.frameParams.fit_clearance_mm}:${this.frameParams.engagement_depth_mm}:${this.frameParams.target_size_mm}`;

    const sortedGroups = [...frame.template_groups].sort(
      (a, b) => b.count - a.count || b.degree - a.degree,
    );

    const cards: PrintableConnectorCard[] = sortedGroups.map((g) => {
      const canon = frame.connectors[g.canonical_connector_idx];
      const cacheKey = this.cacheKeyFor(canon);
      const stlBytes = this.stlCache.get(cacheKey);
      let imgSrc = '';
      let sizeText =
        unit === 'in'
          ? `~${formatLength(canon.approx_span_mm, 'in')}`
          : `~${Math.round(canon.approx_span_mm)} mm`;

      if (stlBytes) {
        const rendered = this.thumbnailer.renderStlThumbnail(stlBytes, cacheKey);
        imgSrc = rendered.dataUrl;
        const maxPlan = Math.max(rendered.sizeMm[0], rendered.sizeMm[1]);
        const h = rendered.sizeMm[2];
        sizeText =
          unit === 'in'
            ? `${formatLength(maxPlan, 'in')}×${formatLength(h, 'in')}`
            : `${Math.round(maxPlan)}×${Math.round(h)} mm`;
      } else {
        imgSrc = this.thumbnailer.renderPreviewThumbnail(
          canon,
          this.frameParams,
          `prev:${canon.id}:${geomTag}`,
        );
      }

      const previewIds = g.member_ids.slice(0, 3).join(', ');
      const extraCnt = g.member_ids.length - 3;
      const memberSummary = extraCnt > 0 ? `${previewIds} +${extraCnt}` : previewIds;

      return {
        count: g.count,
        degree: g.degree,
        chirality: g.chirality,
        hasMirrorTwin: this.hasMirrorTwinGroup(g),
        sizeText,
        memberSummary,
        imgSrc,
      };
    });

    const metrics = this.computeCurrentPrintMetrics();
    return { cards, metrics };
  }

  private renderConnectorGallery(): void {
    if (!this.frame) return;
    const frame = this.frame;
    const unit = this.cutUnit;

    const groupedBtn = document.getElementById('btn-conn-grouped');
    const allBtn = document.getElementById('btn-conn-all');
    if (groupedBtn) groupedBtn.textContent = `By Shape (${frame.template_groups.length})`;
    if (allBtn) allBtn.textContent = `All (${frame.connectors.length})`;

    const grid = document.getElementById('connector-gallery-grid');
    if (!grid) return;

    const isGrouped = this.connectorGalleryMode === 'grouped';
    grid.classList.toggle('compact', !isGrouped);

    const idToIdx = new Map<string, number>();
    for (const c of frame.connectors) {
      idToIdx.set(c.id, c.index);
    }

    const geomTag = `${this.frameParams.joint_style}:${this.frameParams.tube_profile}:${this.frameParams.pipe_od_mm}:${this.frameParams.pipe_id_mm}:${this.frameParams.wall_thickness_mm}:${this.frameParams.fit_clearance_mm}:${this.frameParams.engagement_depth_mm}:${this.frameParams.target_size_mm}`;

    // Pre-populate STL thumbnail sizes for any cached STLs so bed-overflow checks use exact dimensions
    for (const c of frame.connectors) {
      const k = this.cacheKeyFor(c);
      const stlBytes = this.stlCache.get(k);
      if (stlBytes && !this.thumbnailer.getCachedStlThumbnail(k)) {
        this.thumbnailer.renderStlThumbnail(stlBytes, k);
      }
    }
    const metrics = this.computeCurrentPrintMetrics();

    const formatSpan = (conn: ConnectorSpec, stlSize?: [number, number, number]): string => {
      if (stlSize) {
        const maxPlan = Math.max(stlSize[0], stlSize[1]);
        const h = stlSize[2];
        return unit === 'in'
          ? `${formatLength(maxPlan, 'in')} × ${formatLength(h, 'in')}`
          : `${Math.round(maxPlan)}×${Math.round(h)} mm`;
      }
      return unit === 'in'
        ? `~${formatLength(conn.approx_span_mm, 'in')}`
        : `~${Math.round(conn.approx_span_mm)} mm`;
    };

    if (isGrouped) {
      const sortedGroups = [...frame.template_groups].sort(
        (a, b) => b.count - a.count || b.degree - a.degree,
      );

      grid.innerHTML = sortedGroups
        .map((g) => {
          const canon = frame.connectors[g.canonical_connector_idx];
          const cacheKey = this.cacheKeyFor(canon);
          const stlBytes = this.stlCache.get(cacheKey);
          let imgSrc = '';
          let stlSize: [number, number, number] | undefined;

          if (stlBytes) {
            const rendered = this.thumbnailer.renderStlThumbnail(stlBytes, cacheKey);
            imgSrc = rendered.dataUrl;
            stlSize = rendered.sizeMm;
          } else {
            imgSrc = this.thumbnailer.renderPreviewThumbnail(
              canon,
              this.frameParams,
              `prev:${canon.id}:${geomTag}`,
            );
          }

          const cardKey = `grp:${g.template_id}`;
          const isActive = this.activeConnectorHighlightKey === cardKey;
          const isOversized = g.member_ids.some((id) => {
            const idx = idToIdx.get(id);
            return idx !== undefined && metrics.oversizedConnectorIndices.has(idx);
          });
          const mirrorTag = this.hasMirrorTwinGroup(g)
            ? `<span class="conn-chiral-tag" title="Mirror-image shape (${g.chirality === 'L' ? 'Left' : 'Right'}-hand)">${g.chirality}</span>`
            : '';
          const previewIds = g.member_ids.slice(0, 3).join(', ');
          const extraCnt = g.member_ids.length - 3;
          const membersLabel = extraCnt > 0 ? `${previewIds} +${extraCnt}` : previewIds;

          return `<div class="conn-card ${isActive ? 'active' : ''} ${isOversized ? 'oversized' : ''}" data-card-key="${cardKey}" data-template-id="${g.template_id}" data-canon-idx="${canon.index}" data-cache-key="${cacheKey}">
            <div class="conn-card-thumb">
              <img src="${imgSrc}" alt="${g.degree}-way connector preview" />
              <span class="conn-card-qty">× ${g.count}</span>
              ${stlBytes ? '<span class="conn-card-stl-tag">STL</span>' : ''}
              ${isOversized ? `<span class="conn-card-warn-tag" title="Exceeds ${metrics.bedMm} mm printer bed">&gt; ${metrics.bedMm} mm bed</span>` : ''}
            </div>
            <div class="conn-card-body">
              <div class="conn-card-row">
                <span class="conn-card-title">${g.degree}-way hub${mirrorTag}</span>
                <span class="conn-card-size">${formatSpan(canon, stlSize)}</span>
              </div>
              <div class="conn-card-row">
                <span class="conn-card-sub" title="${g.member_ids.join(', ')}">${membersLabel}</span>
                <button type="button" class="conn-inspect-btn" data-inspect-idx="${canon.index}">Inspect</button>
              </div>
            </div>
          </div>`;
        })
        .join('');

      grid.querySelectorAll<HTMLElement>('.conn-card').forEach((card) => {
        card.addEventListener('click', () => {
          const cardKey = card.dataset.cardKey!;
          const tid = card.dataset.templateId!;
          if (this.activeConnectorHighlightKey === cardKey) {
            this.activeConnectorHighlightKey = null;
            this.assemblyView.setHighlightedConnectors(null);
          } else {
            this.activeConnectorHighlightKey = cardKey;
            const grp = frame.template_groups.find((x) => x.template_id === tid);
            const indices = (grp?.member_ids ?? [])
              .map((id) => idToIdx.get(id))
              .filter((v): v is number => v !== undefined);
            this.assemblyView.setHighlightedConnectors(indices);
          }
          grid.querySelectorAll<HTMLElement>('.conn-card').forEach((c) => {
            c.classList.toggle('active', c.dataset.cardKey === this.activeConnectorHighlightKey);
          });
        });
      });
    } else {
      grid.innerHTML = frame.connectors
        .map((conn) => {
          const cacheKey = this.cacheKeyFor(conn);
          const stlBytes = this.stlCache.get(cacheKey);
          let imgSrc = '';
          let stlSize: [number, number, number] | undefined;

          if (stlBytes) {
            const rendered = this.thumbnailer.renderStlThumbnail(stlBytes, cacheKey);
            imgSrc = rendered.dataUrl;
            stlSize = rendered.sizeMm;
          } else {
            imgSrc = this.thumbnailer.renderPreviewThumbnail(
              conn,
              this.frameParams,
              `prev:${conn.id}:${geomTag}`,
            );
          }

          const cardKey = `conn:${conn.index}`;
          const isActive = this.activeConnectorHighlightKey === cardKey;
          const isOversized = metrics.oversizedConnectorIndices.has(conn.index);

          return `<div class="conn-card ${isActive ? 'active' : ''} ${isOversized ? 'oversized' : ''}" data-card-key="${cardKey}" data-conn-idx="${conn.index}" data-cache-key="${cacheKey}">
            <div class="conn-card-thumb">
              <img src="${imgSrc}" alt="${conn.id} connector preview" />
              <span class="conn-card-qty">${conn.id}</span>
              ${stlBytes ? '<span class="conn-card-stl-tag">STL</span>' : ''}
              ${isOversized ? `<span class="conn-card-warn-tag">&gt; ${metrics.bedMm} mm</span>` : ''}
            </div>
            <div class="conn-card-body">
              <div class="conn-card-row">
                <span class="conn-card-title">${conn.branches.length}-way</span>
                <span class="conn-card-size">${formatSpan(conn, stlSize)}</span>
              </div>
              <div class="conn-card-row">
                <span class="conn-card-sub">${conn.bridge_nodes.length > 1 ? 'Bridged' : 'Hub'}</span>
                <button type="button" class="conn-inspect-btn" data-inspect-idx="${conn.index}">Inspect</button>
              </div>
            </div>
          </div>`;
        })
        .join('');

      grid.querySelectorAll<HTMLElement>('.conn-card').forEach((card) => {
        card.addEventListener('click', () => {
          const cardKey = card.dataset.cardKey!;
          const idx = parseInt(card.dataset.connIdx!, 10);
          if (this.activeConnectorHighlightKey === cardKey) {
            this.activeConnectorHighlightKey = null;
            this.assemblyView.setHighlightedConnectors(null);
          } else {
            this.activeConnectorHighlightKey = cardKey;
            this.assemblyView.setHighlightedConnectors([idx]);
          }
          grid.querySelectorAll<HTMLElement>('.conn-card').forEach((c) => {
            c.classList.toggle('active', c.dataset.cardKey === this.activeConnectorHighlightKey);
          });
        });
      });
    }

    // Wire Inspect buttons to open Full-View 3D STL modal directly
    grid.querySelectorAll<HTMLButtonElement>('[data-inspect-idx]').forEach((btn) => {
      btn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        const idx = parseInt(btn.dataset.inspectIdx!, 10);
        this.selectConnector(idx);
        this.openStlModalFn?.();
      });
    });

    this.updateConnectorGalleryFooter();
    this.updateRenderStlsButton();
  }

  private async renderAllConnectorStls(): Promise<void> {
    if (!this.frame || this.galleryRendering) return;

    const targets = this.getConnectorExportTargets();
    const missing = targets.filter((c) => !this.stlCache.has(this.cacheKeyFor(c)));
    if (missing.length === 0) {
      this.updateRenderStlsButton();
      return;
    }

    const token = ++this.galleryRenderToken;
    this.galleryRendering = true;

    const btn = document.getElementById('btn-render-all-stls') as HTMLButtonElement | null;
    const bar = document.getElementById('conn-render-bar');
    const fill = document.getElementById('conn-render-fill');

    const total = targets.length;
    let done = total - missing.length;

    const syncProgress = () => {
      const pct = Math.round((done / Math.max(1, total)) * 100);
      if (btn) {
        btn.disabled = true;
        btn.classList.remove('btn-stls-ready');
        btn.textContent = `Rendering ${done} / ${total}…`;
      }
      if (bar) bar.classList.add('visible');
      if (fill) fill.style.width = `${pct}%`;
    };

    syncProgress();

    try {
      const unit = this.cutUnit;
      await Promise.all(
        missing.map(async (conn) => {
          if (token !== this.galleryRenderToken) return;
          const key = this.cacheKeyFor(conn);
          const stl = await this.pool.generateConnectorStl(conn, this.frameParams);
          if (token !== this.galleryRenderToken) return;

          this.stlCache.set(key, stl);
          done++;
          syncProgress();

          // Upgrade matching card thumbnail(s) in-place with zero scroll jump
          const matchingCards = document.querySelectorAll<HTMLElement>(
            `#connector-gallery-grid .conn-card[data-cache-key="${CSS.escape(key)}"]`,
          );
          if (matchingCards.length > 0) {
            const { dataUrl, sizeMm } = this.thumbnailer.renderStlThumbnail(stl, key);
            const maxPlan = Math.max(sizeMm[0], sizeMm[1]);
            const h = sizeMm[2];
            const sizeTxt =
              unit === 'in'
                ? `${formatLength(maxPlan, 'in')} × ${formatLength(h, 'in')}`
                : `${Math.round(maxPlan)}×${Math.round(h)} mm`;

            matchingCards.forEach((card) => {
              const img = card.querySelector<HTMLImageElement>('img');
              if (img && dataUrl) img.src = dataUrl;
              const thumb = card.querySelector<HTMLElement>('.conn-card-thumb');
              if (thumb && !thumb.querySelector('.conn-card-stl-tag')) {
                const tag = document.createElement('span');
                tag.className = 'conn-card-stl-tag';
                tag.textContent = 'STL';
                thumb.appendChild(tag);
              }
              const szEl = card.querySelector<HTMLElement>('.conn-card-size');
              if (szEl) szEl.textContent = sizeTxt;
            });
          }
        }),
      );
    } catch (err) {
      this.renderErrorBanner(`Connector STL render error: ${String(err)}`);
    } finally {
      if (token === this.galleryRenderToken) {
        this.galleryRendering = false;
        if (bar) bar.classList.remove('visible');
        this.updateConnectorGalleryFooter();
        this.updateRenderStlsButton();
      }
    }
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
        ? `Arranging 3MF Print Plates…`
        : 'Building Project Package (.zip)…';
    sub.textContent = `Generating ${this.frame.connectors.length} labeled connectors locally`;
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
        txt.textContent = stageNote ?? `${completed} / ${total} parts (${pct}%)`;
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
        updateBar('Packaging files…');
      } else {
        updateBar('Packaging 3MF plates…');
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
      setTimeout(() => modal.classList.remove('visible'), 300);
    }
  }
}

try {
  new StrutHubApp();
} catch (err) {
  const app = document.getElementById('app');
  if (app) {
    app.innerHTML = `<div style="padding:32px;font-family:monospace;color:#c23030;">
      <h2>StrutHub Initialization Error</h2>
      <pre style="white-space:pre-wrap;background:#fceeee;padding:16px;border-radius:8px;">${String(err)}</pre>
    </div>`;
  }
  console.error(err);
}
