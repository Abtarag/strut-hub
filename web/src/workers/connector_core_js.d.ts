declare module '*/connector_core_js.js' {
  export const memory: { buffer: ArrayBuffer };
  export function ffi_alloc(len: number): number;
  export function ffi_free(ptr: number, len: number): void;
  export function ffi_last_len(): number;
  export function ffi_last_is_err(): number;
  export function ffi_get_sample_stl(namePtr: number, nameLen: number): number;
  export function ffi_analyze_mesh(
    bytesPtr: number,
    bytesLen: number,
    fnamePtr: number,
    fnameLen: number,
    prepPtr: number,
    prepLen: number,
  ): number;
  export function ffi_solve_frame(
    graphPtr: number,
    graphLen: number,
    paramsPtr: number,
    paramsLen: number,
  ): number;
  export function ffi_generate_connector_stl(
    connPtr: number,
    connLen: number,
    paramsPtr: number,
    paramsLen: number,
  ): number;
  export function ffi_generate_fit_gauge_stl(paramsPtr: number, paramsLen: number): number;
}
