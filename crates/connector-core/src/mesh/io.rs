use crate::math::Vec3;

/// Raw indexed or unindexed mesh loaded from STL or OBJ.
#[derive(Clone, Debug)]
pub struct RawMesh {
    pub vertices: Vec<Vec3>,
    pub triangles: Vec<[usize; 3]>,
    /// Explicit wireframe edges (e.g. OBJ `l` lines), optional.
    pub explicit_edges: Vec<[usize; 2]>,
}

/// Parse STL (binary or ASCII) or OBJ based on filename extension and content sniffing.
pub fn parse_mesh(bytes: &[u8], filename: &str) -> Result<RawMesh, String> {
    let lower = filename.to_lowercase();
    if lower.ends_with(".obj") {
        parse_obj(bytes)
    } else if lower.ends_with(".stl") {
        parse_stl(bytes)
    } else {
        // Sniff content: try binary STL exact length check first, then ASCII STL, then OBJ.
        if is_binary_stl(bytes) {
            parse_binary_stl(bytes)
        } else if let Ok(text) = std::str::from_utf8(bytes) {
            if text.trim_start().starts_with("solid") && text.contains("facet") {
                parse_ascii_stl(text)
            } else {
                parse_obj(bytes)
            }
        } else {
            Err("Unsupported file format. Please upload an .stl or .obj file.".to_string())
        }
    }
}

fn is_binary_stl(bytes: &[u8]) -> bool {
    if bytes.len() < 84 {
        return false;
    }
    let tri_count = u32::from_le_bytes([bytes[80], bytes[81], bytes[82], bytes[83]]) as usize;
    let expected = 84usize.saturating_add(tri_count.saturating_mul(50));
    tri_count > 0 && bytes.len() == expected
}

pub fn parse_stl(bytes: &[u8]) -> Result<RawMesh, String> {
    if is_binary_stl(bytes) {
        return parse_binary_stl(bytes);
    }
    if let Ok(text) = std::str::from_utf8(bytes) {
        if text.contains("facet") && text.contains("vertex") {
            return parse_ascii_stl(text);
        }
    }
    // Fallback for binary STLs with trailing padding bytes
    if bytes.len() >= 84 {
        let tri_count = u32::from_le_bytes([bytes[80], bytes[81], bytes[82], bytes[83]]) as usize;
        if tri_count > 0 && bytes.len() >= 84 + tri_count * 50 {
            return parse_binary_stl(bytes);
        }
    }
    Err("Could not parse STL file (neither valid binary nor ASCII STL).".to_string())
}

fn parse_binary_stl(bytes: &[u8]) -> Result<RawMesh, String> {
    if bytes.len() < 84 {
        return Err("Binary STL is truncated (< 84 bytes).".to_string());
    }
    let tri_count = u32::from_le_bytes([bytes[80], bytes[81], bytes[82], bytes[83]]) as usize;
    if bytes.len() < 84 + tri_count * 50 {
        return Err("Binary STL is truncated before expected triangle count.".to_string());
    }
    let mut vertices = Vec::with_capacity(tri_count * 3);
    let mut triangles = Vec::with_capacity(tri_count);

    let read_f32 = |offset: usize| -> f32 {
        f32::from_le_bytes([
            bytes[offset],
            bytes[offset + 1],
            bytes[offset + 2],
            bytes[offset + 3],
        ])
    };

    for i in 0..tri_count {
        let base = 84 + i * 50;
        // Skip 12-byte facet normal
        let v0 = Vec3::new(read_f32(base + 12), read_f32(base + 16), read_f32(base + 20));
        let v1 = Vec3::new(read_f32(base + 24), read_f32(base + 28), read_f32(base + 32));
        let v2 = Vec3::new(read_f32(base + 36), read_f32(base + 40), read_f32(base + 44));
        if !(v0.x.is_finite()
            && v0.y.is_finite()
            && v0.z.is_finite()
            && v1.x.is_finite()
            && v1.y.is_finite()
            && v1.z.is_finite()
            && v2.x.is_finite()
            && v2.y.is_finite()
            && v2.z.is_finite())
        {
            continue;
        }
        let idx = vertices.len();
        vertices.push(v0);
        vertices.push(v1);
        vertices.push(v2);
        triangles.push([idx, idx + 1, idx + 2]);
    }

    if triangles.is_empty() {
        return Err("STL file contained no valid triangles.".to_string());
    }

    Ok(RawMesh {
        vertices,
        triangles,
        explicit_edges: Vec::new(),
    })
}

