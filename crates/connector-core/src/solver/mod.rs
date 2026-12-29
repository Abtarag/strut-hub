pub mod assembly;
pub mod stock;
pub mod symmetry;

use crate::math::{segment_segment_distance, Vec3};
use crate::mesh::graph::PreparedGraph;
use crate::solver::assembly::{
    compute_assembly_plan, compute_stability, AssemblyStep, StabilityReport,
};
use crate::solver::stock::build_stock_plan;
use crate::solver::symmetry::analyze_symmetry;
use serde::{Deserialize, Serialize};
use std::f32::consts::{PI, TAU};

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct FrameParams {
    /// Target physical size (mm) of the largest bounding-box axis of the finished structure.
    pub target_size_mm: f32,
    /// Outer diameter (round) or outer side width (square) of the pipe/dowel stock (mm).
    pub pipe_od_mm: f32,
    /// Inner diameter (round) or inner width (square) for hollow tubes in Male Plug mode (mm).
    #[serde(default = "default_pipe_id")]
    pub pipe_id_mm: f32,
    /// Joint style: "female_socket" (default) or "male_plug".
    #[serde(default = "default_joint_style")]
    pub joint_style: String,
    /// Stock cross-section profile: "round" (default) or "square".
    #[serde(default = "default_tube_profile")]
    pub tube_profile: String,
    /// Fit clearance (mm) added to pipe OD (female) or subtracted from pipe ID (male).
    pub fit_clearance_mm: f32,
    /// Sleeve wall thickness (mm) around each pipe bore (female sockets).
    pub wall_thickness_mm: f32,
    /// How deep the pipe seats inside the female socket / over the male plug (mm).
    pub engagement_depth_mm: f32,
    /// Smooth-union fillet blend radius (mm) where branches meet the hub core.
    pub fillet_radius_mm: f32,
    /// Extra spacing margin (mm) between adjacent branches at acute angles.
    pub extra_clearance_mm: f32,
    /// Optional transverse bolt/screw hole diameter through branches (0 = disabled).
    pub fastener_hole_mm: f32,
    /// Number of internal (female) or external (male) crush ribs (0 = disabled; typical 4, 6, 8).
    #[serde(default)]
    pub crush_rib_count: u8,
    /// Radial protrusion height (mm) of each crush rib (typical 0.30-0.45 mm).
    #[serde(default = "default_crush_rib_height")]
    pub crush_rib_height_mm: f32,
    /// Use chiral-aware symmetric Template IDs (T1, T2L/T2R) instead of unique instance IDs (C1..CN).
    #[serde(default)]
    pub template_mode: bool,
    /// Automatically slot rigid loop-closing female sockets into Open-C drop-in cradles.
    #[serde(default)]
    pub enable_closing_sockets: bool,
    /// Optional user-selected edge indices to force as Open-C drop-in closing struts.
    #[serde(default)]
    pub closing_edge_indices: Vec<usize>,
    /// Automatically merge vertices joined by colliding short edges into a single multi-vertex bridge hub.
    #[serde(default)]
    pub merge_short_edges: bool,
    /// Add 3D-printable debossed connector/branch IDs on branches.
    pub enable_labels: bool,
    /// Add a subtle tactile ring near the mouth of Branch 1.
    pub enable_branch1_ring: bool,
    /// Add a small flat pad on the auto-oriented print bottom for bed adhesion.
    pub enable_flat_base: bool,
    /// Printer build volume cube dimension (mm) for overflow warnings.
    pub printer_bed_mm: f32,
    /// Grouping tolerance (mm) for bucketing near-equal cut lengths.
    pub cut_group_tolerance_mm: f32,
    /// Raw stock pipe length (mm) for 1D cutting-stock optimization.
    pub stock_length_mm: f32,
    /// Saw blade kerf width (mm) per cut.
    pub saw_kerf_mm: f32,
    /// Voxel pitch override (mm); 0.0 = automatic adaptive resolution.
    pub voxel_size_mm: f32,
    /// Optional raw graph vertex indices removed by the user (e.g. to create openings/doorways).
    #[serde(default)]
    pub excluded_vertices: Vec<usize>,
    /// Optional raw graph edge pairs `[u, v]` removed individually by the user.
    #[serde(default)]
    pub excluded_edges: Vec<[usize; 2]>,
}

fn default_pipe_id() -> f32 {
    15.80 // US 1/2" Sch 40 PVC nominal ID
}
fn default_joint_style() -> String {
    "female_socket".to_string()
}
fn default_tube_profile() -> String {
    "round".to_string()
}
fn default_crush_rib_height() -> f32 {
    0.35
}

