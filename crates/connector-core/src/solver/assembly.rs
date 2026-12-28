use crate::math::Vec3;
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct StabilityReport {
    /// 3D Center of Mass in physical mm (Z-up).
    pub center_of_mass_mm: [f32; 3],
    /// 2D ground-plane (XY) convex hull polygon of base-contact vertices (`Z <= tol`).
    pub support_polygon_xy: Vec<[f32; 2]>,
    /// Number of connectors resting on the ground plane.
    pub ground_contact_count: usize,
    /// True if projected CoM lies inside (or on) the 2D support polygon.
    pub is_stable: bool,
    /// Signed distance (mm) from projected CoM to nearest edge of support polygon
    /// (positive = safely inside, negative = overhangs outside base!).
    pub stability_margin_mm: f32,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct AssemblyStep {
    /// 1-based step number.
    pub step: usize,
    /// Edge index added at this step.
    pub edge_index: usize,
    /// Connectors newly introduced at this step (0, 1, or 2).
    pub new_connectors: Vec<usize>,
    /// True if BOTH endpoints were already anchored by >=2 prior struts (a true rigid loop-closing strut!).
    pub is_closing_strut: bool,
}

/// Compute a structurally rigid bottom-to-top assembly order:
///
/// 1. Always complete EVERY available edge connecting already-placed connectors FIRST
///    (locking triangles/loops for immediate rigidity before introducing any new hub).
/// 2. Only when zero edges remain between already-placed hubs, introduce the single next
///    unplaced hub with the MOST connections back into the already-built structure
///    (preferring lowest Z on ties), then immediately return to step 1 to lock all its edges!
pub fn compute_assembly_plan(
    positions: &[Vec3],
    edges: &[[usize; 2]],
) -> (Vec<AssemblyStep>, Vec<bool>) {
    let n_v = positions.len();
    let n_e = edges.len();
    if n_v == 0 || n_e == 0 {
        return (Vec::new(), Vec::new());
    }

    let mut adj: Vec<Vec<(usize, usize)>> = vec![Vec::new(); n_v];
    for (ei, &[u, v]) in edges.iter().enumerate() {
        adj[u].push((ei, v));
        adj[v].push((ei, u));
    }

    let mut placed_v = vec![false; n_v];
    let mut placed_deg = vec![0usize; n_v];
    let mut placed_e = vec![false; n_e];
    let mut steps: Vec<AssemblyStep> = Vec::with_capacity(n_e);
    let mut is_closing = vec![false; n_e];

    while steps.len() < n_e {
        // Priority 1: ALWAYS complete any unplaced edge whose BOTH endpoints are already placed!
        let mut best_ready_edge: Option<(usize, f32, f32)> = None; // (edge_idx, avg_z, len)
        for (ei, &[u, v]) in edges.iter().enumerate() {
            if placed_e[ei] {
                continue;
            }
            if placed_v[u] && placed_v[v] {
                let avg_z = (positions[u].z + positions[v].z) * 0.5;
                let len = (positions[v] - positions[u]).length();
                let replace = match best_ready_edge {
                    None => true,
                    Some((_, bz, bl)) => avg_z < bz - 1.0 || ((avg_z - bz).abs() <= 1.0 && len < bl),
                };
                if replace {
                    best_ready_edge = Some((ei, avg_z, len));
                }
            }
        }

        if let Some((ei, _, _)) = best_ready_edge {
            let [u, v] = edges[ei];
            placed_e[ei] = true;
            // True hard-to-insert rigid loop closure: BOTH endpoints are already fixed by >= 2 struts
            let rigid_closure = placed_deg[u] >= 2 && placed_deg[v] >= 2;
            is_closing[ei] = rigid_closure;
            placed_deg[u] += 1;
            placed_deg[v] += 1;
            steps.push(AssemblyStep {
                step: steps.len() + 1,
                edge_index: ei,
                new_connectors: Vec::new(),
                is_closing_strut: rigid_closure,
            });
            continue;
        }

        // Priority 2: Introduce the single best unplaced vertex adjacent to the built structure.
        // Maximize number of connections back into already-placed hubs (locks triangles immediately!),
        // breaking ties by lowest Z (bottom-up gravity stability).
        let mut best_frontier: Option<(usize, usize, f32, usize)> = None; // (v, links_to_placed, z, best_edge)
        for v in 0..n_v {
            if placed_v[v] {
                continue;
            }
            let mut links = 0usize;
            let mut best_anchor_edge: Option<(usize, f32)> = None;
            for &(ei, nb) in &adj[v] {
                if !placed_e[ei] && placed_v[nb] {
                    links += 1;
                    let nb_z = positions[nb].z;
                    if best_anchor_edge.map_or(true, |(_, bz)| nb_z < bz) {
                        best_anchor_edge = Some((ei, nb_z));
                    }
                }
            }
            if links > 0 {
                let vz = positions[v].z;
                let (ei, _) = best_anchor_edge.unwrap();
                let better = match best_frontier {
                    None => true,
                    Some((_, b_links, bz, _)) => {
                        // Strongly prefer vertices forming immediate triangles (>=2 links) while
                        // still keeping growth bottom-to-top within similar Z bands (within 25mm)
                        if (vz - bz).abs() > 25.0 {
                            vz < bz
                        } else if links != b_links {
                            links > b_links
                        } else {
                            vz < bz
                        }
                    }
                };
                if better {
                    best_frontier = Some((v, links, vz, ei));
                }
            }
        }

        if let Some((new_v, _, _, ei)) = best_frontier {
            let [u, v] = edges[ei];
            placed_v[new_v] = true;
            placed_e[ei] = true;
            placed_deg[u] += 1;
            placed_deg[v] += 1;
            steps.push(AssemblyStep {
                step: steps.len() + 1,
                edge_index: ei,
                new_connectors: vec![new_v],
                is_closing_strut: false,
            });
            continue;
        }

        // Priority 3: Start a new connected component (or initial seed) at the lowest-Z edge!
        let mut best_seed: Option<(usize, f32, f32)> = None; // (edge_idx, max_z, avg_z)
        for (ei, &[u, v]) in edges.iter().enumerate() {
            if placed_e[ei] {
                continue;
            }
            let max_z = positions[u].z.max(positions[v].z);
            let avg_z = (positions[u].z + positions[v].z) * 0.5;
            if best_seed.map_or(true, |(_, bm, ba)| max_z < bm - 1.0 || ((max_z - bm).abs() <= 1.0 && avg_z < ba)) {
                best_seed = Some((ei, max_z, avg_z));
            }
        }

        if let Some((ei, _, _)) = best_seed {
            let [u, v] = edges[ei];
            let mut new_conns = Vec::new();
            if !placed_v[u] {
                placed_v[u] = true;
                new_conns.push(u);
            }
            if !placed_v[v] {
                placed_v[v] = true;
                new_conns.push(v);
            }
            placed_e[ei] = true;
            placed_deg[u] += 1;
            placed_deg[v] += 1;
            steps.push(AssemblyStep {
                step: steps.len() + 1,
                edge_index: ei,
                new_connectors: new_conns,
                is_closing_strut: false,
            });
        } else {
            break;
        }
    }

    (steps, is_closing)
}

/// Compute 3D Center of Mass (weighted by pipe length + connector hub mass) and
/// test stability against the 2D convex hull of ground-contact vertices.
pub fn compute_stability(
    positions: &[Vec3],
    edges: &[[usize; 2]],
    pipe_od_mm: f32,
) -> StabilityReport {
    if positions.is_empty() {
        return StabilityReport {
            center_of_mass_mm: [0.0, 0.0, 0.0],
            support_polygon_xy: Vec::new(),
            ground_contact_count: 0,
            is_stable: false,
            stability_margin_mm: 0.0,
        };
    }

    let hub_mass = (pipe_od_mm * pipe_od_mm * 0.12).max(10.0);
    let pipe_mass_per_mm = (pipe_od_mm * 0.015).max(0.15);

    let mut weighted_sum = Vec3::ZERO;
    let mut total_mass = 0.0_f32;

    for &p in positions {
        weighted_sum += p * hub_mass;
        total_mass += hub_mass;
    }
    for &[u, v] in edges {
        let mid = (positions[u] + positions[v]) * 0.5;
        let len = (positions[v] - positions[u]).length();
        let m = len * pipe_mass_per_mm;
        weighted_sum += mid * m;
        total_mass += m;
    }

    let com = if total_mass > 1e-5 {
        weighted_sum / total_mass
    } else {
        Vec3::ZERO
    };

    let mut min_z = f32::INFINITY;
    let mut max_z = f32::NEG_INFINITY;
    for &p in positions {
        min_z = min_z.min(p.z);
        max_z = max_z.max(p.z);
    }
    let ground_tol = ((max_z - min_z) * 0.015).clamp(5.0, 15.0);
    let ground_pts: Vec<[f32; 2]> = positions
        .iter()
        .filter(|p| p.z <= min_z + ground_tol)
        .map(|p| [p.x, p.y])
        .collect();

    let hull = convex_hull_2d(&ground_pts);
    let (is_stable, margin) = point_in_convex_polygon_margin([com.x, com.y], &hull);

    StabilityReport {
        center_of_mass_mm: [round1(com.x), round1(com.y), round1(com.z)],
        support_polygon_xy: hull.into_iter().map(|[x, y]| [round1(x), round1(y)]).collect(),
        ground_contact_count: ground_pts.len(),
        is_stable,
        stability_margin_mm: round1(margin),
    }
}

fn convex_hull_2d(points: &[[f32; 2]]) -> Vec<[f32; 2]> {
    if points.len() <= 2 {
        return points.to_vec();
    }
    let mut pts = points.to_vec();
    pts.sort_by(|a, b| {
        a[0].partial_cmp(&b[0])
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a[1].partial_cmp(&b[1]).unwrap_or(std::cmp::Ordering::Equal))
    });
    pts.dedup_by(|a, b| (a[0] - b[0]).abs() < 1e-2 && (a[1] - b[1]).abs() < 1e-2);
    if pts.len() <= 2 {
        return pts;
    }

    let cross = |o: [f32; 2], a: [f32; 2], b: [f32; 2]| -> f32 {
        (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])
    };

    let mut lower: Vec<[f32; 2]> = Vec::new();
    for &p in &pts {
        while lower.len() >= 2 && cross(lower[lower.len() - 2], lower[lower.len() - 1], p) <= 0.0 {
            lower.pop();
        }
        lower.push(p);
    }

    let mut upper: Vec<[f32; 2]> = Vec::new();
    for &p in pts.iter().rev() {
        while upper.len() >= 2 && cross(upper[upper.len() - 2], upper[upper.len() - 1], p) <= 0.0 {
            upper.pop();
        }
        upper.push(p);
    }

    lower.pop();
    upper.pop();
    lower.extend(upper);
    lower
}

