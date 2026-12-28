use crate::math::Vec3;
use rustc_hash::{FxHashMap, FxHashSet};
use std::cmp::Ordering;
use std::collections::BinaryHeap;

/// Symmetric 4x4 error quadric stored as 10 f64 entries (upper triangle).
#[derive(Clone, Copy, Debug, Default)]
struct Quadric {
    m: [f64; 10],
}

impl Quadric {
    fn from_plane(a: f64, b: f64, c: f64, d: f64) -> Self {
        Self {
            m: [
                a * a, a * b, a * c, a * d,
                       b * b, b * c, b * d,
                              c * c, c * d,
                                     d * d,
            ],
        }
    }

    fn add(self, rhs: Self) -> Self {
        let mut m = [0.0; 10];
        for i in 0..10 {
            m[i] = self.m[i] + rhs.m[i];
        }
        Self { m }
    }

    fn evaluate(self, v: Vec3) -> f64 {
        let (x, y, z) = (v.x as f64, v.y as f64, v.z as f64);
        let q = self.m;
        (q[0] * x * x
            + 2.0 * q[1] * x * y
            + 2.0 * q[2] * x * z
            + 2.0 * q[3] * x
            + q[4] * y * y
            + 2.0 * q[5] * y * z
            + 2.0 * q[6] * y
            + q[7] * z * z
            + 2.0 * q[8] * z
            + q[9])
            .max(0.0)
    }

    /// Solve Q_3x3 * v = -b for optimal contraction point, or fall back to best of endpoints/midpoint.
    fn optimal_point(self, v0: Vec3, v1: Vec3) -> (Vec3, f64) {
        let q = self.m;
        let a00 = q[0]; let a01 = q[1]; let a02 = q[2];
        let a11 = q[4]; let a12 = q[5];
        let a22 = q[7];

        let det = a00 * (a11 * a22 - a12 * a12)
            - a01 * (a01 * a22 - a12 * a02)
            + a02 * (a01 * a12 - a11 * a02);

        let mid = (v0 + v1) * 0.5;
        let mut best_p = mid;
        let mut best_err = self.evaluate(mid);

        for cand in [v0, v1] {
            let e = self.evaluate(cand);
            if e < best_err {
                best_err = e;
                best_p = cand;
            }
        }

        if det.abs() > 1e-10 {
            let bx = -q[3];
            let by = -q[6];
            let bz = -q[8];

            let c00 = a11 * a22 - a12 * a12;
            let c01 = -(a01 * a22 - a12 * a02);
            let c02 = a01 * a12 - a11 * a02;
            let c11 = a00 * a22 - a02 * a02;
            let c12 = -(a00 * a12 - a01 * a02);
            let c22 = a00 * a11 - a01 * a01;

            let inv_det = 1.0 / det;
            let px = (c00 * bx + c01 * by + c02 * bz) * inv_det;
            let py = (c01 * bx + c11 * by + c12 * bz) * inv_det;
            let pz = (c02 * bx + c12 * by + c22 * bz) * inv_det;
            let p = Vec3::new(px as f32, py as f32, pz as f32);

            let edge_len = (v1 - v0).length();
            if p.x.is_finite()
                && p.y.is_finite()
                && p.z.is_finite()
                && (p - mid).length() <= edge_len * 1.5
            {
                let e = self.evaluate(p);
                if e < best_err {
                    best_err = e;
                    best_p = p;
                }
            }
        }

        (best_p, best_err)
    }
}

#[derive(Clone, Debug)]
struct CollapseCand {
    cost: f64,
    u: usize,
    v: usize,
    ver_u: u32,
    ver_v: u32,
    target_pos: Vec3,
}

impl PartialEq for CollapseCand {
    fn eq(&self, other: &Self) -> bool {
        self.cost == other.cost
    }
}
impl Eq for CollapseCand {}

