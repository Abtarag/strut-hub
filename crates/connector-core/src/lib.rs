pub mod math;
pub mod mesh;
pub mod solid;
pub mod solver;

use crate::mesh::decimate::simplify_mesh;
use crate::mesh::graph::{build_prepared_graph, weld_mesh, MeshPrepParams, PreparedGraph};
use crate::mesh::io::{generate_sample_stl, parse_mesh, write_binary_stl};
use crate::solid::mesher::{choose_voxel_size, extract_surface_nets};
use crate::solid::sdf::{ConnectorSdf, FitGaugeSdf};
use crate::solver::{solve_frame, ConnectorSpec, FrameParams};

fn analyze_mesh_inner(bytes: &[u8], filename: &str, prep_json: &str) -> Result<String, String> {
    let prep: MeshPrepParams = if prep_json.trim().is_empty() {
        MeshPrepParams::default()
    } else {
        serde_json::from_str(prep_json).map_err(|e| format!("Invalid prep params: {e}"))?
    };

    let raw = parse_mesh(bytes, filename)?;
    let raw_v = raw.vertices.len();
    let raw_t = raw.triangles.len();

    let (welded_v, welded_t, explicit_e) = weld_mesh(&raw);
    let (final_v, final_t) = if prep.target_triangles > 0 || prep.min_edge_ratio > 0.0 {
        simplify_mesh(&welded_v, &welded_t, prep.target_triangles, prep.min_edge_ratio)
    } else {
        (welded_v, welded_t)
    };

    let graph = build_prepared_graph(
        raw_v,
        raw_t,
        final_v,
        final_t,
        explicit_e,
        prep.coplanar_angle_deg,
    );

    serde_json::to_string(&graph).map_err(|e| format!("Serialization error: {e}"))
}

fn solve_frame_inner(graph_json: &str, params_json: &str) -> Result<String, String> {
    let graph: PreparedGraph =
        serde_json::from_str(graph_json).map_err(|e| format!("Invalid graph JSON: {e}"))?;
    let params: FrameParams = if params_json.trim().is_empty() {
        FrameParams::default()
    } else {
        serde_json::from_str(params_json).map_err(|e| format!("Invalid frame params: {e}"))?
    };

    let solved = solve_frame(&graph, &params)?;
    serde_json::to_string(&solved).map_err(|e| format!("Serialization error: {e}"))
}

fn generate_connector_stl_inner(connector_json: &str, params_json: &str) -> Result<Vec<u8>, String> {
    let spec: ConnectorSpec =
        serde_json::from_str(connector_json).map_err(|e| format!("Invalid connector JSON: {e}"))?;
    let params: FrameParams =
        serde_json::from_str(params_json).map_err(|e| format!("Invalid frame params: {e}"))?;

    let sdf = ConnectorSdf::from_spec(&spec, &params);
    let voxel = choose_voxel_size(&sdf, params.voxel_size_mm);
    let mesh = extract_surface_nets(&sdf, voxel);

    if mesh.triangles.is_empty() {
        return Err("Failed to extract connector surface mesh.".to_string());
    }

    Ok(write_binary_stl(&spec.id, &mesh.vertices, &mesh.triangles))
}

fn generate_fit_gauge_stl_inner(params_json: &str) -> Result<Vec<u8>, String> {
    let params: FrameParams =
        serde_json::from_str(params_json).map_err(|e| format!("Invalid frame params: {e}"))?;

    let sdf = FitGaugeSdf::new(&params);
    let voxel = if params.voxel_size_mm > 0.15 {
        params.voxel_size_mm.clamp(0.25, 0.55)
    } else {
        0.40
    };
    let mesh = extract_surface_nets(&sdf, voxel);
    if mesh.triangles.is_empty() {
        return Err("Failed to extract fit-test gauge mesh.".to_string());
    }

    Ok(write_binary_stl("Fit-Test-Gauge", &mesh.vertices, &mesh.triangles))
}

#[cfg(feature = "wasm-bindgen")]
mod wasm_api {
    use super::*;
    use wasm_bindgen::prelude::*;

    /// Parse an STL or OBJ file, weld vertices, optionally simplify via QEM & short-edge collapse,
    /// and merge coplanar faces to produce a clean strut graph JSON.
    #[wasm_bindgen]
    pub fn analyze_mesh(bytes: &[u8], filename: &str, prep_json: &str) -> Result<String, JsValue> {
        analyze_mesh_inner(bytes, filename, prep_json).map_err(|e| JsValue::from_str(&e))
    }

    /// Generate a built-in sample STL ("icosahedron", "geodesic_dome", "cube", "pyramid", "octahedron", "faceted_vase").
    #[wasm_bindgen]
    pub fn get_sample_stl(name: &str) -> Result<Vec<u8>, JsValue> {
        generate_sample_stl(name).map_err(|e| JsValue::from_str(&e))
    }

