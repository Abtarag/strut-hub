use crate::math::Vec3;
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct StabilityReport {
    /// 3D Center of Mass in physical mm (Z-up).
    pub center_of_mass_mm: [f32; 3],
    /// 2D ground-plane (XY) convex hull polygon of base-contact vertices (`Z <= 8 mm`).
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
    /// True if BOTH endpoints were already placed in earlier steps (a rigid loop-closing strut!).
    pub is_closing_strut: bool,
}

/// Compute a practical bottom-to-top assembly order starting from ground-contact connectors
/// and identify loop-closing struts where both endpoints are already anchored.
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

    // Start BFS/priority expansion from lowest-Z ground vertices
    let mut visited_v = vec![false; n_v];
    let mut placed_e = vec![false; n_e];
    let mut steps: Vec<AssemblyStep> = Vec::with_capacity(n_e);
    let mut is_closing = vec![false; n_e];

    // Order all vertices by ascending Z so disconnected components also start at their lowest point
    let mut z_order: Vec<usize> = (0..n_v).collect();
    z_order.sort_by(|&a, &b| {
        positions[a]
            .z
            .partial_cmp(&positions[b].z)
            .unwrap_or(std::cmp::Ordering::Equal)
    });

    let mut frontier: VecDeque<usize> = VecDeque::new();

    for &seed in &z_order {
        if visited_v[seed] {
            continue;
        }
        visited_v[seed] = true;
        frontier.push_back(seed);

        while !frontier.is_empty() {
            // Sort current frontier by ascending Z so we build layer-by-layer from bottom up
            let mut layer: Vec<usize> = frontier.drain(..).collect();
            layer.sort_by(|&a, &b| {
                positions[a]
                    .z
                    .partial_cmp(&positions[b].z)
                    .unwrap_or(std::cmp::Ordering::Equal)
            });

            // Pass 1: attach edges that introduce a NEW vertex (easy open insertion!)
            // Pass 2: attach horizontal/ring edges closing between already-visited vertices in this layer
            let mut deferred_closing: Vec<usize> = Vec::new();

            for &u in &layer {
                // Sort incident edges by neighbor Z ascending
                let mut inc = adj[u].clone();
                inc.sort_by(|a, b| {
                    positions[a.1]
                        .z
                        .partial_cmp(&positions[b.1].z)
                        .unwrap_or(std::cmp::Ordering::Equal)
                });

                for (ei, v) in inc {
                    if placed_e[ei] {
                        continue;
                    }
                    if !visited_v[v] {
                        visited_v[v] = true;
                        placed_e[ei] = true;
                        frontier.push_back(v);
                        let new_conns = if steps.is_empty() { vec![u, v] } else { vec![v] };
                        steps.push(AssemblyStep {
                            step: steps.len() + 1,
                            edge_index: ei,
                            new_connectors: new_conns,
                            is_closing_strut: false,
                        });
                    } else {
                        deferred_closing.push(ei);
                    }
                }
            }

            for ei in deferred_closing {
                if placed_e[ei] {
                    continue;
                }
                placed_e[ei] = true;
                is_closing[ei] = true;
                steps.push(AssemblyStep {
                    step: steps.len() + 1,
                    edge_index: ei,
                    new_connectors: Vec::new(),
                    is_closing_strut: true,
                });
            }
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

    // Approximate relative masses: hub mass ~ 0.12 * OD^2, pipe linear mass ~ 0.015 * OD per mm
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

    // Find ground-contact vertices (within 8 mm of lowest Z, or 1% of height)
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

/// Andrew's Monotone Chain 2D convex hull returning CCW vertices.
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

/// Signed margin (mm) of point `p` relative to a CCW 2D convex polygon.
/// Positive = inside polygon; Negative = outside polygon (distance to closest edge/vertex).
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
        // For CCW polygon, inward normal is (-ey, ex) / elen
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