fn parse_ascii_stl(text: &str) -> Result<RawMesh, String> {
    let mut vertices = Vec::new();
    let mut triangles = Vec::new();
    let mut current = Vec::with_capacity(3);

    for line in text.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("vertex") {
            let nums: Vec<f32> = rest
                .split_whitespace()
                .filter_map(|s| s.parse::<f32>().ok())
                .collect();
            if nums.len() >= 3 {
                current.push(Vec3::new(nums[0], nums[1], nums[2]));
                if current.len() == 3 {
                    let idx = vertices.len();
                    vertices.push(current[0]);
                    vertices.push(current[1]);
                    vertices.push(current[2]);
                    triangles.push([idx, idx + 1, idx + 2]);
                    current.clear();
                }
            }
        }
    }

    if triangles.is_empty() {
        return Err("ASCII STL contained no valid facets.".to_string());
    }

    Ok(RawMesh {
        vertices,
        triangles,
        explicit_edges: Vec::new(),
    })
}

pub fn parse_obj(bytes: &[u8]) -> Result<RawMesh, String> {
    let text = std::str::from_utf8(bytes).map_err(|_| "OBJ file is not valid UTF-8.".to_string())?;
    let mut vertices = Vec::new();
    let mut triangles = Vec::new();
    let mut explicit_edges = Vec::new();

    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let mut parts = trimmed.split_whitespace();
        let Some(tag) = parts.next() else {
            continue;
        };
        match tag {
            "v" => {
                let coords: Vec<f32> = parts.filter_map(|s| s.parse::<f32>().ok()).collect();
                if coords.len() >= 3 {
                    vertices.push(Vec3::new(coords[0], coords[1], coords[2]));
                }
            }
            "f" => {
                let indices: Vec<usize> = parts
                    .filter_map(|tok| {
                        let first = tok.split('/').next()?;
                        let idx = first.parse::<isize>().ok()?;
                        if idx > 0 {
                            Some((idx - 1) as usize)
                        } else if idx < 0 {
                            let resolved = vertices.len() as isize + idx;
                            if resolved >= 0 { Some(resolved as usize) } else { None }
                        } else {
                            None
                        }
                    })
                    .filter(|&i| i < vertices.len())
                    .collect();

                if indices.len() >= 3 {
                    for i in 1..(indices.len() - 1) {
                        triangles.push([indices[0], indices[i], indices[i + 1]]);
                    }
                }
            }
            "l" => {
                let indices: Vec<usize> = parts
                    .filter_map(|tok| {
                        let first = tok.split('/').next()?;
                        let idx = first.parse::<isize>().ok()?;
                        if idx > 0 {
                            Some((idx - 1) as usize)
                        } else if idx < 0 {
                            let resolved = vertices.len() as isize + idx;
                            if resolved >= 0 { Some(resolved as usize) } else { None }
                        } else {
                            None
                        }
                    })
                    .filter(|&i| i < vertices.len())
                    .collect();
                for w in indices.windows(2) {
                    if w[0] != w[1] {
                        explicit_edges.push([w[0], w[1]]);
                    }
                }
            }
            _ => {}
        }
    }

    if vertices.is_empty() || (triangles.is_empty() && explicit_edges.is_empty()) {
        return Err("OBJ file contained no usable geometry.".to_string());
    }

    Ok(RawMesh {
        vertices,
        triangles,
        explicit_edges,
    })
}