    /// Solve connector offsets, compensated cut lengths, collision diagnostics, canonical C{id}/branch labels,
    /// cut-length groups, and 1D stock pipe plan.
    #[wasm_bindgen]
    pub fn solve_frame_json(graph_json: &str, params_json: &str) -> Result<String, JsValue> {
        solve_frame_inner(graph_json, params_json).map_err(|e| JsValue::from_str(&e))
    }

    /// Generate a watertight, auto-oriented, smoothly filleted, debossed-labeled binary STL for a single connector.
    #[wasm_bindgen]
    pub fn generate_connector_stl(connector_json: &str, params_json: &str) -> Result<Vec<u8>, JsValue> {
        generate_connector_stl_inner(connector_json, params_json).map_err(|e| JsValue::from_str(&e))
    }

    /// Generate a 5-socket Fit-Test Calibration Strip binary STL (`-0.1, 0.0, +0.15, +0.30, +0.45 mm`).
    #[wasm_bindgen]
    pub fn generate_fit_gauge_stl(params_json: &str) -> Result<Vec<u8>, JsValue> {
        generate_fit_gauge_stl_inner(params_json).map_err(|e| JsValue::from_str(&e))
    }
}

#[cfg(feature = "wasm-bindgen")]
pub use wasm_api::*;

/// Raw linear-memory C-ABI exports compiled without `wasm-bindgen` for Binaryen `wasm2js`,
/// providing a 100% pure-JS fallback in strict-CSP environments that block WebAssembly.Module.
#[cfg(not(feature = "wasm-bindgen"))]
mod raw_ffi {
    use super::*;
    use std::sync::atomic::{AtomicU32, AtomicUsize, Ordering};

    static LAST_LEN: AtomicUsize = AtomicUsize::new(0);
    static LAST_IS_ERR: AtomicU32 = AtomicU32::new(0);

    #[no_mangle]
    pub extern "C" fn ffi_alloc(len: usize) -> *mut u8 {
        let mut buf = Vec::<u8>::with_capacity(len.max(1));
        let ptr = buf.as_mut_ptr();
        std::mem::forget(buf);
        ptr
    }

    #[no_mangle]
    pub unsafe extern "C" fn ffi_free(ptr: *mut u8, len: usize) {
        if !ptr.is_null() {
            let cap = len.max(1);
            let _ = Vec::from_raw_parts(ptr, 0, cap);
        }
    }

    #[no_mangle]
    pub extern "C" fn ffi_last_len() -> usize {
        LAST_LEN.load(Ordering::Relaxed)
    }

    #[no_mangle]
    pub extern "C" fn ffi_last_is_err() -> u32 {
        LAST_IS_ERR.load(Ordering::Relaxed)
    }

    fn return_result(res: Result<Vec<u8>, String>) -> *mut u8 {
        let (mut bytes, is_err) = match res {
            Ok(b) => (b, 0u32),
            Err(msg) => (msg.into_bytes(), 1u32),
        };
        bytes.shrink_to_fit();
        let len = bytes.len();
        let ptr = bytes.as_mut_ptr();
        std::mem::forget(bytes);
        LAST_LEN.store(len, Ordering::Relaxed);
        LAST_IS_ERR.store(is_err, Ordering::Relaxed);
        ptr
    }