impl Default for FrameParams {
    fn default() -> Self {
        Self {
            target_size_mm: 1200.0,
            pipe_od_mm: 21.34,
            pipe_id_mm: 15.80,
            joint_style: "female_socket".to_string(),
            tube_profile: "round".to_string(),
            fit_clearance_mm: 0.30,
            wall_thickness_mm: 3.2,
            engagement_depth_mm: 26.0,
            fillet_radius_mm: 6.5,
            extra_clearance_mm: 1.0,
            fastener_hole_mm: 0.0,
            crush_rib_count: 4,
            crush_rib_height_mm: 0.35,
            template_mode: false,
            enable_closing_sockets: false,
            closing_edge_indices: Vec::new(),
            merge_short_edges: false,
            enable_labels: true,
            enable_branch1_ring: true,
            enable_flat_base: true,
            printer_bed_mm: 220.0,
            cut_group_tolerance_mm: 0.5,
            stock_length_mm: 3048.0,
            saw_kerf_mm: 3.0,
            voxel_size_mm: 0.0,
            excluded_vertices: Vec::new(),
            excluded_edges: Vec::new(),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct BranchSpec {
    /// 1-based branch number on this connector (1..=degree).
    pub branch_index: usize,
    /// Edge index in `SolvedFrame.edges`.
    pub edge_index: usize,
    /// Target connector ID string (e.g., "C8").
    pub target_connector_id: String,
    /// Target branch number (1-based) on the remote connector.
    pub target_branch_index: usize,
    /// Local origin offset from connector centroid (non-zero only for merged multi-vertex bridge connectors).
    #[serde(default)]
    pub origin_offset: [f32; 3],
    /// Unit direction vector from this branch's vertex origin toward the remote vertex.
    pub dir: [f32; 3],
    /// Optimal outward unit radial direction (perpendicular to `dir`) for placing the debossed label.
    pub label_dir: [f32; 3],
    /// Distance from branch vertex origin to pipe stop (mm).
    pub stop_offset_mm: f32,
    /// Distance from branch vertex origin to outer sleeve mouth / plug tip (mm).
    pub sleeve_tip_mm: f32,
    /// Minimum angle (degrees) between this branch and any sibling branch at its vertex.
    pub min_sibling_angle_deg: f32,
    /// True if this female socket is cut into an Open-C drop-in closing cradle.
    #[serde(default)]
    pub is_closing_socket: bool,
    /// Physical text engraved on this branch (e.g. "C3-1" or "T1-1" for branch 1; "2", "3"... for rest).
    pub label_text: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ConnectorSpec {
    /// 0-based index in `SolvedFrame.connectors`.
    pub index: usize,
    /// Human-readable Connector Instance ID ("C1", "C2", ...).
    pub id: String,
    /// Chiral-aware symmetry template ID ("T1", "T2L", "T2R", ...).
    pub template_id: String,
    /// Number of congruent connectors sharing this exact `SO(3)` template.
    pub template_count: usize,
    /// True for the first canonical representative of this template group.
    pub is_template_canonical: bool,
    /// "achiral" | "L" | "R"
    pub chirality: String,
    /// Active print-file / engraved identifier (`id` in instance mode, `template_id` in template mode).
    pub print_id: String,
    /// Physical 3D position in mm (Z-up, base at Z = 0).
    pub position: [f32; 3],
    /// Estimated outward mesh normal at this connector.
    pub outward_normal: [f32; 3],
    /// Local positions of fused nodes inside this connector (length 1 for normal hubs, >=2 for merged bridge hubs).
    #[serde(default)]
    pub bridge_nodes: Vec<[f32; 3]>,
    /// Internal printed beam segments connecting `bridge_nodes` for merged bridge connectors.
    #[serde(default)]
    pub bridge_segments: Vec<[usize; 2]>,
    /// Original raw graph vertex index(es) belonging to this connector (used for interactive removal/restoration).
    #[serde(default)]
    pub source_vertex_indices: Vec<usize>,
    /// Branches ordered canonically 1..=degree.
    pub branches: Vec<BranchSpec>,
    /// Minimum pairwise angle between any two branches at this connector (degrees).
    pub min_angle_deg: f32,
    /// Maximum sleeve tip distance from origin (mm).
    pub max_radius_mm: f32,
    /// Approximate bounding-box max side length for bed-size check (mm).
    pub approx_span_mm: f32,
    /// Whether this connector triggers any warning/error.
    pub status: String, // "ok" | "warn" | "error"
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct TemplateGroupSummary {
    pub template_id: String,
    pub chirality: String,
    pub degree: usize,
    pub count: usize,
    pub canonical_connector_idx: usize,
    pub member_ids: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SolvedEdge {
    pub index: usize,
    pub id: String,
    pub from_connector_idx: usize,
    pub from_connector_id: String,
    pub from_print_id: String,
    pub from_branch: usize,
    pub to_connector_idx: usize,
    pub to_connector_id: String,
    pub to_print_id: String,
    pub to_branch: usize,
    pub raw_length_mm: f32,
    pub cut_length_mm: f32,
    pub sleeve_gap_mm: f32,
    pub from_offset_mm: f32,
    pub to_offset_mm: f32,
    pub cut_group: String,
    /// 1-based step in the bottom-to-top assembly sequence.
    #[serde(default)]
    pub assembly_step: usize,
    /// True if both endpoints are already anchored before this strut is installed.
    #[serde(default)]
    pub is_closing_strut: bool,
    /// True if its female sockets are generated as Open-C drop-in closing cradles.
    #[serde(default)]
    pub uses_closing_socket: bool,
    /// Shared unit face normal perpendicular to the edge (used to align square tube roll at both ends).
    #[serde(default)]
    pub edge_normal: [f32; 3],
    pub status: String,
    pub status_note: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct CutGroup {
    pub group_id: String,
    pub nominal_length_mm: f32,
    pub min_length_mm: f32,
    pub max_length_mm: f32,
    pub count: usize,
    pub edge_ids: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct StockPipePlan {
    pub pipe_index: usize,
    pub cuts_mm: Vec<f32>,
    pub edge_ids: Vec<String>,
    pub used_mm: f32,
    pub waste_mm: f32,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Diagnostic {
    pub severity: String, // "error" | "warn" | "info"
    pub code: String,
    pub message: String,
    pub connector_indices: Vec<usize>,
    pub edge_indices: Vec<usize>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct FrameSummary {
    pub connector_count: usize,
    pub unique_template_count: usize,
    pub merged_bridge_count: usize,
    pub closing_socket_edge_count: usize,
    pub edge_count: usize,
    pub total_cut_length_mm: f32,
    pub stock_pipes_needed: usize,
    pub total_waste_mm: f32,
    pub min_cut_length_mm: f32,
    pub max_cut_length_mm: f32,
    pub min_branch_angle_deg: f32,
    pub error_count: usize,
    pub warning_count: usize,
    pub physical_size_mm: [f32; 3],
    pub maxwell_rigid: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SolvedFrame {
    pub connectors: Vec<ConnectorSpec>,
    pub template_groups: Vec<TemplateGroupSummary>,
    pub edges: Vec<SolvedEdge>,
    pub cut_groups: Vec<CutGroup>,
    pub stock_plan: Vec<StockPipePlan>,
    pub assembly_steps: Vec<AssemblyStep>,
    pub stability: StabilityReport,
    pub diagnostics: Vec<Diagnostic>,
    pub summary: FrameSummary,
}

/// Union-Find helper for merging vertices joined by colliding short edges.
struct Dsu {
    parent: Vec<usize>,
}
impl Dsu {
    fn new(n: usize) -> Self {
        Self { parent: (0..n).collect() }
    }
    fn find(&mut self, mut x: usize) -> usize {
        while self.parent[x] != x {
            self.parent[x] = self.parent[self.parent[x]];
            x = self.parent[x];
        }
        x
    }
    fn union(&mut self, a: usize, b: usize) {
        let ra = self.find(a);
        let rb = self.find(b);
        if ra != rb {
            self.parent[rb] = ra;
        }
    }
}

pub fn solve_frame(graph: &PreparedGraph, params: &FrameParams) -> Result<SolvedFrame, String> {
    if graph.vertices.is_empty() || graph.edges.is_empty() {
        return Err("Graph has no vertices or edges to solve.".to_string());
    }

    let is_male = params.joint_style == "male_plug";
    let is_square = params.tube_profile == "square";
    // For square stock, the diagonal corner distance is half_side * sqrt(2)
    let profile_factor: f32 = if is_square { std::f32::consts::SQRT_2 } else { 1.0 };

    // 1. Scale raw vertices so largest bounding-box axis == target_size_mm, centered XY, base at Z=0.
    let raw_verts: Vec<Vec3> = graph.vertices.iter().copied().map(Vec3::from_array).collect();
    let raw_norms: Vec<Vec3> = graph.normals.iter().copied().map(Vec3::from_array).collect();

    let mut bmin = raw_verts[0];
    let mut bmax = raw_verts[0];
    for &v in &raw_verts {
        bmin = bmin.min(v);
        bmax = bmax.max(v);
    }
    let raw_size = bmax - bmin;
    let max_axis = raw_size.x.max(raw_size.y).max(raw_size.z).max(1e-5);
    let scale = params.target_size_mm.max(20.0) / max_axis;
    let center_xy = Vec3::new((bmin.x + bmax.x) * 0.5, (bmin.y + bmax.y) * 0.5, bmin.z);

    let scaled_verts: Vec<Vec3> = raw_verts.iter().map(|&v| (v - center_xy) * scale).collect();

    // 2. Filter out user-removed vertices and individual edges (and any vertices that become degree-0),
    //    keeping original scale/centering locked so removing hubs/pipes never shifts or shrinks the frame!
    let excluded_set: std::collections::HashSet<usize> =
        params.excluded_vertices.iter().copied().collect();
    let excluded_edge_set: std::collections::HashSet<[usize; 2]> = params
        .excluded_edges
        .iter()
        .map(|&[a, b]| if a < b { [a, b] } else { [b, a] })
        .collect();
    let mut surviving_raw_edges: Vec<[usize; 2]> = Vec::with_capacity(graph.edges.len());
    let mut raw_deg = vec![0usize; scaled_verts.len()];
    for &[u, v] in &graph.edges {
        let key = if u < v { [u, v] } else { [v, u] };
        if u < scaled_verts.len()
            && v < scaled_verts.len()
            && u != v
            && !excluded_set.contains(&u)
            && !excluded_set.contains(&v)
            && !excluded_edge_set.contains(&key)
        {
            surviving_raw_edges.push([u, v]);
            raw_deg[u] += 1;
            raw_deg[v] += 1;
        }
    }
    if surviving_raw_edges.is_empty() {
        return Err("Cannot remove all hubs or pipes — at least one strut must remain.".to_string());
    }

    // Canonical bottom-to-top spatial ordering of surviving active vertices
    let mut order: Vec<usize> = (0..scaled_verts.len())
        .filter(|&i| raw_deg[i] > 0)
        .collect();
    order.sort_by(|&a, &b| {
        let va = scaled_verts[a];
        let vb = scaled_verts[b];
        let za = (va.z / 2.0).round() as i32;
        let zb = (vb.z / 2.0).round() as i32;
        za.cmp(&zb).then_with(|| {
            let ang_a = va.y.atan2(va.x);
            let ang_b = vb.y.atan2(vb.x);
            ang_a.partial_cmp(&ang_b).unwrap_or(std::cmp::Ordering::Equal)
        })
    });

    let mut old_to_v: Vec<Option<usize>> = vec![None; scaled_verts.len()];
    for (new_idx, &old_idx) in order.iter().enumerate() {
        old_to_v[old_idx] = Some(new_idx);
    }

    let v_positions: Vec<Vec3> = order.iter().map(|&i| scaled_verts[i]).collect();
    let v_normals: Vec<Vec3> = order
        .iter()
        .map(|&i| raw_norms.get(i).copied().unwrap_or(Vec3::Z).normalize_or(Vec3::Z))
        .collect();

    // Update reported physical dimensions to reflect the remaining active frame
    let mut act_min = v_positions[0];
    let mut act_max = v_positions[0];
    for &vp in &v_positions {
        act_min = act_min.min(vp);
        act_max = act_max.max(vp);
    }
    let physical_size = act_max - act_min;

    let mut raw_edges: Vec<[usize; 2]> = surviving_raw_edges
        .iter()
        .filter_map(|&[u, v]| {
            let cu = old_to_v[u]?;
            let cv = old_to_v[v]?;
            Some(if cu < cv { [cu, cv] } else { [cv, cu] })
        })
        .collect();
    raw_edges.sort_unstable();

    // 3. Clearance radius math (Female Socket vs Male Plug, Round vs Square)
    let rib_relief = if !is_male && params.crush_rib_count > 0 {
        params.crush_rib_height_mm.clamp(0.1, 1.0)
    } else {
        0.0
    };
    let bore_radius = (params.pipe_od_mm + params.fit_clearance_mm) * 0.5 + rib_relief;
    let outer_radius = if is_male {
        params.pipe_od_mm * 0.5
    } else {
        bore_radius + params.wall_thickness_mm
    };
    let sep_wall = if is_male {
        0.8
    } else {
        (params.wall_thickness_mm * 0.7).max(1.6)
    };
    let effective_clear_radius = if is_male {
        (params.pipe_od_mm * 0.5 + sep_wall * 0.5) * profile_factor
    } else {
        (bore_radius + sep_wall * 0.5) * profile_factor
    };
    let d_min = if is_male {
        (outer_radius * 1.15 * profile_factor + 4.5).max(12.0)
    } else {
        (outer_radius * 0.65 * profile_factor).max(3.5)
    };
    let extra_c = params.extra_clearance_mm.max(0.0);

    // Precompute per-vertex raw offsets to detect colliding short edges (for optional Bridge Merge!)
    let n_v = v_positions.len();
    let mut v_adj: Vec<Vec<(usize, usize)>> = vec![Vec::new(); n_v];
    for (ei, &[u, v]) in raw_edges.iter().enumerate() {
        v_adj[u].push((ei, v));
        v_adj[v].push((ei, u));
    }

    let mut prelim_stop: Vec<(f32, f32)> = vec![(d_min, d_min); raw_edges.len()];
    for vi in 0..n_v {
        let dirs: Vec<(usize, Vec3)> = v_adj[vi]
            .iter()
            .map(|&(ei, nb)| (ei, (v_positions[nb] - v_positions[vi]).normalize_or(Vec3::Z)))
            .collect();
        for i in 0..dirs.len() {
            let mut stop_d = d_min;
            for j in 0..dirs.len() {
                if i == j {
                    continue;
                }
                let theta = dirs[i].1.dot(dirs[j].1).clamp(-1.0, 1.0).acos();
                if theta < PI - 0.01 {
                    let half = (theta * 0.5).max(0.035);
                    let dc = effective_clear_radius / half.tan() + extra_c / (2.0 * half.sin());
                    if dc > stop_d {
                        stop_d = dc;
                    }
                }
            }
            let ei = dirs[i].0;
            if raw_edges[ei][0] == vi {
                prelim_stop[ei].0 = stop_d;
            } else {
                prelim_stop[ei].1 = stop_d;
            }
        }
    }

    // 3b. Optional Short-Edge Bridge Merging: fuse colliding vertex pairs into single bridge hubs!
    let mut dsu = Dsu::new(n_v);
    let mut merged_internal_edges = vec![false; raw_edges.len()];
    if params.merge_short_edges {
        for (ei, &[u, v]) in raw_edges.iter().enumerate() {
            let raw_len = (v_positions[v] - v_positions[u]).length();
            let (su, sv) = prelim_stop[ei];
            let cut_len = raw_len - su - sv;
            let sleeve_gap = if is_male {
                cut_len - 2.0 * params.engagement_depth_mm
            } else {
                raw_len - (su + params.engagement_depth_mm) - (sv + params.engagement_depth_mm)
            };
            if cut_len <= 4.0 || sleeve_gap < 0.0 {
                dsu.union(u, v);
                merged_internal_edges[ei] = true;
            }
        }
    }

    // Group raw vertices into final connectors (size 1 = standard hub, size >=2 = merged bridge hub)
    let mut root_to_conn: std::collections::HashMap<usize, usize> = std::collections::HashMap::new();
    let mut conn_member_verts: Vec<Vec<usize>> = Vec::new();
    let mut v_to_conn = vec![0usize; n_v];
    for vi in 0..n_v {
        let r = dsu.find(vi);
        let ci = *root_to_conn.entry(r).or_insert_with(|| {
            let idx = conn_member_verts.len();
            conn_member_verts.push(Vec::new());
            idx
        });
        conn_member_verts[ci].push(vi);
        v_to_conn[vi] = ci;
    }

    let n_conn = conn_member_verts.len();
    let mut positions = Vec::with_capacity(n_conn);
    let mut normals = Vec::with_capacity(n_conn);
    let mut bridge_nodes_per_conn: Vec<Vec<[f32; 3]>> = Vec::with_capacity(n_conn);
    let mut bridge_segs_per_conn: Vec<Vec<[usize; 2]>> = vec![Vec::new(); n_conn];
    let mut v_local_node_idx = vec![0usize; n_v];

    for ci in 0..n_conn {
        let members = &conn_member_verts[ci];
        let mut c_pos = Vec3::ZERO;
        let mut c_nrm = Vec3::ZERO;
        for (local_i, &vi) in members.iter().enumerate() {
            c_pos += v_positions[vi];
            c_nrm += v_normals[vi];
            v_local_node_idx[vi] = local_i;
        }
        c_pos = c_pos / (members.len() as f32);
        c_nrm = c_nrm.normalize_or(Vec3::Z);
        positions.push(c_pos);
        normals.push(c_nrm);

        let nodes: Vec<[f32; 3]> = members
            .iter()
            .map(|&vi| (v_positions[vi] - c_pos).to_array())
            .collect();
        bridge_nodes_per_conn.push(nodes);
    }

    // Separate surviving external cut struts from internal printed bridge segments
    struct ActiveEdgeInfo {
        cu: usize,
        cv: usize,
        vu: usize,
        vv: usize,
    }
    let mut active_edges: Vec<ActiveEdgeInfo> = Vec::new();
    for (ei, &[vu, vv]) in raw_edges.iter().enumerate() {
        let cu = v_to_conn[vu];
        let cv = v_to_conn[vv];
        if cu == cv {
            bridge_segs_per_conn[cu].push([v_local_node_idx[vu], v_local_node_idx[vv]]);
            let _ = ei;
            continue;
        }
        if cu < cv {
            active_edges.push(ActiveEdgeInfo { cu, cv, vu, vv });
        } else {
            active_edges.push(ActiveEdgeInfo { cu: cv, cv: cu, vu: vv, vv: vu });
        }
    }

    let mapped_edges: Vec<[usize; 2]> = active_edges.iter().map(|e| [e.cu, e.cv]).collect();

    // 4. Compute Bottom-to-Top Assembly Order & Ground-Plane CoM Stability
    let (assembly_steps, auto_closing_flags) = compute_assembly_plan(&positions, &mapped_edges);
    let stability = compute_stability(&positions, &mapped_edges, params.pipe_od_mm);

    let mut edge_step_lookup = vec![0usize; active_edges.len()];
    for s in &assembly_steps {
        if s.edge_index < edge_step_lookup.len() {
            edge_step_lookup[s.edge_index] = s.step;
        }
    }

    // Determine which edges actually receive Open-C closing sockets (female sockets only!)
    let closing_override: std::collections::HashSet<usize> =
        params.closing_edge_indices.iter().copied().collect();
    let mut edge_uses_closing_socket = vec![false; active_edges.len()];
    if !is_male {
        for ei in 0..active_edges.len() {
            if closing_override.contains(&ei)
                || (params.enable_closing_sockets && auto_closing_flags.get(ei).copied().unwrap_or(false))
            {
                edge_uses_closing_socket[ei] = true;
            }
        }
    }

    // Compute one shared face normal per edge perpendicular to edge axis so square tubes
    // align identically at BOTH endpoint sockets with zero twist mismatch!
    let edge_face_normals: Vec<Vec3> = active_edges
        .iter()
        .map(|ae| {
            let dir = (v_positions[ae.vv] - v_positions[ae.vu]).normalize_or(Vec3::Z);
            let avg_n = (v_normals[ae.vu] + v_normals[ae.vv]).normalize_or(Vec3::Z);
            let proj = avg_n - dir * avg_n.dot(dir);
            if proj.length_sq() > 1e-4 {
                proj.normalize()
            } else {
                dir.orthonormal_basis().0
            }
        })
        .collect();

    // Build per-connector incident active branch list: (edge_idx, remote_conn, local_v, dir)
    let mut conn_inc: Vec<Vec<(usize, usize, usize, Vec3)>> = vec![Vec::new(); n_conn];
    for (ei, ae) in active_edges.iter().enumerate() {
        let dir_uv = (v_positions[ae.vv] - v_positions[ae.vu]).normalize_or(Vec3::Z);
        conn_inc[ae.cu].push((ei, ae.cv, ae.vu, dir_uv));
        conn_inc[ae.cv].push((ei, ae.cu, ae.vv, -dir_uv));
    }

    // Order branches canonically at each connector
    let mut edge_branch_lookup: Vec<(usize, usize)> = vec![(0, 0); active_edges.len()];
    for ci in 0..n_conn {
        let nrm = normals[ci];
        let (ref_t, ref_b) = nrm.orthonormal_basis();
        conn_inc[ci].sort_by(|a, b| {
            let ang_a = a.3.dot(ref_b).atan2(a.3.dot(ref_t));
            let ang_b = b.3.dot(ref_b).atan2(b.3.dot(ref_t));
            ang_a
                .partial_cmp(&ang_b)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| a.3.z.partial_cmp(&b.3.z).unwrap_or(std::cmp::Ordering::Equal))
        });
        for (bi, &(ei, _, _, _)) in conn_inc[ci].iter().enumerate() {
            let b_num = bi + 1;
            if active_edges[ei].cu == ci {
                edge_branch_lookup[ei].0 = b_num;
            } else {
                edge_branch_lookup[ei].1 = b_num;
            }
        }
    }

    // 5. Solve exact per-branch offsets, outward label dirs, and connector specs
    let mut connectors: Vec<ConnectorSpec> = Vec::with_capacity(n_conn);
    let mut edge_offsets: Vec<(f32, f32, f32, f32)> = vec![(0.0, 0.0, 0.0, 0.0); active_edges.len()];
    let mut diagnostics: Vec<Diagnostic> = Vec::new();
    let mut global_min_angle = 180.0_f32;
    let mut merged_bridge_count = 0usize;

    for ci in 0..n_conn {
        let conn_id = format!("C{}", ci + 1);
        let inc = &conn_inc[ci];
        let deg = inc.len();
        let mut branches = Vec::with_capacity(deg);
        let mut conn_min_angle = 180.0_f32;
        let mut max_tip = 0.0_f32;
        let mut c_min = Vec3::ZERO;
        let mut c_max = Vec3::ZERO;

        for &np in &bridge_nodes_per_conn[ci] {
            let nv = Vec3::from_array(np);
            c_min = c_min.min(nv - Vec3::new(outer_radius, outer_radius, outer_radius));
            c_max = c_max.max(nv + Vec3::new(outer_radius, outer_radius, outer_radius));
        }

        let is_bridge = bridge_nodes_per_conn[ci].len() > 1;
        if is_bridge {
            merged_bridge_count += 1;
        }

        let sibling_tuples: Vec<(usize, usize, Vec3)> = inc
            .iter()
            .map(|&(ei, nb, _, d)| (ei, nb, d))
            .collect();

        for (i, &(ei, nb, local_vi, dir_i)) in inc.iter().enumerate() {
            let mut stop_d = d_min;
            let mut branch_min_ang = 180.0_f32;

            for (j, &(_, _, other_vi, dir_j)) in inc.iter().enumerate() {
                if i == j || (is_bridge && other_vi != local_vi) {
                    continue;
                }
                let cos_th = dir_i.dot(dir_j).clamp(-1.0, 1.0);
                let theta = cos_th.acos();
                let deg_ang = theta.to_degrees();
                if deg_ang < branch_min_ang {
                    branch_min_ang = deg_ang;
                }
                if theta < PI - 0.01 {
                    let half = (theta * 0.5).max(0.035);
                    let d_clear = effective_clear_radius / half.tan() + extra_c / (2.0 * half.sin());
                    if d_clear > stop_d {
                        stop_d = d_clear;
                    }
                }
            }

            if is_bridge {
                let l_node = v_local_node_idx[local_vi];
                let p_local = Vec3::from_array(bridge_nodes_per_conn[ci][l_node]);
                for &[a, b] in &bridge_segs_per_conn[ci] {
                    let other_node = if a == l_node {
                        Some(b)
                    } else if b == l_node {
                        Some(a)
                    } else {
                        None
                    };
                    if let Some(on) = other_node {
                        let bdir = (Vec3::from_array(bridge_nodes_per_conn[ci][on]) - p_local)
                            .normalize_or(Vec3::Z);
                        let theta = dir_i.dot(bdir).clamp(-1.0, 1.0).acos();
                        if theta < PI - 0.01 {
                            let half = (theta * 0.5).max(0.035);
                            let d_clear =
                                effective_clear_radius / half.tan() + extra_c / (2.0 * half.sin());
                            if d_clear > stop_d {
                                stop_d = d_clear;
                            }
                        }
                    }
                }
            }

            conn_min_angle = conn_min_angle.min(branch_min_ang);
            let tip_d = stop_d + params.engagement_depth_mm;
            let origin_off = v_positions[local_vi] - positions[ci];
            let tip_pt = origin_off + dir_i * tip_d;
            max_tip = max_tip.max(tip_pt.length());

            c_min = c_min.min(tip_pt - Vec3::new(outer_radius, outer_radius, outer_radius));
            c_max = c_max.max(tip_pt + Vec3::new(outer_radius, outer_radius, outer_radius));

            // For square tubing, lock BOTH ends of an edge to the exact same shared face normal
            // (choosing whichever of the 4 orthogonal square faces is most unobstructed for labeling!)
            let label_dir = if is_square {
                let n0 = edge_face_normals[ei];
                let n1 = dir_i.cross(n0).normalize_or(dir_i.orthonormal_basis().0);
                let four_faces = [n0, -n0, n1, -n1];
                let mut best_f = n0;
                let mut best_sc = f32::NEG_INFINITY;
                for &cand in &four_faces {
                    let mut min_away = 2.0_f32;
                    for (j, &(_, _, dj)) in sibling_tuples.iter().enumerate() {
                        if j != i {
                            min_away = min_away.min(-cand.dot(dj));
                        }
                    }
                    let sc = min_away + 0.4 * cand.dot(normals[ci]);
                    if sc > best_sc {
                        best_sc = sc;
                        best_f = cand;
                    }
                }
                best_f
            } else {
                compute_best_label_dir(dir_i, i, &sibling_tuples, normals[ci])
            };

            let branch_index = i + 1;
            let label_text = if branch_index == 1 {
                format!("{}-1", conn_id)
            } else {
                format!("{}", branch_index)
            };

            let target_branch = if active_edges[ei].cu == ci {
                edge_offsets[ei].0 = stop_d;
                edge_offsets[ei].2 = tip_d;
                edge_branch_lookup[ei].1
            } else {
                edge_offsets[ei].1 = stop_d;
                edge_offsets[ei].3 = tip_d;
                edge_branch_lookup[ei].0
            };

            branches.push(BranchSpec {
                branch_index,
                edge_index: ei,
                target_connector_id: format!("C{}", nb + 1),
                target_branch_index: target_branch,
                origin_offset: origin_off.to_array(),
                dir: dir_i.to_array(),
                label_dir: label_dir.to_array(),
                stop_offset_mm: round2(stop_d),
                sleeve_tip_mm: round2(tip_d),
                min_sibling_angle_deg: round1(branch_min_ang),
                is_closing_socket: edge_uses_closing_socket[ei],
                label_text,
            });
        }

        global_min_angle = global_min_angle.min(conn_min_angle);
        let span = c_max - c_min;
        let approx_span = span.x.max(span.y).max(span.z);

        let mut status = "ok".to_string();
        if is_bridge {
            diagnostics.push(Diagnostic {
                severity: "info".to_string(),
                code: "MERGED_BRIDGE".to_string(),
                message: format!(
                    "{} is a single-piece {}‑node merged bridge connector eliminating colliding short strut(s).",
                    conn_id,
                    bridge_nodes_per_conn[ci].len()
                ),
                connector_indices: vec![ci],
                edge_indices: vec![],
            });
        }
        if conn_min_angle < 20.0 {
            status = "warn".to_string();
            diagnostics.push(Diagnostic {
                severity: "warn".to_string(),
                code: "ACUTE_ANGLE".to_string(),
                message: format!(
                    "{} has an acute branch angle of {:.1}° (extended neck to {:.1} mm).",
                    conn_id, conn_min_angle, max_tip
                ),
                connector_indices: vec![ci],
                edge_indices: vec![],
            });
        }
        if approx_span > params.printer_bed_mm {
            status = "warn".to_string();
            diagnostics.push(Diagnostic {
                severity: "warn".to_string(),
                code: "BED_OVERFLOW".to_string(),
                message: format!(
                    "{} spans ~{:.0} mm, exceeding the configured {:.0} mm printer bed.",
                    conn_id, approx_span, params.printer_bed_mm
                ),
                connector_indices: vec![ci],
                edge_indices: vec![],
            });
        }

        let source_vertex_indices: Vec<usize> = conn_member_verts[ci]
            .iter()
            .map(|&vi| order[vi])
            .collect();

        connectors.push(ConnectorSpec {
            index: ci,
            id: conn_id.clone(),
            template_id: String::new(),
            template_count: 1,
            is_template_canonical: true,
            chirality: "achiral".to_string(),
            print_id: conn_id,
            position: positions[ci].to_array(),
            outward_normal: normals[ci].to_array(),
            bridge_nodes: bridge_nodes_per_conn[ci].clone(),
            bridge_segments: bridge_segs_per_conn[ci].clone(),
            source_vertex_indices,
            branches,
            min_angle_deg: round1(conn_min_angle),
            max_radius_mm: round2(max_tip),
            approx_span_mm: round1(approx_span),
            status,
        });
    }

    // 5b. Chiral-aware SO(3) symmetry deduplication
    let sym = analyze_symmetry(&connectors);
    let mut template_map: Vec<(String, String, usize, usize, Vec<String>)> = Vec::new();
    for (ci, sa) in sym.iter().enumerate() {
        let c = &mut connectors[ci];
        c.template_id = sa.template_id.clone();
        c.template_count = sa.group_size;
        c.is_template_canonical = sa.is_canonical;
        c.chirality = sa.chirality.clone();
        c.print_id = if params.template_mode {
            sa.template_id.clone()
        } else {
            c.id.clone()
        };

        if params.template_mode {
            for (bi, br) in c.branches.iter_mut().enumerate() {
                let canonical_port = sa.branch_perm.get(bi).copied().unwrap_or(bi) + 1;
                br.branch_index = canonical_port;
                br.label_text = if canonical_port == 1 {
                    format!("{}-1", c.template_id)
                } else {
                    format!("{}", canonical_port)
                };
                if active_edges[br.edge_index].cu == ci {
                    edge_branch_lookup[br.edge_index].0 = canonical_port;
                } else {
                    edge_branch_lookup[br.edge_index].1 = canonical_port;
                }
            }
            c.branches.sort_by_key(|b| b.branch_index);
        }

        if let Some(entry) = template_map.iter_mut().find(|t| t.0 == sa.template_id) {
            entry.4.push(c.id.clone());
        } else {
            template_map.push((
                sa.template_id.clone(),
                sa.chirality.clone(),
                c.branches.len(),
                ci,
                vec![c.id.clone()],
            ));
        }
    }

    for ci in 0..n_conn {
        for br in &mut connectors[ci].branches {
            let ei = br.edge_index;
            br.target_branch_index = if active_edges[ei].cu == ci {
                edge_branch_lookup[ei].1
            } else {
                edge_branch_lookup[ei].0
            };
        }
    }

    let template_groups: Vec<TemplateGroupSummary> = template_map
        .into_iter()
        .map(|(tid, chirality, degree, canonical_idx, member_ids)| TemplateGroupSummary {
            template_id: tid,
            chirality,
            degree,
            count: member_ids.len(),
            canonical_connector_idx: canonical_idx,
            member_ids,
        })
        .collect();

    // 6. Build SolvedEdges & collision checks
    let mut edges: Vec<SolvedEdge> = Vec::with_capacity(active_edges.len());
    let mut total_cut_length = 0.0_f32;
    let mut min_cut = f32::INFINITY;
    let mut max_cut = 0.0_f32;

    for (ei, ae) in active_edges.iter().enumerate() {
        let u = ae.cu;
        let v = ae.cv;
        let raw_len = (v_positions[ae.vv] - v_positions[ae.vu]).length();
        let (stop_u, stop_v, tip_u, tip_v) = edge_offsets[ei];
        let cut_len = raw_len - stop_u - stop_v;
        let sleeve_gap = if is_male {
            // For male plugs, the two pegs inside the hollow pipe must not collide inside the pipe!
            cut_len - 2.0 * params.engagement_depth_mm
        } else {
            raw_len - tip_u - tip_v
        };
        let edge_id = format!("E{}", ei + 1);
        let (b_from, b_to) = edge_branch_lookup[ei];

        let (status, note) = if cut_len <= 2.0 {
            connectors[u].status = "error".to_string();
            connectors[v].status = "error".to_string();
            diagnostics.push(Diagnostic {
                severity: "error".to_string(),
                code: "NEGATIVE_CUT".to_string(),
                message: format!(
                    "{} ({}.{} ↔ {}.{}) has cut length {:.1} mm — connectors overlap. Enable 'Merge Colliding Short Edges' or increase scale.",
                    edge_id, connectors[u].id, b_from, connectors[v].id, b_to, cut_len
                ),
                connector_indices: vec![u, v],
                edge_indices: vec![ei],
            });
            ("error".to_string(), format!("Overlap by {:.1} mm", -cut_len))
        } else if sleeve_gap < 0.0 {
            if connectors[u].status == "ok" {
                connectors[u].status = "error".to_string();
            }
            if connectors[v].status == "ok" {
                connectors[v].status = "error".to_string();
            }
            diagnostics.push(Diagnostic {
                severity: "error".to_string(),
                code: "SLEEVE_COLLISION".to_string(),
                message: format!(
                    "{} ({}.{} ↔ {}.{}) {} collide by {:.1} mm. Enable 'Merge Colliding Short Edges', increase scale, or shorten depth.",
                    edge_id,
                    connectors[u].id,
                    b_from,
                    connectors[v].id,
                    b_to,
                    if is_male { "internal plugs" } else { "sleeves" },
                    -sleeve_gap
                ),
                connector_indices: vec![u, v],
                edge_indices: vec![ei],
            });
            ("error".to_string(), format!("Collide ({:.1} mm)", sleeve_gap))
        } else if sleeve_gap < 15.0 {
            if connectors[u].status == "ok" {
                connectors[u].status = "warn".to_string();
            }
            if connectors[v].status == "ok" {
                connectors[v].status = "warn".to_string();
            }
            ("warn".to_string(), format!("Tight gap ({:.1} mm)", sleeve_gap))
        } else {
            ("ok".to_string(), "OK".to_string())
        };

        if cut_len > 0.0 {
            total_cut_length += cut_len;
        }
        min_cut = min_cut.min(cut_len);
        max_cut = max_cut.max(cut_len);

        edges.push(SolvedEdge {
            index: ei,
            id: edge_id,
            from_connector_idx: u,
            from_connector_id: connectors[u].id.clone(),
            from_print_id: connectors[u].print_id.clone(),
            from_branch: b_from,
            to_connector_idx: v,
            to_connector_id: connectors[v].id.clone(),
            to_print_id: connectors[v].print_id.clone(),
            to_branch: b_to,
            raw_length_mm: round2(raw_len),
            cut_length_mm: round2(cut_len),
            sleeve_gap_mm: round2(sleeve_gap),
            from_offset_mm: round2(stop_u),
            to_offset_mm: round2(stop_v),
            cut_group: String::new(),
            assembly_step: edge_step_lookup[ei],
            is_closing_strut: auto_closing_flags.get(ei).copied().unwrap_or(false),
            uses_closing_socket: edge_uses_closing_socket[ei],
            edge_normal: edge_face_normals[ei].to_array(),
            status,
            status_note: note,
        });
    }

    // 7. Mid-span non-adjacent strut collision check
    if edges.len() <= 800 {
        let min_clear = params.pipe_od_mm * profile_factor + 1.0;
        let mut midspan_hits = 0usize;
        for i in 0..edges.len() {
            let ae1 = &active_edges[i];
            let p1 = v_positions[ae1.vu];
            let q1 = v_positions[ae1.vv];
            for j in (i + 1)..edges.len() {
                let ae2 = &active_edges[j];
                if ae1.cu == ae2.cu || ae1.cu == ae2.cv || ae1.cv == ae2.cu || ae1.cv == ae2.cv {
                    continue;
                }
                let (dist, _, _) =
                    segment_segment_distance(p1, q1, v_positions[ae2.vu], v_positions[ae2.vv]);
                if dist < min_clear {
                    midspan_hits += 1;
                    if midspan_hits <= 8 {
                        diagnostics.push(Diagnostic {
                            severity: "warn".to_string(),
                            code: "MIDSPAN_COLLISION".to_string(),
                            message: format!(
                                "Non-adjacent struts {} and {} pass within {:.1} mm (< {:.1} mm stock clearance).",
                                edges[i].id, edges[j].id, dist, min_clear
                            ),
                            connector_indices: vec![],
                            edge_indices: vec![i, j],
                        });
                    }
                    if edges[i].status == "ok" {
                        edges[i].status = "warn".to_string();
                        edges[i].status_note = "Mid-span proximity".to_string();
                    }
                    if edges[j].status == "ok" {
                        edges[j].status = "warn".to_string();
                        edges[j].status_note = "Mid-span proximity".to_string();
                    }
                }
            }
        }
    }

    // 8. Stability, Complexity & Rigidity Advisories
    if !stability.is_stable {
        diagnostics.push(Diagnostic {
            severity: "warn".to_string(),
            code: "TIPPING_RISK".to_string(),
            message: format!(
                "Center of Mass overhangs base support footprint by {:.0} mm ({} ground-contact hubs). Anchor the base or adjust orientation.",
                -stability.stability_margin_mm, stability.ground_contact_count
            ),
            connector_indices: vec![],
            edge_indices: vec![],
        });
    }
    if is_male && params.pipe_id_mm >= params.pipe_od_mm - 0.5 {
        diagnostics.push(Diagnostic {
            severity: "error".to_string(),
            code: "INVALID_PIPE_ID".to_string(),
            message: format!(
                "Pipe ID ({:.1} mm) must be smaller than Pipe OD ({:.1} mm) for Male Plug joints.",
                params.pipe_id_mm, params.pipe_od_mm
            ),
            connector_indices: vec![],
            edge_indices: vec![],
        });
    }
    if connectors.len() > 40 || edges.len() > 120 {
        diagnostics.push(Diagnostic {
            severity: "warn".to_string(),
            code: "HIGH_COMPLEXITY".to_string(),
            message: format!(
                "Large build ({} connectors, {} struts). Consider Mesh Simplification or Symmetric Template Mode.",
                connectors.len(),
                edges.len()
            ),
            connector_indices: vec![],
            edge_indices: vec![],
        });
    }
    if !graph.stats.maxwell_rigid {
        diagnostics.push(Diagnostic {
            severity: "info".to_string(),
            code: "NON_TRIANGULATED".to_string(),
            message: "Frame is under-constrained by Maxwell's rule (contains non-triangulated faces). Lower Coplanar Merge Angle to retain diagonal bracing if needed.".to_string(),
            connector_indices: vec![],
            edge_indices: vec![],
        });
    }

    // 9. Cut groups & 1D Stock Plan
    let cut_groups = build_cut_groups(&mut edges, params.cut_group_tolerance_mm.max(0.05));
    let (stock_plan, total_waste) =
        build_stock_plan(&edges, params.stock_length_mm.max(100.0), params.saw_kerf_mm.max(0.0));

    let error_count = diagnostics.iter().filter(|d| d.severity == "error").count();
    let warning_count = diagnostics.iter().filter(|d| d.severity == "warn").count();
    let closing_socket_edge_count = edges.iter().filter(|e| e.uses_closing_socket).count();

    let summary = FrameSummary {
        connector_count: connectors.len(),
        unique_template_count: template_groups.len(),
        merged_bridge_count,
        closing_socket_edge_count,
        edge_count: edges.len(),
        total_cut_length_mm: round1(total_cut_length),
        stock_pipes_needed: stock_plan.len(),
        total_waste_mm: round1(total_waste),
        min_cut_length_mm: if min_cut.is_finite() { round2(min_cut) } else { 0.0 },
        max_cut_length_mm: round2(max_cut),
        min_branch_angle_deg: round1(global_min_angle),
        error_count,
        warning_count,
        physical_size_mm: [
            round1(physical_size.x),
            round1(physical_size.y),
            round1(physical_size.z),
        ],
        maxwell_rigid: graph.stats.maxwell_rigid,
    };

    Ok(SolvedFrame {
        connectors,
        template_groups,
        edges,
        cut_groups,
        stock_plan,
        assembly_steps,
        stability,
        diagnostics,
        summary,
    })
}

fn compute_best_label_dir(
    dir_i: Vec3,
    self_idx: usize,
    all_dirs: &[(usize, usize, Vec3)],
    outward_normal: Vec3,
) -> Vec3 {
    let (t, b) = dir_i.orthonormal_basis();
    let samples = 36;
    let mut best_dir = t;
    let mut best_score = f32::NEG_INFINITY;

    for s in 0..samples {
        let ang = (s as f32) * TAU / (samples as f32);
        let cand = (t * ang.cos() + b * ang.sin()).normalize();

        let mut min_away = 2.0_f32;
        for (j, &(_, _, dj)) in all_dirs.iter().enumerate() {
            if j == self_idx {
                continue;
            }
            let away = -cand.dot(dj);
            if away < min_away {
                min_away = away;
            }
        }
        if all_dirs.len() <= 1 {
            min_away = 0.0;
        }

        let outward_bonus = 0.35 * cand.dot(outward_normal);
        let score = min_away + outward_bonus;
        if score > best_score {
            best_score = score;
            best_dir = cand;
        }
    }

    best_dir
}

fn build_cut_groups(edges: &mut [SolvedEdge], tol_mm: f32) -> Vec<CutGroup> {
    let mut idx_sorted: Vec<usize> = (0..edges.len()).collect();
    idx_sorted.sort_by(|&a, &b| {
        edges[b]
            .cut_length_mm
            .partial_cmp(&edges[a].cut_length_mm)
            .unwrap_or(std::cmp::Ordering::Equal)
    });

    let mut groups: Vec<Vec<usize>> = Vec::new();
    for idx in idx_sorted {
        let len = edges[idx].cut_length_mm;
        if let Some(last) = groups.last_mut() {
            let anchor = edges[last[0]].cut_length_mm;
            if (anchor - len).abs() <= tol_mm {
                last.push(idx);
                continue;
            }
        }
        groups.push(vec![idx]);
    }

    let mut out = Vec::with_capacity(groups.len());
    for (gi, members) in groups.into_iter().enumerate() {
        let gid = group_label(gi);
        let mut sum = 0.0_f32;
        let mut mn = f32::INFINITY;
        let mut mx = f32::NEG_INFINITY;
        let mut edge_ids = Vec::with_capacity(members.len());
        for &ei in &members {
            let l = edges[ei].cut_length_mm;
            sum += l;
            mn = mn.min(l);
            mx = mx.max(l);
            edges[ei].cut_group = gid.clone();
            edge_ids.push(edges[ei].id.clone());
        }
        let avg = sum / (members.len() as f32);
        out.push(CutGroup {
            group_id: gid,
            nominal_length_mm: round1(avg),
            min_length_mm: round1(mn),
            max_length_mm: round1(mx),
            count: members.len(),
            edge_ids,
        });
    }
    out
}

fn group_label(idx: usize) -> String {
    let mut n = idx;
    let mut chars = Vec::new();
    loop {
        chars.push((b'A' + (n % 26) as u8) as char);
        if n < 26 {
            break;
        }
        n = n / 26 - 1;
    }
    chars.reverse();
    chars.into_iter().collect()
}

#[inline]
fn round1(v: f32) -> f32 {
    (v * 10.0).round() / 10.0
}

#[inline]
fn round2(v: f32) -> f32 {
    (v * 100.0).round() / 100.0
}