/// Write a triangle mesh to standard little-endian binary STL bytes.
pub fn write_binary_stl(header_label: &str, vertices: &[Vec3], triangles: &[[u32; 3]]) -> Vec<u8> {
    let mut out = Vec::with_capacity(84 + triangles.len() * 50);
    let mut header = [0u8; 80];
    let msg = format!("StrutHub Connector {}", header_label);
    let bytes = msg.as_bytes();
    let n = bytes.len().min(80);
    header[..n].copy_from_slice(&bytes[..n]);
    out.extend_from_slice(&header);
    out.extend_from_slice(&(triangles.len() as u32).to_le_bytes());

    let push_vec = |buf: &mut Vec<u8>, v: Vec3| {
        buf.extend_from_slice(&v.x.to_le_bytes());
        buf.extend_from_slice(&v.y.to_le_bytes());
        buf.extend_from_slice(&v.z.to_le_bytes());
    };

    for &[i0, i1, i2] in triangles {
        let v0 = vertices[i0 as usize];
        let v1 = vertices[i1 as usize];
        let v2 = vertices[i2 as usize];
        let normal = (v1 - v0).cross(v2 - v0).normalize_or(Vec3::Z);
        push_vec(&mut out, normal);
        push_vec(&mut out, v0);
        push_vec(&mut out, v1);
        push_vec(&mut out, v2);
        out.extend_from_slice(&0u16.to_le_bytes());
    }

    out
}

/// Generate built-in sample meshes (as binary STL bytes) so users can test immediately.
pub fn generate_sample_stl(name: &str) -> Result<Vec<u8>, String> {
    let (verts, tris) = match name {
        "icosahedron" => sample_icosahedron(),
        "geodesic_dome" => sample_geodesic_dome(),
        "cube" => sample_cube(),
        "pyramid" => sample_pyramid(),
        "octahedron" => sample_octahedron(),
        "faceted_vase" => sample_faceted_vase(),
        _ => return Err(format!("Unknown sample model: {}", name)),
    };
    Ok(write_binary_stl(name, &verts, &tris))
}

fn sample_icosahedron() -> (Vec<Vec3>, Vec<[u32; 3]>) {
    let phi = (1.0 + 5.0_f32.sqrt()) * 0.5;
    let raw = [
        (-1.0, phi, 0.0), (1.0, phi, 0.0), (-1.0, -phi, 0.0), (1.0, -phi, 0.0),
        (0.0, -1.0, phi), (0.0, 1.0, phi), (0.0, -1.0, -phi), (0.0, 1.0, -phi),
        (phi, 0.0, -1.0), (phi, 0.0, 1.0), (-phi, 0.0, -1.0), (-phi, 0.0, 1.0),
    ];
    let verts: Vec<Vec3> = raw.iter().map(|&(x, y, z)| Vec3::new(x, y, z).normalize()).collect();
    let tris = vec![
        [0, 11, 5], [0, 5, 1], [0, 1, 7], [0, 7, 10], [0, 10, 11],
        [1, 5, 9], [5, 11, 4], [11, 10, 2], [10, 7, 6], [7, 1, 8],
        [3, 9, 4], [3, 4, 2], [3, 2, 6], [3, 6, 8], [3, 8, 9],
        [4, 9, 5], [2, 4, 11], [6, 2, 10], [8, 6, 7], [9, 8, 1],
    ];
    (verts, tris)
}

fn sample_geodesic_dome() -> (Vec<Vec3>, Vec<[u32; 3]>) {
    // Frequency-2 geodesic hemisphere (26 vertices, classic backyard PVC dome!)
    let (mut verts, mut tris) = sample_icosahedron();
    // Subdivide once onto unit sphere
    let mut mid_cache = rustc_hash::FxHashMap::default();
    let mut next_tris = Vec::with_capacity(tris.len() * 4);
    let mut get_mid = |a: u32, b: u32, verts: &mut Vec<Vec3>| -> u32 {
        let key = if a < b { (a, b) } else { (b, a) };
        if let Some(&idx) = mid_cache.get(&key) {
            return idx;
        }
        let m = (verts[a as usize] + verts[b as usize]).normalize();
        let idx = verts.len() as u32;
        verts.push(m);
        mid_cache.insert(key, idx);
        idx
    };
    for [a, b, c] in tris.drain(..) {
        let ab = get_mid(a, b, &mut verts);
        let bc = get_mid(b, c, &mut verts);
        let ca = get_mid(c, a, &mut verts);
        next_tris.push([a, ab, ca]);
        next_tris.push([b, bc, ab]);
        next_tris.push([c, ca, bc]);
        next_tris.push([ab, bc, ca]);
    }
    // Keep upper hemisphere (z >= -0.18) and flatten base ring to z = 0
    let mut keep_tris = Vec::new();
    for [a, b, c] in next_tris {
        if verts[a as usize].z >= -0.22
            && verts[b as usize].z >= -0.22
            && verts[c as usize].z >= -0.22
        {
            keep_tris.push([a, b, c]);
        }
    }
    for v in &mut verts {
        if v.z < 0.05 {
            v.z = 0.0;
        }
    }
    (verts, keep_tris)
}