impl PartialOrd for CollapseCand {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for CollapseCand {
    fn cmp(&self, other: &Self) -> Ordering {
        // Min-heap by cost
        other
            .cost
            .partial_cmp(&self.cost)
            .unwrap_or(Ordering::Equal)
    }
}

/// Garland-Heckbert QEM mesh decimation + optional short-edge collapse.
/// Preserves boundary creases via weighted boundary constraint planes.
pub fn simplify_mesh(
    verts: &[Vec3],
    tris: &[[usize; 3]],
    target_triangles: usize,
    min_edge_ratio: f32,
) -> (Vec<Vec3>, Vec<[usize; 3]>) {
    if tris.len() <= 4 || (target_triangles == 0 && min_edge_ratio <= 0.0) {
        return (verts.to_vec(), tris.to_vec());
    }
    if target_triangles > 0 && tris.len() <= target_triangles && min_edge_ratio <= 0.0 {
        return (verts.to_vec(), tris.to_vec());
    }

    let mut pos = verts.to_vec();
    let mut alive_v = vec![true; pos.len()];
    let mut ver_v = vec![0u32; pos.len()];
    let mut faces: Vec<[usize; 3]> = tris.to_vec();
    let mut alive_f = vec![true; faces.len()];
    let mut live_face_count = faces.len();

    let mut v_faces: Vec<Vec<usize>> = vec![Vec::new(); pos.len()];
    let mut edge_count: FxHashMap<(usize, usize), usize> = FxHashMap::default();
    let mut quadrics = vec![Quadric::default(); pos.len()];

    let mut bmin = pos[0];
    let mut bmax = pos[0];
    for &p in &pos {
        bmin = bmin.min(p);
        bmax = bmax.max(p);
    }
    let diag = (bmax - bmin).length().max(1e-4);
    let min_edge_len = if min_edge_ratio > 0.0 {
        diag * min_edge_ratio
    } else {
        0.0
    };

    for (fi, &[a, b, c]) in faces.iter().enumerate() {
        v_faces[a].push(fi);
        v_faces[b].push(fi);
        v_faces[c].push(fi);

        let n = (pos[b] - pos[a]).cross(pos[c] - pos[a]);
        let len = n.length();
        if len > 1e-10 {
            let nu = n / len;
            let d = -nu.dot(pos[a]);
            let q = Quadric::from_plane(nu.x as f64, nu.y as f64, nu.z as f64, d as f64);
            quadrics[a] = quadrics[a].add(q);
            quadrics[b] = quadrics[b].add(q);
            quadrics[c] = quadrics[c].add(q);
        }

        for (u, v) in [(a, b), (b, c), (c, a)] {
            let key = if u < v { (u, v) } else { (v, u) };
            *edge_count.entry(key).or_insert(0) += 1;
        }
    }

    // Add boundary preservation quadrics on open mesh edges
    for (fi, &[a, b, c]) in faces.iter().enumerate() {
        let _ = fi;
        let n = (pos[b] - pos[a]).cross(pos[c] - pos[a]).normalize_or(Vec3::Z);
        for (u, v) in [(a, b), (b, c), (c, a)] {
            let key = if u < v { (u, v) } else { (v, u) };
            if edge_count.get(&key).copied().unwrap_or(0) == 1 {
                let edge_dir = (pos[v] - pos[u]).normalize_or(Vec3::X);
                let bn = edge_dir.cross(n).normalize_or(Vec3::Z);
                let d = -bn.dot(pos[u]);
                let weight = 8.0;
                let q = Quadric::from_plane(
                    bn.x as f64 * weight,
                    bn.y as f64 * weight,
                    bn.z as f64 * weight,
                    d as f64 * weight,
                );
                quadrics[u] = quadrics[u].add(q);
                quadrics[v] = quadrics[v].add(q);
            }
        }
    }

    let mut heap = BinaryHeap::new();
    let push_edge = |u: usize,
                     v: usize,
                     pos: &[Vec3],
                     quadrics: &[Quadric],
                     ver_v: &[u32],
                     heap: &mut BinaryHeap<CollapseCand>| {
        let (a, b) = if u < v { (u, v) } else { (v, u) };
        let q = quadrics[a].add(quadrics[b]);
        let (target_pos, mut cost) = q.optimal_point(pos[a], pos[b]);
        // Slight bias to prefer collapsing very short edges first when errors tie
        let elen = (pos[b] - pos[a]).length() as f64;
        if min_edge_len > 0.0 && (elen as f32) < min_edge_len {
            cost *= 0.05;
        }
        heap.push(CollapseCand {
            cost,
            u: a,
            v: b,
            ver_u: ver_v[a],
            ver_v: ver_v[b],
            target_pos,
        });
    };

    for &(u, v) in edge_count.keys() {
        push_edge(u, v, &pos, &quadrics, &ver_v, &mut heap);
    }

    let effective_target = if target_triangles > 0 {
        target_triangles.max(4)
    } else {
        4
    };

    while let Some(cand) = heap.pop() {
        if target_triangles > 0 && live_face_count <= effective_target {
            if min_edge_len <= 0.0 || (pos[cand.v] - pos[cand.u]).length() >= min_edge_len {
                break;
            }
        }
        if target_triangles == 0 && (pos[cand.v] - pos[cand.u]).length() >= min_edge_len {
            // In short-edge-only mode, skip edges above min_edge_len
            continue;
        }
        if live_face_count <= 4 {
            break;
        }

        let u = cand.u;
        let v = cand.v;
        if !alive_v[u] || !alive_v[v] || ver_v[u] != cand.ver_u || ver_v[v] != cand.ver_v {
            continue;
        }

        // Check for triangle normal flip (fold-over guard)
        let mut flipped = false;
        for &fi in v_faces[u].iter().chain(v_faces[v].iter()) {
            if !alive_f[fi] {
                continue;
            }
            let [a, b, c] = faces[fi];
            if (a == u || b == u || c == u) && (a == v || b == v || c == v) {
                continue; // Face will be removed
            }
            let old_n = (pos[b] - pos[a]).cross(pos[c] - pos[a]);
            let pa = if a == u || a == v { cand.target_pos } else { pos[a] };
            let pb = if b == u || b == v { cand.target_pos } else { pos[b] };
            let pc = if c == u || c == v { cand.target_pos } else { pos[c] };
            let new_n = (pb - pa).cross(pc - pa);
            if old_n.length_sq() > 1e-12 && new_n.dot(old_n) <= 0.0 {
                flipped = true;
                break;
            }
        }
        if flipped {
            continue;
        }

        // Perform collapse: merge v -> u
        pos[u] = cand.target_pos;
        quadrics[u] = quadrics[u].add(quadrics[v]);
        alive_v[v] = false;
        ver_v[u] += 1;

        let mut moved_faces = Vec::new();
        std::mem::swap(&mut moved_faces, &mut v_faces[v]);
        for fi in moved_faces {
            if !alive_f[fi] {
                continue;
            }
            let f = &mut faces[fi];
            for idx in f.iter_mut() {
                if *idx == v {
                    *idx = u;
                }
            }
            if f[0] == f[1] || f[1] == f[2] || f[2] == f[0] {
                alive_f[fi] = false;
                live_face_count -= 1;
            } else {
                v_faces[u].push(fi);
            }
        }

        // Also retire degenerate faces already in v_faces[u]
        v_faces[u].retain(|&fi| {
            if !alive_f[fi] {
                return false;
            }
            let f = faces[fi];
            if f[0] == f[1] || f[1] == f[2] || f[2] == f[0] {
                alive_f[fi] = false;
                live_face_count -= 1;
                false
            } else {
                true
            }
        });

        // Re-enqueue neighbor edges of u
        let mut neighbors: FxHashSet<usize> = FxHashSet::default();
        for &fi in &v_faces[u] {
            if !alive_f[fi] {
                continue;
            }
            for &idx in &faces[fi] {
                if idx != u && alive_v[idx] {
                    neighbors.insert(idx);
                }
            }
        }
        for nb in neighbors {
            push_edge(u, nb, &pos, &quadrics, &ver_v, &mut heap);
        }
    }

    // Compact remaining vertices and triangles
    let mut remap = vec![usize::MAX; pos.len()];
    let mut out_verts = Vec::new();
    for i in 0..pos.len() {
        if alive_v[i] {
            remap[i] = out_verts.len();
            out_verts.push(pos[i]);
        }
    }
    let mut out_tris = Vec::with_capacity(live_face_count);
    for (fi, &f) in faces.iter().enumerate() {
        if alive_f[fi] {
            let a = remap[f[0]];
            let b = remap[f[1]];
            let c = remap[f[2]];
            if a != usize::MAX && b != usize::MAX && c != usize::MAX && a != b && b != c && c != a {
                out_tris.push([a, b, c]);
            }
        }
    }

    (out_verts, out_tris)
}
