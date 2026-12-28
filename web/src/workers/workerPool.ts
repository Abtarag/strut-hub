import WasmWorker from './wasmWorker.ts?worker&inline';
import wasmAsset from '../wasm-pkg/connector_core_bg.wasm?url';
import * as jsFallback from './jsFallbackEngine';
import {
  analyze_mesh,
  generate_connector_stl,
  generate_fit_gauge_stl,
  get_sample_stl,
  initSync,
  solve_frame_json,
} from '../wasm-pkg/connector_core.js';
import type {
  ConnectorSpec,
  FrameParams,
  MeshPrepParams,
  PreparedGraph,
  SolvedFrame,
} from '../types';
import type { WorkerRequest, WorkerResponse } from './wasmWorker';

export type EngineBackend = 'wasm-workers' | 'wasm-main' | 'js-csp';

function isWasmAllowedByCsp(): boolean {
  try {
    // Minimal valid 8-byte WASM module header (\0asm v1) — instant synchronous CSP probe
    new WebAssembly.Module(new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]));
    return true;
  } catch {
    return false;
  }
}

function decodeWasmAsset(asset: string): Promise<Uint8Array> {
  if (asset.startsWith('data:')) {
    const comma = asset.indexOf(',');
    const b64 = asset.slice(comma + 1);
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    return Promise.resolve(bytes);
  }
  return fetch(asset).then(async (res) => {
    if (!res.ok) {
      throw new Error(`Failed to fetch WASM binary (${res.status}): ${asset}`);
    }
    return new Uint8Array(await res.arrayBuffer());
  });
}

interface QueuedTask {
  req: WorkerRequest;
  resolve: (value: string | Uint8Array) => void;
  reject: (err: Error) => void;
}

interface WorkerSlot {
  worker: Worker;
  busy: boolean;
  ready: boolean;
  activeTask: QueuedTask | null;
  initTimer: number | null;
}

/**
 * 3-tier resilient execution engine for the Rust `connector-core`:
 * 1. Native Rust WebAssembly across a multi-core Blob Web Worker pool (GitHub Pages / localhost)
 * 2. Native Rust WebAssembly on main thread (if Blob workers are blocked by CSP)
 * 3. Pure-JS `wasm2js` transpiled Rust engine (if WebAssembly.Module itself is blocked by strict CSP)
 */
export class WasmWorkerPool {
  private slots: WorkerSlot[] = [];
  private nextId = 1;
  private queue: QueuedTask[] = [];
  private wasmBytesPromise: Promise<Uint8Array> | null = null;
  private mainInitialized = false;
  private backend: EngineBackend = 'wasm-workers';
  private mainChain: Promise<void> = Promise.resolve();
  private onBackendChange?: (backend: EngineBackend) => void;

  constructor(options?: { poolSize?: number; onBackendChange?: (backend: EngineBackend) => void }) {
    this.onBackendChange = options?.onBackendChange;

    if (!isWasmAllowedByCsp()) {
      this.setBackend('js-csp', 'WebAssembly blocked by host CSP; using pure-JS Rust engine');
      return;
    }

    this.wasmBytesPromise = decodeWasmAsset(wasmAsset);

    const hw = typeof navigator !== 'undefined' ? navigator.hardwareConcurrency || 4 : 2;
    const count = Math.max(1, Math.min(options?.poolSize ?? hw, 6));

    try {
      for (let i = 0; i < count; i++) {
        const worker = new WasmWorker();
        const slot: WorkerSlot = {
          worker,
          busy: false,
          ready: false,
          activeTask: null,
          initTimer: null,
        };

        worker.onmessage = (ev: MessageEvent<WorkerResponse>) => {
          const res = ev.data;
          if (slot.initTimer !== null) {
            clearTimeout(slot.initTimer);
            slot.initTimer = null;
          }

          if (!slot.ready && res.ok && res.data === 'ready') {
            slot.ready = true;
            slot.busy = false;
            this.pump();
            return;
          }

          if (!slot.ready && !res.ok) {
            this.switchToMainOrJs(`Worker init failed: ${res.error}`);
            return;
          }

          const task = slot.activeTask;
          slot.activeTask = null;
          slot.busy = false;
          if (task) {
            if (res.ok) {
              task.resolve(res.data);
            } else {
              task.reject(new Error(res.error));
            }
          }
          this.pump();
        };

        worker.onerror = (ev) => {
          ev.preventDefault?.();
          this.switchToMainOrJs('Worker blocked or crashed');
        };

        worker.onmessageerror = () => {
          this.switchToMainOrJs('Worker message serialization failed');
        };

        this.slots.push(slot);
      }
    } catch {
      this.switchToMainOrJs('Worker constructor unavailable');
    }
  }

