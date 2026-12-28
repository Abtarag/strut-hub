# StrutHub — 3D Frame & Printable Connector Generator

Convert low-poly (or high-poly, via built-in QEM simplification) `.stl` and `.obj` 3D models into full-scale buildable tubular frames made of **off-the-shelf pipes or wooden dowels** joined by **3D-printed female-socket connectors**.

Powered 100% locally in your browser by **Rust compiled to WebAssembly** and **Three.js** — zero backend servers required, deployable directly to GitHub Pages or runnable offline locally.

## Key Features (Milestone 1)

- **Rust WASM Geometry & SDF Solid Engine (`crates/connector-core`)**:
  - Binary/ASCII `.stl` and `.obj` parsing (including wireframe `l` edges), vertex welding, coplanar face-diagonal merging, Garland–Heckbert QEM mesh decimation, and short-edge collapse.
  - Exact acute-angle pipe-stop offset solver (`d = (R_bore + t_sep/2) / tan(θ/2)`) with compensated tube cut lengths (`L_cut = L_uv - d_u - d_v`).
  - Feasibility diagnostics: negative/overlapping cut lengths, sleeve collisions, extreme acute angles, printer bed overflow, mid-span non-adjacent strut proximity, and Maxwell rigidity checks.
  - Smoothly filleted female-socket hubs (`smin` polynomial smooth-union), 45° mouth lead-in chamfers, auto-orientation for 3D printing, optional flat print-bed pad, and optional transverse bolt/screw holes.
  - **Printable Debossed Labels**: 45° V-groove engravings placed on the outward, least-obstructed face of every branch (`C3-1` on Branch 1 with optional tactile ring; `2`, `3`, `4`… on remaining branches), cross-referenced to every cut strut (`C3.3 ↔ C8.2`).
  - **5-Socket Fit-Test Calibration Strip** (`-0.1, 0.0, +0.15, +0.30, +0.45 mm`) to dial in pipe press-fit clearance on your printer before printing full sets.
- **Self-Contained Web Workbench (`web/`)**:
  - Standard multi-core Web Worker pool (works on GitHub Pages with no `COOP`/`COEP` headers required).
  - Dual Three.js viewports: full-scale interactive Assembly Viewer + real-time 3D Print-Bed Connector Inspector rendering the exact generated binary STL.
  - Grouped Cut List, 1D Stock Pipe Cutting Optimizer (First-Fit Decreasing with saw kerf), Printable HTML/PDF Guide, CSV export, and full `.zip` fabrication package export.

## Local Development

### Prerequisites
- Rust toolchain with `wasm32-unknown-unknown` target (`rustup target add wasm32-unknown-unknown`)
- `wasm-pack` (`cargo install wasm-pack`)
- Node.js 20+

### Build WASM & Run Locally
```bash
# 1. Run Rust unit tests
cargo test --release

# 2. Build Rust -> WebAssembly package into web/src/wasm-pkg
wasm-pack build crates/connector-core --target web --release --out-dir ../../web/src/wasm-pkg

# 3. Install frontend dependencies and start dev server
cd web
npm install
npm run dev
```

### Static Production Build (GitHub Pages / Local Static Server)
```bash
cd web
npm run build
# Static site is output to web/dist/
```
