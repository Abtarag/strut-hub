use crate::math::{segment_segment_distance, Vec3};
use crate::mesh::graph::PreparedGraph;
use serde::{Deserialize, Serialize};
use std::f32::consts::{PI, TAU};

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct FrameParams {
    /// Target physical size (mm) of the largest bounding-box axis of the finished structure.
    pub target_size_mm: f32,
    /// Outer diameter (mm) of the pipe or dowel stock.
    pub pipe_od_mm: f32,
    /// Fit clearance (mm) added to pipe OD for the internal socket bore diameter.
    pub fit_clearance_mm: f32,
    /// Sleeve wall thickness (mm) around each pipe bore.
    pub wall_thickness_mm: f32,
    /// How deep the pipe seats inside the female socket past the pipe stop (mm).
    pub engagement_depth_mm: f32,
    /// Smooth-union fillet blend radius (mm) where sleeves meet the hub core.
    pub fillet_radius_mm: f32,
    /// Extra spacing margin (mm) between adjacent internal bores at acute angles.
    pub extra_clearance_mm: f32,
    /// Optional transverse bolt/screw hole diameter through sleeves (0 = disabled).
    pub fastener_hole_mm: f32,
    /// Add 3D-printable debossed connector/branch IDs on sleeves.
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
}

impl Default for FrameParams {
    fn default() -> Self {
        Self {
            target_size_mm: 1200.0,
            pipe_od_mm: 21.34, // US 1/2" Schedule 40 PVC OD
            fit_clearance_mm: 0.30,
            wall_thickness_mm: 3.2,
            engagement_depth_mm: 26.0,
            fillet_radius_mm: 6.5,
            extra_clearance_mm: 1.0,
            fastener_hole_mm: 0.0,
            enable_labels: true,
            enable_branch1_ring: true,
            enable_flat_base: true,
            printer_bed_mm: 220.0,
            cut_group_tolerance_mm: 0.5,
            stock_length_mm: 3048.0, // 10 ft standard PVC pipe
            saw_kerf_mm: 3.0,
            voxel_size_mm: 0.0,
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
    /// Unit direction vector from this connector vertex toward the remote vertex.
    pub dir: [f32; 3],
    /// Optimal outward unit radial direction (perpendicular to `dir`) for placing the debossed label.
    pub label_dir: [f32; 3],
    /// Distance from mathematical vertex to internal pipe stop (mm).
    pub stop_offset_mm: f32,
    /// Distance from mathematical vertex to outer sleeve mouth (mm).
    pub sleeve_tip_mm: f32,
    /// Minimum angle (degrees) between this branch and any sibling branch at this connector.
    pub min_sibling_angle_deg: f32,
    /// Physical text engraved on this branch (e.g. "C3-1" for branch 1, "2" for branch 2).
    pub label_text: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ConnectorSpec {
    /// 0-based index in `SolvedFrame.connectors`.
    pub index: usize,
    /// Human-readable Connector ID ("C1", "C2", ...).
    pub id: String,
    /// Physical 3D position in mm (Z-up, base at Z = 0).
    pub position: [f32; 3],
    /// Estimated outward mesh normal at this vertex.
    pub outward_normal: [f32; 3],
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
pub struct SolvedEdge {
    pub index: usize,
    pub id: String, // "E1", "E2", ...
    pub from_connector_idx: usize,
    pub from_connector_id: String,
    pub from_branch: usize,
    pub to_connector_idx: usize,
    pub to_connector_id: String,
    pub to_branch: usize,
    /// Mathematical vertex-to-vertex length (mm).
    pub raw_length_mm: f32,
    /// Compensated physical cut length (mm): `raw - stop_a - stop_b`.
    pub cut_length_mm: f32,
    /// Remaining exposed pipe between opposing sleeve mouths (mm): `raw - tip_a - tip_b`.
    pub sleeve_gap_mm: f32,
    /// Offset subtracted at `from` connector (mm).
    pub from_offset_mm: f32,
    /// Offset subtracted at `to` connector (mm).
    pub to_offset_mm: f32,
    /// Cut group letter ("A", "B", ...).
    pub cut_group: String,
    /// Status: "ok" | "warn" | "error".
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
    pub edges: Vec<SolvedEdge>,
    pub cut_groups: Vec<CutGroup>,
    pub stock_plan: Vec<StockPipePlan>,
    pub diagnostics: Vec<Diagnostic>,
    pub summary: FrameSummary,
}

pub fn solve_frame(graph: &PreparedGraph, params: &FrameParams) -> Result<SolvedFrame, String> {
    if graph.vertices.is_empty() || graph.edges.is_empty() {
        return Err("Graph has no vertices or edges to solve.".to_string());
    }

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
    let physical_size = raw_size * scale;

    // 2. Canonical bottom-to-top spatial ordering of connectors (C1..CN)
    let mut order: Vec<usize> = (0..scaled_verts.len()).collect();
    order.sort_by(|&a, &b| {
        let va = scaled_verts[a];
        let vb = scaled_verts[b];
        // Quantize Z into 2mm bands so vertices on the same horizontal ring sort cleanly by angle
        let za = (va.z / 2.0).round() as i32;
        let zb = (vb.z / 2.0).round() as i32;
        za.cmp(&zb).then_with(|| {
            let ang_a = va.y.atan2(va.x);
            let ang_b = vb.y.atan2(vb.x);
            ang_a.partial_cmp(&ang_b).unwrap_or(std::cmp::Ordering::Equal)
        })
    });

    let mut old_to_conn = vec![0usize; scaled_verts.len()];
    for (new_idx, &old_idx) in order.iter().enumerate() {
        old_to_conn[old_idx] = new_idx;
    }

    let positions: Vec<Vec3> = order.iter().map(|&i| scaled_verts[i]).collect();
    let normals: Vec<Vec3> = order
        .iter()
        .map(|&i| raw_norms.get(i).copied().unwrap_or(Vec3::Z).normalize_or(Vec3::Z))
        .collect();

    // Remap edges to canonical connector indices
    let mut mapped_edges: Vec<[usize; 2]> = graph
        .edges
        .iter()
        .map(|&[u, v]| {
            let cu = old_to_conn[u];
            let cv = old_to_conn[v];
            if cu < cv { [cu, cv] } else { [cv, cu] }
        })
        .collect();
    mapped_edges.sort_unstable();

    // Build adjacency: connector_idx -> list of (edge_index, neighbor_connector_idx)
    let n_conn = positions.len();
    let mut adj: Vec<Vec<(usize, usize)>> = vec![Vec::new(); n_conn];
    for (ei, &[u, v]) in mapped_edges.iter().enumerate() {
        adj[u].push((ei, v));
        adj[v].push((ei, u));
    }

    // 3. Female-socket clearance math
    let bore_radius = (params.pipe_od_mm + params.fit_clearance_mm) * 0.5;
    let outer_radius = bore_radius + params.wall_thickness_mm;
    let sep_wall = (params.wall_thickness_mm * 0.7).max(1.6);
    let effective_clear_radius = bore_radius + sep_wall * 0.5;
    let d_min = (outer_radius * 0.65).max(3.5);
    let extra_c = params.extra_clearance_mm.max(0.0);

    // Pre-order branches canonically at each connector so we know every (connector, edge) -> branch_index (1-based)
    let mut branch_order_per_conn: Vec<Vec<(usize, usize, Vec3)>> = Vec::with_capacity(n_conn);
    let mut edge_branch_lookup: Vec<(usize, usize)> = vec![(0, 0); mapped_edges.len()]; // (from_branch, to_branch)

    for ci in 0..n_conn {
        let pos = positions[ci];
        let nrm = normals[ci];
        let (ref_t, ref_b) = nrm.orthonormal_basis();

        let mut dirs: Vec<(usize, usize, Vec3)> = adj[ci]
            .iter()
            .map(|&(ei, nb)| (ei, nb, (positions[nb] - pos).normalize_or(Vec3::Z)))
            .collect();

        // Sort deterministically: clockwise azimuth around outward normal, then Z elevation
        dirs.sort_by(|a, b| {
            let ang_a = a.2.dot(ref_b).atan2(a.2.dot(ref_t));
            let ang_b = b.2.dot(ref_b).atan2(b.2.dot(ref_t));
            ang_a
                .partial_cmp(&ang_b)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| a.2.z.partial_cmp(&b.2.z).unwrap_or(std::cmp::Ordering::Equal))
        });

        for (bi, &(ei, _nb, _dir)) in dirs.iter().enumerate() {
            let b_num = bi + 1;
            if mapped_edges[ei][0] == ci {
                edge_branch_lookup[ei].0 = b_num;
            } else {
                edge_branch_lookup[ei].1 = b_num;
            }
        }
        branch_order_per_conn.push(dirs);
    }

    // 4. Solve offsets, label outward directions, and connector specs
    let mut connectors: Vec<ConnectorSpec> = Vec::with_capacity(n_conn);
    let mut edge_offsets: Vec<(f32, f32, f32, f32)> = vec![(0.0, 0.0, 0.0, 0.0); mapped_edges.len()]; // (stop_u, stop_v, tip_u, tip_v)
    let mut diagnostics: Vec<Diagnostic> = Vec::new();
    let mut global_min_angle = 180.0_f32;

    for ci in 0..n_conn {
        let conn_id = format!("C{}", ci + 1);
        let dirs = &branch_order_per_conn[ci];
        let deg = dirs.len();
        let mut branches = Vec::with_capacity(deg);
        let mut conn_min_angle = 180.0_f32;
        let mut max_tip = 0.0_f32;
        let mut c_min = Vec3::ZERO;
        let mut c_max = Vec3::ZERO;

        for (i, &(ei, nb, dir_i)) in dirs.iter().enumerate() {
            let mut stop_d = d_min;
            let mut branch_min_ang = 180.0_f32;

            for (j, &(_, _, dir_j)) in dirs.iter().enumerate() {
                if i == j {
                    continue;
                }
                let cos_th = dir_i.dot(dir_j).clamp(-1.0, 1.0);
                let theta = cos_th.acos();
                let deg_ang = theta.to_degrees();
                if deg_ang < branch_min_ang {
                    branch_min_ang = deg_ang;
                }
                if theta < PI - 0.01 {
                    let half = (theta * 0.5).max(0.035); // clamp at ~2 deg to avoid Inf
                    let d_clear = effective_clear_radius / half.tan() + extra_c / (2.0 * half.sin());
                    if d_clear > stop_d {
                        stop_d = d_clear;
                    }
                }
            }

            conn_min_angle = conn_min_angle.min(branch_min_ang);
            let tip_d = stop_d + params.engagement_depth_mm;
            max_tip = max_tip.max(tip_d);

            let tip_pt = dir_i * tip_d;
            c_min = c_min.min(tip_pt - Vec3::new(outer_radius, outer_radius, outer_radius));
            c_max = c_max.max(tip_pt + Vec3::new(outer_radius, outer_radius, outer_radius));

            // Optimal outward circumferential direction for debossed label on this branch
            let label_dir = compute_best_label_dir(dir_i, i, dirs, normals[ci]);

            let branch_index = i + 1;
            let label_text = if branch_index == 1 {
                format!("{}-1", conn_id)
            } else {
                format!("{}", branch_index)
            };

            let target_branch = if mapped_edges[ei][0] == ci {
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
                dir: dir_i.to_array(),
                label_dir: label_dir.to_array(),
                stop_offset_mm: round2(stop_d),
                sleeve_tip_mm: round2(tip_d),
                min_sibling_angle_deg: round1(branch_min_ang),
                label_text,
            });
        }

        global_min_angle = global_min_angle.min(conn_min_angle);
        let span = c_max - c_min;
        let approx_span = span.x.max(span.y).max(span.z);

        let mut status = "ok".to_string();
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

        connectors.push(ConnectorSpec {
            index: ci,
            id: conn_id,
            position: positions[ci].to_array(),
            outward_normal: normals[ci].to_array(),
            branches,
            min_angle_deg: round1(conn_min_angle),
            max_radius_mm: round2(max_tip),
            approx_span_mm: round1(approx_span),
            status,
        });
    }

    // 5. Build SolvedEdges & check short-strut / sleeve-collision errors
    let mut edges: Vec<SolvedEdge> = Vec::with_capacity(mapped_edges.len());
    let mut total_cut_length = 0.0_f32;
    let mut min_cut = f32::INFINITY;
    let mut max_cut = 0.0_f32;

    for (ei, &[u, v]) in mapped_edges.iter().enumerate() {
        let raw_len = (positions[v] - positions[u]).length();
        let (stop_u, stop_v, tip_u, tip_v) = edge_offsets[ei];
        let cut_len = raw_len - stop_u - stop_v;
        let sleeve_gap = raw_len - tip_u - tip_v;
        let edge_id = format!("E{}", ei + 1);
        let (b_from, b_to) = edge_branch_lookup[ei];

        let (status, note) = if cut_len <= 2.0 {
            connectors[u].status = "error".to_string();
            connectors[v].status = "error".to_string();
            diagnostics.push(Diagnostic {
                severity: "error".to_string(),
                code: "NEGATIVE_CUT".to_string(),
                message: format!(
                    "{} ({}.{} ↔ {}.{}) has cut length {:.1} mm — connectors overlap. Increase model scale or reduce pipe OD.",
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
                    "{} ({}.{} ↔ {}.{}) sleeves collide by {:.1} mm. Increase model scale or shorten engagement depth.",
                    edge_id, connectors[u].id, b_from, connectors[v].id, b_to, -sleeve_gap
                ),
                connector_indices: vec![u, v],
                edge_indices: vec![ei],
            });
            ("error".to_string(), format!("Sleeves collide ({:.1} mm)", sleeve_gap))
        } else if sleeve_gap < 15.0 {
            if connectors[u].status == "ok" {
                connectors[u].status = "warn".to_string();
            }
            if connectors[v].status == "ok" {
                connectors[v].status = "warn".to_string();
            }
            ("warn".to_string(), format!("Tight gap ({:.1} mm exposed)", sleeve_gap))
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
            from_branch: b_from,
            to_connector_idx: v,
            to_connector_id: connectors[v].id.clone(),
            to_branch: b_to,
            raw_length_mm: round2(raw_len),
            cut_length_mm: round2(cut_len),
            sleeve_gap_mm: round2(sleeve_gap),
            from_offset_mm: round2(stop_u),
            to_offset_mm: round2(stop_v),
            cut_group: String::new(),
            status,
            status_note: note,
        });
    }

    // 6. Mid-span non-adjacent strut collision check (safe for <= 800 edges)
    if edges.len() <= 800 {
        let min_clear = params.pipe_od_mm + 1.0;
        let mut midspan_hits = 0usize;
        for i in 0..edges.len() {
            let [u1, v1] = mapped_edges[i];
            let p1 = positions[u1];
            let q1 = positions[v1];
            for j in (i + 1)..edges.len() {
                let [u2, v2] = mapped_edges[j];
                if u1 == u2 || u1 == v2 || v1 == u2 || v1 == v2 {
                    continue; // adjacent edges share a connector
                }
                let (dist, _, _) = segment_segment_distance(p1, q1, positions[u2], positions[v2]);
                if dist < min_clear {
                    midspan_hits += 1;
                    if midspan_hits <= 8 {
                        diagnostics.push(Diagnostic {
                            severity: "warn".to_string(),
                            code: "MIDSPAN_COLLISION".to_string(),
                            message: format!(
                                "Non-adjacent struts {} and {} pass within {:.1} mm (< {:.1} mm pipe OD).",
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

    // 7. Complexity & Rigidity Advisories
    if connectors.len() > 40 || edges.len() > 120 {
        diagnostics.push(Diagnostic {
            severity: "warn".to_string(),
            code: "HIGH_COMPLEXITY".to_string(),
            message: format!(
                "Large build ({} connectors, {} struts). Consider using Mesh Simplification for faster printing & assembly.",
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
            message: "Frame is under-constrained by Maxwell's rule (contains non-triangulated faces). Lower the Coplanar Merge Angle to keep diagonal bracing if extra rigidity is needed.".to_string(),
            connector_indices: vec![],
            edge_indices: vec![],
        });
    }

    // 8. Group cut lengths within tolerance into buckets (A, B, C, ...)
    let cut_groups = build_cut_groups(&mut edges, params.cut_group_tolerance_mm.max(0.05));

    // 9. 1D Cutting-Stock Optimizer (First-Fit Decreasing)
    let (stock_plan, total_waste) =
        build_stock_plan(&edges, params.stock_length_mm.max(100.0), params.saw_kerf_mm.max(0.0));

    let error_count = diagnostics.iter().filter(|d| d.severity == "error").count();
    let warning_count = diagnostics.iter().filter(|d| d.severity == "warn").count();

    let summary = FrameSummary {
        connector_count: connectors.len(),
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
        edges,
        cut_groups,
        stock_plan,
        diagnostics,
        summary,
    })
}

/// Find the circumferential direction perpendicular to `dir_i` that stays farthest from all sibling branches
/// and prefers facing along the outward mesh normal so debossed labels are unobstructed and readable.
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

        // Worst-case proximity to any sibling branch (higher means farther away from siblings)
        let mut min_away = 2.0_f32;
        for (j, &(_, _, dj)) in all_dirs.iter().enumerate() {
            if j == self_idx {
                continue;
            }
            // If dj points toward cand (dot > 0), that side is obstructed by sibling j!
            let away = -cand.dot(dj);
            if away < min_away {
                min_away = away;
            }
        }
        if all_dirs.len() <= 1 {
            min_away = 0.0;
        }

        // Secondary preference: face outward along mesh normal so labels are visible from outside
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

fn build_stock_plan(
    edges: &[SolvedEdge],
    stock_len: f32,
    kerf: f32,
) -> (Vec<StockPipePlan>, f32) {
    let mut items: Vec<(f32, String)> = edges
        .iter()
        .filter(|e| e.cut_length_mm > 0.5)
        .map(|e| (e.cut_length_mm, e.id.clone()))
        .collect();
    items.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));

    let mut bins: Vec<StockPipePlan> = Vec::new();
    for (len, eid) in items {
        let mut placed = false;
        for bin in &mut bins {
            let needed = if bin.cuts_mm.is_empty() { len } else { len + kerf };
            if bin.used_mm + needed <= stock_len + 1e-3 {
                bin.cuts_mm.push(round1(len));
                bin.edge_ids.push(eid.clone());
                bin.used_mm = round1(bin.used_mm + needed);
                bin.waste_mm = round1((stock_len - bin.used_mm).max(0.0));
                placed = true;
                break;
            }
        }
        if !placed {
            let used = round1(len);
            let waste = round1((stock_len - used).max(0.0));
            bins.push(StockPipePlan {
                pipe_index: bins.len() + 1,
                cuts_mm: vec![used],
                edge_ids: vec![eid],
                used_mm: used,
                waste_mm: waste,
            });
        }
    }

    let total_waste = bins.iter().map(|b| b.waste_mm).sum();
    (bins, total_waste)
}

#[inline]
fn round1(v: f32) -> f32 {
    (v * 10.0).round() / 10.0
}

#[inline]
fn round2(v: f32) -> f32 {
    (v * 100.0).round() / 100.0
}