  getBackend(): EngineBackend {
    return this.backend;
  }

  private setBackend(next: EngineBackend, reason?: string): void {
    if (this.backend !== next) {
      this.backend = next;
      if (reason) console.warn(`[StrutHub] ${reason}`);
      this.onBackendChange?.(next);
    }
  }

  private switchToMainOrJs(reason: string): void {
    if (this.backend !== 'wasm-workers') return;
    const nextBackend: EngineBackend = isWasmAllowedByCsp() ? 'wasm-main' : 'js-csp';
    this.setBackend(nextBackend, reason);

    const rescued: QueuedTask[] = [];
    for (const slot of this.slots) {
      if (slot.initTimer !== null) {
        clearTimeout(slot.initTimer);
        slot.initTimer = null;
      }
      if (slot.activeTask) {
        rescued.push(slot.activeTask);
        slot.activeTask = null;
      }
      try {
        slot.worker.terminate();
      } catch {
        // ignore
      }
    }
    this.slots = [];

    const allTasks = [...rescued, ...this.queue];
    this.queue = [];
    for (const task of allTasks) {
      this.enqueueSerial(task);
    }
  }

  private async ensureMainWasmInit(): Promise<void> {
    if (this.mainInitialized) return;
    if (!this.wasmBytesPromise) {
      this.wasmBytesPromise = decodeWasmAsset(wasmAsset);
    }
    const bytes = await this.wasmBytesPromise;
    initSync({ module: bytes.slice() });
    this.mainInitialized = true;
  }

