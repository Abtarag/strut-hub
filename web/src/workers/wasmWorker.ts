import {
  analyze_mesh,
  generate_connector_stl,
  generate_fit_gauge_stl,
  get_sample_stl,
  initSync,
  solve_frame_json,
} from '../wasm-pkg/connector_core.js';

let isInitialized = false;

export type WorkerRequest =
  | { id: number; type: 'init'; wasmBytes: Uint8Array }
  | { id: number; type: 'sample'; name: string }
  | { id: number; type: 'analyze'; bytes: Uint8Array; filename: string; prepJson: string }
  | { id: number; type: 'solve'; graphJson: string; paramsJson: string }
  | { id: number; type: 'connector'; connectorJson: string; paramsJson: string }
  | { id: number; type: 'fitGauge'; paramsJson: string };

export type WorkerResponse =
  | { id: number; ok: true; data: string | Uint8Array }
  | { id: number; ok: false; error: string };

self.onmessage = (ev: MessageEvent<WorkerRequest>) => {
  const req = ev.data;
  try {
    if (req.type === 'init') {
      if (!isInitialized) {
        initSync({ module: req.wasmBytes });
        isInitialized = true;
      }
      const resp: WorkerResponse = { id: req.id, ok: true, data: 'ready' };
      (self as unknown as Worker).postMessage(resp);
      return;
    }

    if (!isInitialized) {
      throw new Error('WASM worker called before init.');
    }

    let data: string | Uint8Array;
    switch (req.type) {
      case 'sample':
        data = get_sample_stl(req.name);
        break;
      case 'analyze':
        data = analyze_mesh(req.bytes, req.filename, req.prepJson);
        break;
      case 'solve':
        data = solve_frame_json(req.graphJson, req.paramsJson);
        break;
      case 'connector':
        data = generate_connector_stl(req.connectorJson, req.paramsJson);
        break;
      case 'fitGauge':
        data = generate_fit_gauge_stl(req.paramsJson);
        break;
    }

    const resp: WorkerResponse = { id: req.id, ok: true, data };
    if (data instanceof Uint8Array) {
      (self as unknown as Worker).postMessage(resp, [data.buffer]);
    } else {
      (self as unknown as Worker).postMessage(resp);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const resp: WorkerResponse = { id: req.id, ok: false, error: message };
    (self as unknown as Worker).postMessage(resp);
  }
};