    unsafe fn slice_from(ptr: *const u8, len: usize) -> &'static [u8] {
        if ptr.is_null() || len == 0 {
            &[]
        } else {
            std::slice::from_raw_parts(ptr, len)
        }
    }

    unsafe fn str_from(ptr: *const u8, len: usize) -> String {
        String::from_utf8_lossy(slice_from(ptr, len)).into_owned()
    }

    #[no_mangle]
    pub unsafe extern "C" fn ffi_get_sample_stl(name_ptr: *const u8, name_len: usize) -> *mut u8 {
        let name = str_from(name_ptr, name_len);
        return_result(generate_sample_stl(&name))
    }

    #[no_mangle]
    pub unsafe extern "C" fn ffi_analyze_mesh(
        bytes_ptr: *const u8,
        bytes_len: usize,
        fname_ptr: *const u8,
        fname_len: usize,
        prep_ptr: *const u8,
        prep_len: usize,
    ) -> *mut u8 {
        let bytes = slice_from(bytes_ptr, bytes_len);
        let fname = str_from(fname_ptr, fname_len);
        let prep = str_from(prep_ptr, prep_len);
        return_result(analyze_mesh_inner(bytes, &fname, &prep).map(|s| s.into_bytes()))
    }

    #[no_mangle]
    pub unsafe extern "C" fn ffi_solve_frame(
        graph_ptr: *const u8,
        graph_len: usize,
        params_ptr: *const u8,
        params_len: usize,
    ) -> *mut u8 {
        let graph = str_from(graph_ptr, graph_len);
        let params = str_from(params_ptr, params_len);
        return_result(solve_frame_inner(&graph, &params).map(|s| s.into_bytes()))
    }

    #[no_mangle]
    pub unsafe extern "C" fn ffi_generate_connector_stl(
        conn_ptr: *const u8,
        conn_len: usize,
        params_ptr: *const u8,
        params_len: usize,
    ) -> *mut u8 {
        let conn = str_from(conn_ptr, conn_len);
        let params = str_from(params_ptr, params_len);
        return_result(generate_connector_stl_inner(&conn, &params))
    }

    #[no_mangle]
    pub unsafe extern "C" fn ffi_generate_fit_gauge_stl(
        params_ptr: *const u8,
        params_len: usize,
    ) -> *mut u8 {
        let params = str_from(params_ptr, params_len);
        return_result(generate_fit_gauge_stl_inner(&params))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rustc_hash::FxHashMap;

    #[test]
    fn test_cube_coplanar_merge_and_cut_lengths() {
        let stl = generate_sample_stl("cube").unwrap();
        let raw = parse_mesh(&stl, "cube.stl").unwrap();
        let (wv, wt, ee) = weld_mesh(&raw);
        let graph = build_prepared_graph(raw.vertices.len(), raw.triangles.len(), wv, wt, ee, 2.0);
        assert_eq!(graph.stats.active_vertices, 8);
        assert_eq!(graph.stats.active_edges, 12);
        assert_eq!(graph.stats.dropped_coplanar_edges, 6);

        let params = FrameParams {
            target_size_mm: 1000.0,
            pipe_od_mm: 20.0,
            fit_clearance_mm: 0.4,
            wall_thickness_mm: 3.0,
            engagement_depth_mm: 25.0,
            extra_clearance_mm: 0.0,
            ..FrameParams::default()
        };
        let solved = solve_frame(&graph, &params).unwrap();
        assert_eq!(solved.connectors.len(), 8);
        assert_eq!(solved.edges.len(), 12);
        for e in &solved.edges {
            assert!((e.raw_length_mm - 1000.0).abs() < 0.1);
            assert!(e.cut_length_mm < 980.0 && e.cut_length_mm > 950.0);
            assert!((e.cut_length_mm - (e.raw_length_mm - e.from_offset_mm - e.to_offset_mm)).abs() < 0.05);
            assert_eq!(e.status, "ok");
        }
        for c in &solved.connectors {
            assert_eq!(c.branches[0].label_text, format!("{}-1", c.id));
            assert_eq!(c.branches[1].label_text, "2");
            assert_eq!(c.branches[2].label_text, "3");
        }
    }

    #[test]
    fn test_connector_sdf_watertight_manifold_and_positive_volume() {
        let stl = generate_sample_stl("icosahedron").unwrap();
        let raw = parse_mesh(&stl, "ico.stl").unwrap();
        let (wv, wt, ee) = weld_mesh(&raw);
        let graph = build_prepared_graph(raw.vertices.len(), raw.triangles.len(), wv, wt, ee, 1.0);
        let params = FrameParams {
            target_size_mm: 1200.0,
            voxel_size_mm: 0.65,
            ..FrameParams::default()
        };
        let solved = solve_frame(&graph, &params).unwrap();
        let sdf = ConnectorSdf::from_spec(&solved.connectors[0], &params);
        let mesh = extract_surface_nets(&sdf, 0.65);

        assert!(mesh.triangles.len() > 2000, "Expected rich connector mesh, got {}", mesh.triangles.len());

        let mut edge_counts: FxHashMap<(u32, u32), i32> = FxHashMap::default();
        let mut signed_vol = 0.0_f64;
        for &[a, b, c] in &mesh.triangles {
            *edge_counts.entry((a, b)).or_insert(0) += 1;
            *edge_counts.entry((b, c)).or_insert(0) += 1;
            *edge_counts.entry((c, a)).or_insert(0) += 1;

            let va = mesh.vertices[a as usize];
            let vb = mesh.vertices[b as usize];
            let vc = mesh.vertices[c as usize];
            signed_vol += va.dot(vb.cross(vc)) as f64 / 6.0;
        }

        let mut unpaired_boundary = 0usize;
        let mut saddle_pinches = 0usize;
        for (&(u, v), &cnt) in &edge_counts {
            let opp = edge_counts.get(&(v, u)).copied().unwrap_or(0);
            if cnt != opp {
                unpaired_boundary += 1;
            }
            if cnt > 1 {
                saddle_pinches += 1;
            }
        }
        assert_eq!(
            unpaired_boundary, 0,
            "Mesh must be 100% closed & consistently oriented with zero boundary holes!"
        );
        assert!(
            saddle_pinches < 256,
            "Unexpectedly high saddle pinches: {}",
            saddle_pinches
        );
        assert!(signed_vol > 1000.0, "Outward winding volume must be positive, got {}", signed_vol);
    }

    #[test]
    fn test_qem_decimation_reduces_triangles() {
        let stl = generate_sample_stl("geodesic_dome").unwrap();
        let raw = parse_mesh(&stl, "dome.stl").unwrap();
        let (wv, wt, _ee) = weld_mesh(&raw);
        assert!(wt.len() > 30);
        let (_sv, st) = simplify_mesh(&wv, &wt, 16, 0.0);
        assert!(st.len() <= 16 && st.len() >= 4, "Decimated to {} tris", st.len());
    }

    #[test]
    fn test_symmetry_icosahedron_and_chiral_mirrors() {
        // 1. All 12 vertices of an icosahedron are congruent under SO(3) -> 1 template!
        let stl = generate_sample_stl("icosahedron").unwrap();
        let raw = parse_mesh(&stl, "ico.stl").unwrap();
        let (wv, wt, ee) = weld_mesh(&raw);
        let graph = build_prepared_graph(raw.vertices.len(), raw.triangles.len(), wv, wt, ee, 1.0);
        let params = FrameParams {
            template_mode: true,
            ..FrameParams::default()
        };
        let solved = solve_frame(&graph, &params).unwrap();
        assert_eq!(solved.summary.unique_template_count, 1);
        assert_eq!(solved.template_groups[0].template_id, "T1");
        assert_eq!(solved.template_groups[0].count, 12);
        assert_eq!(solved.connectors[0].branches[0].label_text, "T1-1");

        // 2. Chiral mirror connectors must NOT be merged into the same template (labeled T1L & T1R)
        use crate::math::Vec3;
        use crate::solver::symmetry::analyze_symmetry;
        use crate::solver::BranchSpec;
        let make_conn = |idx: usize, dirs: [Vec3; 3]| ConnectorSpec {
            index: idx,
            id: format!("C{}", idx + 1),
            template_id: String::new(),
            template_count: 1,
            is_template_canonical: true,
            chirality: "achiral".to_string(),
            print_id: format!("C{}", idx + 1),
            position: [0.0; 3],
            outward_normal: [0.0, 0.0, 1.0],
            bridge_nodes: vec![[0.0; 3]],
            bridge_segments: Vec::new(),
            source_vertex_indices: vec![idx],
            branches: dirs
                .iter()
                .enumerate()
                .map(|(bi, &d)| BranchSpec {
                    branch_index: bi + 1,
                    edge_index: bi,
                    target_connector_id: "C9".to_string(),
                    target_branch_index: 1,
                    origin_offset: [0.0; 3],
                    dir: d.normalize().to_array(),
                    label_dir: [0.0, 0.0, 1.0],
                    stop_offset_mm: 15.0 + bi as f32 * 2.0,
                    sleeve_tip_mm: 40.0 + bi as f32 * 2.0,
                    min_sibling_angle_deg: 50.0,
                    is_closing_socket: false,
                    label_text: String::new(),
                })
                .collect(),
            min_angle_deg: 50.0,
            max_radius_mm: 45.0,
            approx_span_mm: 80.0,
            status: "ok".to_string(),
        };
        let d0 = Vec3::new(1.0, 0.0, 0.2);
        let d1 = Vec3::new(0.2, 1.0, 0.3);
        let d2 = Vec3::new(-0.3, -0.2, 1.0);
        let m0 = Vec3::new(d0.x, -d0.y, d0.z);
        let m1 = Vec3::new(d1.x, -d1.y, d1.z);
        let m2 = Vec3::new(d2.x, -d2.y, d2.z);

        let res = analyze_symmetry(&[make_conn(0, [d0, d1, d2]), make_conn(1, [m0, m1, m2])]);
        assert_eq!(res[0].template_id, "T1L");
        assert_eq!(res[1].template_id, "T1R");
        assert_eq!(res[0].chirality, "L");
        assert_eq!(res[1].chirality, "R");
    }

    #[test]
    fn test_crush_ribs_protrude_inward_and_stay_watertight() {
        let stl = generate_sample_stl("cube").unwrap();
        let raw = parse_mesh(&stl, "cube.stl").unwrap();
        let (wv, wt, ee) = weld_mesh(&raw);
        let graph = build_prepared_graph(raw.vertices.len(), raw.triangles.len(), wv, wt, ee, 2.0);
        let params = FrameParams {
            target_size_mm: 1000.0,
            pipe_od_mm: 21.34,
            fit_clearance_mm: 0.30,
            crush_rib_count: 4,
            crush_rib_height_mm: 0.40,
            voxel_size_mm: 0.60,
            ..FrameParams::default()
        };
        let solved = solve_frame(&graph, &params).unwrap();
        let sdf = ConnectorSdf::from_spec(&solved.connectors[0], &params);
        let br = &sdf.branches[0];
        let mid_z = br.stop_offset + 12.0;
        let target_r = (params.pipe_od_mm + params.fit_clearance_mm) * 0.5;
        let ang_crest = std::f32::consts::FRAC_PI_4;
        let p_crest = br.dir * mid_z
            + (br.label_dir * ang_crest.cos() + br.label_up * ang_crest.sin()) * (target_r + 0.15);
        let p_valley = br.dir * mid_z + br.label_dir * (target_r + 0.15);
        assert!(sdf.eval(p_crest) < 0.0, "Crush rib crest should protrude inward as solid");
        assert!(sdf.eval(p_valley) > 0.0, "Relieved bore valley between ribs should remain open air");

        let mesh = extract_surface_nets(&sdf, 0.60);
        let mut edge_counts: FxHashMap<(u32, u32), i32> = FxHashMap::default();
        for &[a, b, c] in &mesh.triangles {
            *edge_counts.entry((a, b)).or_insert(0) += 1;
            *edge_counts.entry((b, c)).or_insert(0) += 1;
            *edge_counts.entry((c, a)).or_insert(0) += 1;
        }
        let holes = edge_counts
            .iter()
            .filter(|(&(u, v), &cnt)| edge_counts.get(&(v, u)).copied().unwrap_or(0) != cnt)
            .count();
        assert_eq!(holes, 0, "Crush-ribbed connector must be strictly watertight");
    }

    #[test]
    fn test_milestone3_square_male_closing_and_stability() {
        let stl = generate_sample_stl("pyramid").unwrap();
        let raw = parse_mesh(&stl, "pyramid.stl").unwrap();
        let (wv, wt, ee) = weld_mesh(&raw);
        let graph = build_prepared_graph(raw.vertices.len(), raw.triangles.len(), wv, wt, ee, 2.0);

        // 1. Square tubing + Open-C closing sockets + CoM stability
        let sq_params = FrameParams {
            target_size_mm: 1200.0,
            pipe_od_mm: 20.0,
            tube_profile: "square".to_string(),
            enable_closing_sockets: true,
            voxel_size_mm: 0.70,
            ..FrameParams::default()
        };
        let solved_sq = solve_frame(&graph, &sq_params).unwrap();
        assert_eq!(solved_sq.assembly_steps.len(), 8);
        assert!(solved_sq.summary.closing_socket_edge_count >= 1, "Expected closing sockets");
        assert!(solved_sq.stability.is_stable, "Pyramid must be stable");
        assert_eq!(solved_sq.stability.ground_contact_count, 4);
        assert!(solved_sq.stability.stability_margin_mm > 200.0);

        // Verify square + open-C closing socket mesh is strictly watertight
        let closing_conn = solved_sq
            .connectors
            .iter()
            .find(|c| c.branches.iter().any(|b| b.is_closing_socket))
            .unwrap();
        let mesh_sq = extract_surface_nets(&ConnectorSdf::from_spec(closing_conn, &sq_params), 0.70);
        assert!(mesh_sq.triangles.len() > 2000);
        let mut ec: FxHashMap<(u32, u32), i32> = FxHashMap::default();
        for &[a, b, c] in &mesh_sq.triangles {
            *ec.entry((a, b)).or_insert(0) += 1;
            *ec.entry((b, c)).or_insert(0) += 1;
            *ec.entry((c, a)).or_insert(0) += 1;
        }
        assert_eq!(
            ec.iter().filter(|(&(u, v), &cnt)| ec.get(&(v, u)).copied().unwrap_or(0) != cnt).count(),
            0
        );

        // 2. Male Plug mode watertightness
        let male_params = FrameParams {
            target_size_mm: 1200.0,
            pipe_od_mm: 21.34,
            pipe_id_mm: 15.80,
            joint_style: "male_plug".to_string(),
            voxel_size_mm: 0.70,
            ..FrameParams::default()
        };
        let solved_m = solve_frame(&graph, &male_params).unwrap();
        let mesh_m = extract_surface_nets(&ConnectorSdf::from_spec(&solved_m.connectors[0], &male_params), 0.70);
        assert!(mesh_m.triangles.len() > 1500);
        ec.clear();
        for &[a, b, c] in &mesh_m.triangles {
            *ec.entry((a, b)).or_insert(0) += 1;
            *ec.entry((b, c)).or_insert(0) += 1;
            *ec.entry((c, a)).or_insert(0) += 1;
        }
        assert_eq!(
            ec.iter().filter(|(&(u, v), &cnt)| ec.get(&(v, u)).copied().unwrap_or(0) != cnt).count(),
            0
        );
    }

    #[test]
    fn test_merged_bridge_connectors_resolve_short_edge_collisions() {
        // Create a wedge with one intentionally short colliding top ridge edge (45 mm on a 1000 mm frame)
        let verts = vec![
            crate::math::Vec3::new(-0.5, -0.5, 0.0),
            crate::math::Vec3::new(0.5, -0.5, 0.0),
            crate::math::Vec3::new(0.5, 0.5, 0.0),
            crate::math::Vec3::new(-0.5, 0.5, 0.0),
            crate::math::Vec3::new(-0.025, 0.0, 0.8),
            crate::math::Vec3::new(0.025, 0.0, 0.8),
        ];
        let tris = vec![
            [0, 1, 4], [1, 5, 4], [1, 2, 5], [2, 3, 5], [3, 4, 5], [3, 0, 4],
            [0, 2, 1], [0, 3, 2],
        ];
        let graph = build_prepared_graph(verts.len(), tris.len(), verts, tris, Vec::new(), 2.0);
        let base_params = FrameParams {
            target_size_mm: 1000.0,
            merge_short_edges: false,
            ..FrameParams::default()
        };
        let without_merge = solve_frame(&graph, &base_params).unwrap();
        assert!(without_merge.summary.error_count > 0, "Short 50mm ridge should trigger collision error");

        let merge_params = FrameParams {
            target_size_mm: 1000.0,
            merge_short_edges: true,
            voxel_size_mm: 0.75,
            ..FrameParams::default()
        };
        let with_merge = solve_frame(&graph, &merge_params).unwrap();
        assert_eq!(with_merge.summary.error_count, 0, "Bridge merge should eliminate short-edge collision!");
        assert_eq!(with_merge.summary.merged_bridge_count, 1);

        let bridge = with_merge.connectors.iter().find(|c| c.bridge_nodes.len() == 2).unwrap();
        let mesh = extract_surface_nets(&ConnectorSdf::from_spec(bridge, &merge_params), 0.75);
        assert!(mesh.triangles.len() > 2000);
    }

    #[test]
    fn test_male_plug_branches_never_sliced_by_branch1_ring_or_cutters() {
        for sample in ["pyramid", "icosahedron"] {
            let stl = generate_sample_stl(sample).unwrap();
            let raw = parse_mesh(&stl, "sample.stl").unwrap();
            let (wv, wt, ee) = weld_mesh(&raw);
            let graph = build_prepared_graph(raw.vertices.len(), raw.triangles.len(), wv, wt, ee, 1.5);

            for profile in ["round", "square"] {
                let params = FrameParams {
                    target_size_mm: 1200.0,
                    pipe_od_mm: 21.34,
                    pipe_id_mm: 15.80,
                    joint_style: "male_plug".to_string(),
                    tube_profile: profile.to_string(),
                    enable_branch1_ring: true,
                    enable_labels: true,
                    enable_flat_base: false,
                    crush_rib_count: 4,
                    ..FrameParams::default()
                };
                let solved = solve_frame(&graph, &params).unwrap();
                for conn in &solved.connectors {
                    let sdf = ConnectorSdf::from_spec(conn, &params);
                    for br in &sdf.branches {
                        let mut z = 1.0_f32;
                        while z <= br.sleeve_tip - 1.5 {
                            let pt = br.origin + br.dir * z;
                            let val = sdf.eval(pt);
                            assert!(
                                val < -0.5,
                                "Sample {} ({}) connector {} branch {} was sliced at z={:.1} (sdf={:.3})!",
                                sample,
                                profile,
                                conn.id,
                                br.branch_index,
                                z,
                                val
                            );
                            z += 0.5;
                        }
                        // Also verify collar rim around 360 deg has ZERO notch/slice carved into it!
                        let rim_z = br.stop_offset - 2.0;
                        if rim_z > 2.0 {
                            for k in 0..8 {
                                let ang = (k as f32) * std::f32::consts::FRAC_PI_4;
                                let radial = br.label_dir * ang.cos() + br.label_up * ang.sin();
                                let rim_pt = br.origin + br.dir * rim_z + radial * (sdf.outer_radius - 1.2);
                                assert!(
                                    sdf.eval(rim_pt) < -0.2,
                                    "Sample {} ({}) {} branch {} collar rim notched at ang {}!",
                                    sample,
                                    profile,
                                    conn.id,
                                    br.branch_index,
                                    k * 45
                                );
                            }
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn test_square_tube_both_ends_aligned_and_watertight() {
        let stl = generate_sample_stl("icosahedron").unwrap();
        let raw = parse_mesh(&stl, "ico.stl").unwrap();
        let (wv, wt, ee) = weld_mesh(&raw);
        let graph = build_prepared_graph(raw.vertices.len(), raw.triangles.len(), wv, wt, ee, 1.0);
        let params = FrameParams {
            target_size_mm: 1200.0,
            pipe_od_mm: 20.0,
            tube_profile: "square".to_string(),
            enable_closing_sockets: true,
            enable_branch1_ring: true,
            enable_labels: true,
            crush_rib_count: 4,
            voxel_size_mm: 0.70,
            ..FrameParams::default()
        };
        let solved = solve_frame(&graph, &params).unwrap();

        for edge in &solved.edges {
            let en = crate::math::Vec3::from_array(edge.edge_normal);
            assert!(en.length() > 0.99, "edge_normal must be unit vector");

            let ca = &solved.connectors[edge.from_connector_idx];
            let cb = &solved.connectors[edge.to_connector_idx];
            let ba = ca.branches.iter().find(|b| b.edge_index == edge.index).unwrap();
            let bb = cb.branches.iter().find(|b| b.edge_index == edge.index).unwrap();

            let la = crate::math::Vec3::from_array(ba.label_dir);
            let lb = crate::math::Vec3::from_array(bb.label_dir);
            let da = la.dot(en).abs();
            let db = lb.dot(en).abs();
            assert!(
                da < 1e-3 || (da - 1.0).abs() < 1e-3,
                "Edge {} from-socket square orientation not aligned to edge_normal (dot={})",
                edge.id,
                da
            );
            assert!(
                db < 1e-3 || (db - 1.0).abs() < 1e-3,
                "Edge {} to-socket square orientation not aligned to edge_normal (dot={})",
                edge.id,
                db
            );
            // Both sockets must share exact orthogonal square axes (0° or 90° relative roll)
            let rel = la.dot(lb).abs();
            assert!(
                rel < 1e-3 || (rel - 1.0).abs() < 1e-3,
                "Edge {} opposite square sockets twisted! dot={}",
                edge.id,
                rel
            );
        }

        // Check female square sleeve wall integrity & watertightness
        let sdf = ConnectorSdf::from_spec(&solved.connectors[0], &params);
        let mesh = extract_surface_nets(&sdf, 0.70);
        let mut ec: FxHashMap<(u32, u32), i32> = FxHashMap::default();
        for &[a, b, c] in &mesh.triangles {
            *ec.entry((a, b)).or_insert(0) += 1;
            *ec.entry((b, c)).or_insert(0) += 1;
            *ec.entry((c, a)).or_insert(0) += 1;
        }
        assert_eq!(
            ec.iter().filter(|(&(u, v), &cnt)| ec.get(&(v, u)).copied().unwrap_or(0) != cnt).count(),
            0,
            "Square tube connector must be strictly watertight"
        );
    }

    #[test]
    fn test_assembly_order_completes_all_existing_edges_before_new_hubs() {
        for sample in ["pyramid", "cube", "geodesic_dome", "icosahedron"] {
            let stl = generate_sample_stl(sample).unwrap();
            let raw = parse_mesh(&stl, "s.stl").unwrap();
            let (wv, wt, ee) = weld_mesh(&raw);
            let graph = build_prepared_graph(raw.vertices.len(), raw.triangles.len(), wv, wt, ee, 1.5);
            let params = FrameParams::default();
            let solved = solve_frame(&graph, &params).unwrap();

            let mut placed_v = vec![false; solved.connectors.len()];
            let mut placed_e = vec![false; solved.edges.len()];

            for step in &solved.assembly_steps {
                let e = &solved.edges[step.edge_index];
                let u = e.from_connector_idx;
                let v = e.to_connector_idx;
                let both_already_placed = placed_v[u] && placed_v[v];

                // Check whether ANY unplaced edge currently connects two already-placed hubs
                let available_between_placed = solved.edges.iter().any(|cand| {
                    !placed_e[cand.index]
                        && placed_v[cand.from_connector_idx]
                        && placed_v[cand.to_connector_idx]
                });

                if available_between_placed {
                    assert!(
                        both_already_placed,
                        "Sample {} step {}: introduced a new hub ({}->{}) while an edge between already-placed hubs was still unplaced!",
                        sample,
                        step.step,
                        e.from_connector_id,
                        e.to_connector_id
                    );
                }

                placed_e[e.index] = true;
                placed_v[u] = true;
                placed_v[v] = true;
            }
            assert!(placed_e.iter().all(|&x| x), "All edges must be placed");
        }
    }

    #[test]
    fn test_exact_branch_and_bound_stock_solver_beats_ffd_and_respects_kerf() {
        use crate::solver::stock::build_stock_plan;
        use crate::solver::SolvedEdge;

        let make_edge = |idx: usize, cut_mm: f32| SolvedEdge {
            index: idx,
            id: format!("E{}", idx + 1),
            from_connector_idx: 0,
            from_connector_id: "C1".to_string(),
            from_print_id: "C1".to_string(),
            from_branch: 1,
            to_connector_idx: 1,
            to_connector_id: "C2".to_string(),
            to_print_id: "C2".to_string(),
            to_branch: 1,
            raw_length_mm: cut_mm + 40.0,
            cut_length_mm: cut_mm,
            sleeve_gap_mm: cut_mm - 20.0,
            from_offset_mm: 20.0,
            to_offset_mm: 20.0,
            cut_group: "A".to_string(),
            assembly_step: idx + 1,
            is_closing_strut: false,
            uses_closing_socket: false,
            edge_normal: [0.0, 0.0, 1.0],
            status: "ok".to_string(),
            status_note: String::new(),
        };

        // 1. Classic hard 1D cutting-stock instance WITH saw kerf (K = 3.0 mm, S = 1000.0 mm):
        //    Both FFD and BFD require 3 pipes (packing 398+348+3=749 on Pipe 1, leaving 251 < 298).
        //    Exact Branch-and-Bound packs 2 pipes with 0.0 mm waste:
        //      Pipe 1: 398 + 298 + 298 + 2*3 = 1000.0 mm
        //      Pipe 2: 348 + 348 + 298 + 2*3 = 1000.0 mm
        let cuts_1 = [398.0, 348.0, 348.0, 298.0, 298.0, 298.0];
        let edges_1: Vec<SolvedEdge> = cuts_1
            .iter()
            .enumerate()
            .map(|(i, &l)| make_edge(i, l))
            .collect();
        let (plan_1, waste_1) = build_stock_plan(&edges_1, 1000.0, 3.0);
        assert_eq!(plan_1.len(), 2, "Exact B&B must beat FFD/BFD (3 pipes) and find 2 pipes!");
        assert!(waste_1.abs() < 0.05, "Expected 0.0 mm waste, got {}", waste_1);
        for bin in &plan_1 {
            let sum_cuts: f32 = bin.cuts_mm.iter().sum();
            let kerfs = (bin.cuts_mm.len() - 1) as f32 * 3.0;
            assert!(sum_cuts + kerfs <= 1000.05, "Pipe exceeded stock length!");
        }

        // 2. Multi-bin exact instance (6 exact pipes where FFD/BFD need 7+):
        //    3 copies of the classic triplet pattern (18 cuts, S = 1000, K = 3)
        let mut edges_2 = Vec::new();
        for rep in 0..3 {
            for (k, &l) in cuts_1.iter().enumerate() {
                edges_2.push(make_edge(rep * 6 + k, l));
            }
        }
        let (plan_2, waste_2) = build_stock_plan(&edges_2, 1000.0, 3.0);
        assert_eq!(plan_2.len(), 6, "Expected exact 6 pipes for 18-cut instance, got {}", plan_2.len());
        assert!(waste_2.abs() < 0.05, "Expected 0.0 mm total waste, got {}", waste_2);
        let placed_total: usize = plan_2.iter().map(|b| b.edge_ids.len()).sum();
        assert_eq!(placed_total, 18, "All 18 cuts must be placed exactly once");

        // 3. Oversized cut (> stock_len) handled cleanly without failing
        let edges_3 = vec![make_edge(0, 1200.0), make_edge(1, 500.0), make_edge(2, 490.0)];
        let (plan_3, _) = build_stock_plan(&edges_3, 1000.0, 3.0);
        assert_eq!(plan_3.len(), 2);
        let placed_3: usize = plan_3.iter().map(|b| b.edge_ids.len()).sum();
        assert_eq!(placed_3, 3);
    }

    #[test]
    fn test_excluding_vertices_creates_opening_and_preserves_scale() {
        let stl = generate_sample_stl("pyramid").unwrap();
        let raw = parse_mesh(&stl, "pyramid.stl").unwrap();
        let (wv, wt, ee) = weld_mesh(&raw);
        let graph = build_prepared_graph(raw.vertices.len(), raw.triangles.len(), wv, wt, ee, 2.0);

        let base_params = FrameParams {
            target_size_mm: 1200.0,
            ..FrameParams::default()
        };
        let full = solve_frame(&graph, &base_params).unwrap();
        assert_eq!(full.connectors.len(), 5);
        assert_eq!(full.edges.len(), 8);

        // Remove the top apex hub (highest Z connector)
        let apex = full
            .connectors
            .iter()
            .max_by(|a, b| a.position[2].partial_cmp(&b.position[2]).unwrap())
            .unwrap();
        let apex_raw = apex.source_vertex_indices[0];

        let mut open_params = base_params.clone();
        open_params.excluded_vertices = vec![apex_raw];
        let opened = solve_frame(&graph, &open_params).unwrap();

        assert_eq!(opened.connectors.len(), 4, "Removing apex leaves 4 base corners");
        assert_eq!(opened.edges.len(), 4, "Removing apex drops all 4 slant edges");
        // Verify physical base edge length stays locked at 1200 mm (scale did NOT jump!)
        for e in &opened.edges {
            assert!(
                (e.raw_length_mm - 1200.0).abs() < 1.0,
                "Base edge length should stay 1200 mm after removing apex, got {}",
                e.raw_length_mm
            );
        }
    }
}