  private enqueueSerial(task: QueuedTask): void {
    this.mainChain = this.mainChain.then(async () => {
      // Yield one frame so spinners & progress UI paint smoothly
      await new Promise((r) => setTimeout(r, 16));
      try {
        if (this.backend === 'wasm-main') {
          try {
            await this.ensureMainWasmInit();
            task.resolve(this.execMainWasm(task.req));
            return;
          } catch (err) {
            this.setBackend('js-csp', `Main-thread WASM failed (${String(err)}); switching to pure-JS Rust engine`);
          }
        }

        task.resolve(this.execJsFallback(task.req));
      } catch (err) {
        task.reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private execMainWasm(req: WorkerRequest): string | Uint8Array {
    switch (req.type) {
      case 'init':
        return 'ready';
      case 'sample':
        return get_sample_stl(req.name);
      case 'analyze':
        return analyze_mesh(req.bytes, req.filename, req.prepJson);
      case 'solve':
        return solve_frame_json(req.graphJson, req.paramsJson);
      case 'connector':
        return generate_connector_stl(req.connectorJson, req.paramsJson);
      case 'fitGauge':
        return generate_fit_gauge_stl(req.paramsJson);
    }
  }

  private execJsFallback(req: WorkerRequest): string | Uint8Array {
    switch (req.type) {
      case 'init':
        return 'ready';
      case 'sample':
        return jsFallback.jsGetSampleStl(req.name);
      case 'analyze':
        return jsFallback.jsAnalyzeMesh(req.bytes, req.filename, req.prepJson);
      case 'solve':
        return jsFallback.jsSolveFrame(req.graphJson, req.paramsJson);
      case 'connector':
        return jsFallback.jsGenerateConnectorStl(req.connectorJson, req.paramsJson);
      case 'fitGauge':
        return jsFallback.jsGenerateFitGaugeStl(req.paramsJson);
    }
  }

  private run(makeReq: (id: number) => WorkerRequest): Promise<string | Uint8Array> {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const task: QueuedTask = { req: makeReq(id), resolve, reject };
      if (this.backend !== 'wasm-workers' || this.slots.length === 0) {
        this.enqueueSerial(task);
        return;
      }
      this.queue.push(task);
      this.pump();
    });
  }

  private pump(): void {
    if (this.backend !== 'wasm-workers' || this.queue.length === 0) return;
    const free = this.slots.find((s) => !s.busy);
    if (!free) return;

    if (!free.ready) {
      free.busy = true;
      free.initTimer = window.setTimeout(() => {
        if (!free.ready) {
          this.switchToMainOrJs('Worker initialization timed out');
        }
      }, 1500);

      (this.wasmBytesPromise ?? decodeWasmAsset(wasmAsset))
        .then((bytes) => {
          if (this.backend !== 'wasm-workers') return;
          const copy = bytes.slice();
          const initId = this.nextId++;
          free.worker.postMessage({ id: initId, type: 'init', wasmBytes: copy }, [copy.buffer]);
        })
        .catch((err) => {
          free.busy = false;
          if (free.initTimer !== null) {
            clearTimeout(free.initTimer);
            free.initTimer = null;
          }
          this.switchToMainOrJs(`WASM bytes load failed: ${String(err)}`);
        });
      return;
    }

    const next = this.queue.shift()!;
    free.busy = true;
    free.activeTask = next;
    try {
      free.worker.postMessage(next.req);
    } catch {
      this.switchToMainOrJs('Worker postMessage failed');
    }
  }

  async getSampleStl(name: string): Promise<Uint8Array> {
    const res = await this.run((id) => ({ id, type: 'sample', name }));
    return res as Uint8Array;
  }

  async analyzeMesh(
    bytes: Uint8Array,
    filename: string,
    prep: MeshPrepParams,
  ): Promise<PreparedGraph> {
    const copy = new Uint8Array(bytes);
    const res = await this.run((id) => ({
      id,
      type: 'analyze',
      bytes: copy,
      filename,
      prepJson: JSON.stringify(prep),
    }));
    return JSON.parse(res as string) as PreparedGraph;
  }

  async solveFrame(graph: PreparedGraph, params: FrameParams): Promise<SolvedFrame> {
    const res = await this.run((id) => ({
      id,
      type: 'solve',
      graphJson: JSON.stringify(graph),
      paramsJson: JSON.stringify(params),
    }));
    return JSON.parse(res as string) as SolvedFrame;
  }

  async generateConnectorStl(spec: ConnectorSpec, params: FrameParams): Promise<Uint8Array> {
    const res = await this.run((id) => ({
      id,
      type: 'connector',
      connectorJson: JSON.stringify(spec),
      paramsJson: JSON.stringify(params),
    }));
    return res as Uint8Array;
  }

  async generateFitGaugeStl(params: FrameParams): Promise<Uint8Array> {
    const res = await this.run((id) => ({
      id,
      type: 'fitGauge',
      paramsJson: JSON.stringify(params),
    }));
    return res as Uint8Array;
  }

  async generateAllConnectors(
    connectors: ConnectorSpec[],
    params: FrameParams,
    onProgress?: (completed: number, total: number) => void,
  ): Promise<Map<string, Uint8Array>> {
    const results = new Map<string, Uint8Array>();
    let done = 0;
    const total = connectors.length;
    await Promise.all(
      connectors.map(async (c) => {
        const stl = await this.generateConnectorStl(c, params);
        results.set(c.id, stl);
        done++;
        onProgress?.(done, total);
      }),
    );
    return results;
  }
}