fn sample_cube() -> (Vec<Vec3>, Vec<[u32; 3]>) {
    let verts = vec![
        Vec3::new(-0.5, -0.5, 0.0), Vec3::new(0.5, -0.5, 0.0),
        Vec3::new(0.5, 0.5, 0.0), Vec3::new(-0.5, 0.5, 0.0),
        Vec3::new(-0.5, -0.5, 1.0), Vec3::new(0.5, -0.5, 1.0),
        Vec3::new(0.5, 0.5, 1.0), Vec3::new(-0.5, 0.5, 1.0),
    ];
    let tris = vec![
        [0, 2, 1], [0, 3, 2],
        [4, 5, 6], [4, 6, 7],
        [0, 1, 5], [0, 5, 4],
        [1, 2, 6], [1, 6, 5],
        [2, 3, 7], [2, 7, 6],
        [3, 0, 4], [3, 4, 7],
    ];
    (verts, tris)
}

fn sample_pyramid() -> (Vec<Vec3>, Vec<[u32; 3]>) {
    let verts = vec![
        Vec3::new(-0.5, -0.5, 0.0),
        Vec3::new(0.5, -0.5, 0.0),
        Vec3::new(0.5, 0.5, 0.0),
        Vec3::new(-0.5, 0.5, 0.0),
        Vec3::new(0.0, 0.0, 0.9),
    ];
    let tris = vec![
        [0, 2, 1], [0, 3, 2],
        [0, 1, 4], [1, 2, 4], [2, 3, 4], [3, 0, 4],
    ];
    (verts, tris)
}

fn sample_octahedron() -> (Vec<Vec3>, Vec<[u32; 3]>) {
    let verts = vec![
        Vec3::new(1.0, 0.0, 0.0), Vec3::new(-1.0, 0.0, 0.0),
        Vec3::new(0.0, 1.0, 0.0), Vec3::new(0.0, -1.0, 0.0),
        Vec3::new(0.0, 0.0, 1.0), Vec3::new(0.0, 0.0, -1.0),
    ];
    let tris = vec![
        [0, 2, 4], [2, 1, 4], [1, 3, 4], [3, 0, 4],
        [2, 0, 5], [1, 2, 5], [3, 1, 5], [0, 3, 5],
    ];
    (verts, tris)
}

fn sample_faceted_vase() -> (Vec<Vec3>, Vec<[u32; 3]>) {
    // 6-sided twisted architectural lantern/pavilion (24 vertices, great showcase for non-uniform angles!)
    let rings: [(f32, f32, f32); 4] = [
        (0.0, 0.42, 0.0),
        (0.35, 0.62, 0.5236),
        (0.72, 0.48, 0.0),
        (1.0, 0.32, 0.5236),
    ];
    let segs = 6usize;
    let mut verts = Vec::new();
    for &(z, r, twist) in &rings {
        for i in 0..segs {
            let a = twist + (i as f32) * std::f32::consts::TAU / (segs as f32);
            verts.push(Vec3::new(r * a.cos(), r * a.sin(), z));
        }
    }
    let mut tris = Vec::new();
    for r in 0..(rings.len() - 1) {
        let b0 = (r * segs) as u32;
        let b1 = ((r + 1) * segs) as u32;
        for i in 0..segs {
            let j = (i + 1) % segs;
            let a = b0 + i as u32;
            let b = b0 + j as u32;
            let c = b1 + i as u32;
            let d = b1 + j as u32;
            tris.push([a, b, c]);
            tris.push([b, d, c]);
        }
    }
    (verts, tris)
}