fn point_in_convex_polygon_margin(p: [f32; 2], poly: &[[f32; 2]]) -> (bool, f32) {
    if poly.is_empty() {
        return (false, 0.0);
    }
    if poly.len() == 1 {
        let d = ((p[0] - poly[0][0]).powi(2) + (p[1] - poly[0][1]).powi(2)).sqrt();
        return (d < 5.0, -d);
    }
    if poly.len() == 2 {
        let d = point_segment_dist_2d(p, poly[0], poly[1]);
        return (d < 5.0, -d);
    }

    let mut min_signed_edge = f32::INFINITY;
    let mut min_outside_dist = f32::INFINITY;
    let mut inside = true;

    for i in 0..poly.len() {
        let a = poly[i];
        let b = poly[(i + 1) % poly.len()];
        let ex = b[0] - a[0];
        let ey = b[1] - a[1];
        let elen = (ex * ex + ey * ey).sqrt();
        if elen < 1e-5 {
            continue;
        }
        let signed = ((p[0] - a[0]) * (-ey) + (p[1] - a[1]) * ex) / elen;
        if signed < 0.0 {
            inside = false;
        }
        if signed < min_signed_edge {
            min_signed_edge = signed;
        }
        let seg_d = point_segment_dist_2d(p, a, b);
        if seg_d < min_outside_dist {
            min_outside_dist = seg_d;
        }
    }

    if inside {
        (true, min_signed_edge.max(0.0))
    } else {
        (false, -min_outside_dist)
    }
}

fn point_segment_dist_2d(p: [f32; 2], a: [f32; 2], b: [f32; 2]) -> f32 {
    let dx = b[0] - a[0];
    let dy = b[1] - a[1];
    let l2 = dx * dx + dy * dy;
    if l2 < 1e-8 {
        return ((p[0] - a[0]).powi(2) + (p[1] - a[1]).powi(2)).sqrt();
    }
    let t = (((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2).clamp(0.0, 1.0);
    let qx = a[0] + t * dx;
    let qy = a[1] + t * dy;
    ((p[0] - qx).powi(2) + (p[1] - qy).powi(2)).sqrt()
}

#[inline]
fn round1(v: f32) -> f32 {
    (v * 10.0).round() / 10.0
}
