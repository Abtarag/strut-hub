use crate::math::Vec3;
use crate::mesh::io::RawMesh;
use rustc_hash::{FxHashMap, FxHashSet};
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct MeshPrepParams {
    /// Merge interior edges shared by two triangles whose dihedral angle <= this value (degrees).
    /// Set to 0.0 to keep full triangulation (maximally rigid frame).
    pub coplanar_angle_deg: f32,
    /// Optional target triangle count for QEM decimation (0 = no decimation).
    pub target_triangles: usize,
    /// Optional short-edge collapse ratio relative to bounding box diagonal (0.0 = disabled).
    pub min_edge_ratio: f32,
}

impl Default for MeshPrepParams {
    fn default() -> Self {
        Self {
            coplanar_angle_deg: 2.0,
            target_triangles: 0,
            min_edge_ratio: 0.0,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct MeshStats {
    pub raw_vertices: usize,
    pub raw_triangles: usize,
    pub welded_vertices: usize,
    pub cleaned_triangles: usize,
    pub active_vertices: usize,
    pub active_edges: usize,
    pub dropped_coplanar_edges: usize,
    pub connected_components: usize,
    pub maxwell_rigid: bool,
    pub bbox_min: [f32; 3],
    pub bbox_max: [f32; 3],
    pub bbox_size: [f32; 3],
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct PreparedGraph {
    pub vertices: Vec<[f32; 3]>,
    pub normals: Vec<[f32; 3]>,
    pub edges: Vec<[usize; 2]>,
    pub triangles: Vec<[usize; 3]>,
    pub stats: MeshStats,
}

/// Weld coincident vertices in a raw mesh using spatial quantization.
pub fn weld_mesh(raw: &RawMesh) -> (Vec<Vec3>, Vec<[usize; 3]>, Vec<[usize; 2]>) {
    if raw.vertices.is_empty() {
        return (Vec::new(), Vec::new(), Vec::new());
    }
    let mut bmin = raw.vertices[0];
    let mut bmax = raw.vertices[0];
    for &v in &raw.vertices {
        bmin = bmin.min(v);
        bmax = bmax.max(v);
    }
    let diag = (bmax - bmin).length().max(1e-3);
    let eps = diag * 1e-5;
    let inv_eps = 1.0 / eps;

    let mut map: FxHashMap<(i64, i64, i64), usize> = FxHashMap::default();
    let mut welded: Vec<Vec3> = Vec::new();
    let mut remap = vec![0usize; raw.vertices.len()];

    for (i, &v) in raw.vertices.iter().enumerate() {
        let key = (
            ((v.x - bmin.x) * inv_eps).round() as i64,
            ((v.y - bmin.y) * inv_eps).round() as i64,
            ((v.z - bmin.z) * inv_eps).round() as i64,
        );
        let idx = *map.entry(key).or_insert_with(|| {
            let new_idx = welded.len();
            welded.push(v);
            new_idx
        });
        remap[i] = idx;
    }

    let mut clean_tris = Vec::with_capacity(raw.triangles.len());
    let mut seen_tris: FxHashSet<(usize, usize, usize)> = FxHashSet::default();
    for &[a, b, c] in &raw.triangles {
        let ra = remap[a];
        let rb = remap[b];
        let rc = remap[c];
        if ra == rb || rb == rc || rc == ra {
            continue;
        }
        let area2 = (welded[rb] - welded[ra]).cross(welded[rc] - welded[ra]).length_sq();
        if area2 <= (eps * eps * 1e-4) {
            continue;
        }
        let mut sorted = [ra, rb, rc];
        sorted.sort_unstable();
        if seen_tris.insert((sorted[0], sorted[1], sorted[2])) {
            clean_tris.push([ra, rb, rc]);
        }
    }

    let mut clean_edges = Vec::new();
    for &[a, b] in &raw.explicit_edges {
        let ra = remap[a];
        let rb = remap[b];
        if ra != rb {
            clean_edges.push([ra, rb]);
        }
    }

    (welded, clean_tris, clean_edges)
}

/// Extract the final strut graph from welded (and optionally decimated) geometry.
pub fn build_prepared_graph(
    raw_verts_count: usize,
    raw_tris_count: usize,
    verts: Vec<Vec3>,
    tris: Vec<[usize; 3]>,
    explicit_edges: Vec<[usize; 2]>,
    coplanar_angle_deg: f32,
) -> PreparedGraph {
    let welded_vertices = verts.len();
    let cleaned_triangles = tris.len();

    // Map undirected edge -> list of incident triangle face normals
    let mut edge_faces: FxHashMap<(usize, usize), Vec<Vec3>> = FxHashMap::default();
    let mut vertex_normals = vec![Vec3::ZERO; verts.len()];

    for &[a, b, c] in &tris {
        let n = (verts[b] - verts[a]).cross(verts[c] - verts[a]);
        let n_unit = n.normalize_or(Vec3::Z);
        vertex_normals[a] += n;
        vertex_normals[b] += n;
        vertex_normals[c] += n;

        for (u, v) in [(a, b), (b, c), (c, a)] {
            let key = if u < v { (u, v) } else { (v, u) };
            edge_faces.entry(key).or_default().push(n_unit);
        }
    }

    let cos_threshold = coplanar_angle_deg.max(0.0).to_radians().cos();
    let mut kept_edges: FxHashSet<(usize, usize)> = FxHashSet::default();
    let mut dropped_coplanar = 0usize;

    for (edge, normals) in edge_faces {
        if coplanar_angle_deg > 1e-4 && normals.len() == 2 {
            let dot = normals[0].dot(normals[1]).clamp(-1.0, 1.0);
            if dot >= cos_threshold {
                dropped_coplanar += 1;
                continue;
            }
        }
        kept_edges.insert(edge);
    }

    for [u, v] in explicit_edges {
        if u != v && u < verts.len() && v < verts.len() {
            let key = if u < v { (u, v) } else { (v, u) };
            kept_edges.insert(key);
        }
    }

    // Compact to only vertices referenced by at least one kept edge
    let mut used = vec![false; verts.len()];
    for &(u, v) in &kept_edges {
        used[u] = true;
        used[v] = true;
    }

    let mut old_to_new = vec![usize::MAX; verts.len()];
    let mut out_verts = Vec::new();
    let mut out_normals = Vec::new();

    // Compute centroid fallback for vertex normals on open/wireframe graphs
    let mut centroid = Vec3::ZERO;
    let mut active_count = 0usize;
    for (i, &u) in used.iter().enumerate() {
        if u {
            centroid += verts[i];
            active_count += 1;
        }
    }
    if active_count > 0 {
        centroid = centroid / (active_count as f32);
    }

    for i in 0..verts.len() {
        if used[i] {
            old_to_new[i] = out_verts.len();
            out_verts.push(verts[i]);
            let fallback = (verts[i] - centroid).normalize_or(Vec3::Z);
            out_normals.push(vertex_normals[i].normalize_or(fallback));
        }
    }

    let mut out_edges: Vec<[usize; 2]> = kept_edges
        .into_iter()
        .map(|(u, v)| [old_to_new[u], old_to_new[v]])
        .collect();
    out_edges.sort_unstable();

    let out_tris: Vec<[usize; 3]> = tris
        .into_iter()
        .filter_map(|[a, b, c]| {
            let na = old_to_new[a];
            let nb = old_to_new[b];
            let nc = old_to_new[c];
            if na != usize::MAX && nb != usize::MAX && nc != usize::MAX {
                Some([na, nb, nc])
            } else {
                None
            }
        })
        .collect();

    // Count connected components via BFS
    let mut adj = vec![Vec::new(); out_verts.len()];
    for &[u, v] in &out_edges {
        adj[u].push(v);
        adj[v].push(u);
    }
    let mut visited = vec![false; out_verts.len()];
    let mut components = 0usize;
    let mut queue = std::collections::VecDeque::new();
    for start in 0..out_verts.len() {
        if !visited[start] {
            components += 1;
            visited[start] = true;
            queue.push_back(start);
            while let Some(curr) = queue.pop_front() {
                for &nxt in &adj[curr] {
                    if !visited[nxt] {
                        visited[nxt] = true;
                        queue.push_back(nxt);
                    }
                }
            }
        }
    }

    let (bmin, bmax) = if out_verts.is_empty() {
        (Vec3::ZERO, Vec3::ZERO)
    } else {
        let mut mn = out_verts[0];
        let mut mx = out_verts[0];
        for &v in &out_verts {
            mn = mn.min(v);
            mx = mx.max(v);
        }
        (mn, mx)
    };
    let bsize = bmax - bmin;

    let v_count = out_verts.len();
    let e_count = out_edges.len();
    let maxwell_rigid = v_count >= 4 && e_count >= (3 * v_count).saturating_sub(6);

    PreparedGraph {
        vertices: out_verts.iter().map(|v| v.to_array()).collect(),
        normals: out_normals.iter().map(|n| n.to_array()).collect(),
        edges: out_edges,
        triangles: out_tris,
        stats: MeshStats {
            raw_vertices: raw_verts_count,
            raw_triangles: raw_tris_count,
            welded_vertices,
            cleaned_triangles,
            active_vertices: v_count,
            active_edges: e_count,
            dropped_coplanar_edges: dropped_coplanar,
            connected_components: components,
            maxwell_rigid,
            bbox_min: bmin.to_array(),
            bbox_max: bmax.to_array(),
            bbox_size: bsize.to_array(),
        },
    }
}
