import * as core from '../wasm-pkg/connector_core_js.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8');

function allocBytes(bytes: Uint8Array): [number, number] {
  const len = bytes.length;
  const ptr = core.ffi_alloc(len) >>> 0;
  new Uint8Array(core.memory.buffer, ptr, len).set(bytes);
  return [ptr, len];
}

function allocStr(s: string): [number, number] {
  return allocBytes(encoder.encode(s));
}

function readAndFreeResult(ptr: number): Uint8Array {
  const uptr = ptr >>> 0;
  const len = core.ffi_last_len() >>> 0;
  const isErr = core.ffi_last_is_err() !== 0;
  const copy = new Uint8Array(core.memory.buffer, uptr, len).slice();
  core.ffi_free(uptr, len);
  if (isErr) {
    throw new Error(decoder.decode(copy));
  }
  return copy;
}

export function jsGetSampleStl(name: string): Uint8Array {
  const [p0, l0] = allocStr(name);
  try {
    return readAndFreeResult(core.ffi_get_sample_stl(p0, l0));
  } finally {
    core.ffi_free(p0, l0);
  }
}

export function jsAnalyzeMesh(bytes: Uint8Array, filename: string, prepJson: string): string {
  const [p0, l0] = allocBytes(bytes);
  const [p1, l1] = allocStr(filename);
  const [p2, l2] = allocStr(prepJson);
  try {
    const out = readAndFreeResult(core.ffi_analyze_mesh(p0, l0, p1, l1, p2, l2));
    return decoder.decode(out);
  } finally {
    core.ffi_free(p2, l2);
    core.ffi_free(p1, l1);
    core.ffi_free(p0, l0);
  }
}

export function jsSolveFrame(graphJson: string, paramsJson: string): string {
  const [p0, l0] = allocStr(graphJson);
  const [p1, l1] = allocStr(paramsJson);
  try {
    const out = readAndFreeResult(core.ffi_solve_frame(p0, l0, p1, l1));
    return decoder.decode(out);
  } finally {
    core.ffi_free(p1, l1);
    core.ffi_free(p0, l0);
  }
}

export function jsGenerateConnectorStl(connectorJson: string, paramsJson: string): Uint8Array {
  // Use a slightly coarser adaptive voxel floor in pure-JS CSP mode so preview meshing stays snappy (~1.5-2s)
  let tunedParams = paramsJson;
  try {
    const parsed = JSON.parse(paramsJson);
    if (!parsed.voxel_size_mm || parsed.voxel_size_mm <= 0) {
      parsed.voxel_size_mm = 0.78;
      tunedParams = JSON.stringify(parsed);
    }
  } catch {
    // keep original
  }
  const [p0, l0] = allocStr(connectorJson);
  const [p1, l1] = allocStr(tunedParams);
  try {
    return readAndFreeResult(core.ffi_generate_connector_stl(p0, l0, p1, l1));
  } finally {
    core.ffi_free(p1, l1);
    core.ffi_free(p0, l0);
  }
}

export function jsGenerateFitGaugeStl(paramsJson: string): Uint8Array {
  let tunedParams = paramsJson;
  try {
    const parsed = JSON.parse(paramsJson);
    if (!parsed.voxel_size_mm || parsed.voxel_size_mm <= 0) {
      parsed.voxel_size_mm = 0.65;
      tunedParams = JSON.stringify(parsed);
    }
  } catch {
    // keep original
  }
  const [p0, l0] = allocStr(tunedParams);
  try {
    return readAndFreeResult(core.ffi_generate_fit_gauge_stl(p0, l0));
  } finally {
    core.ffi_free(p0, l0);
  }
}
