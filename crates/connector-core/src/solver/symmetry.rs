use crate::math::{Mat3, Vec3};
use crate::solver::ConnectorSpec;

#[derive(Clone, Debug)]
pub struct SymmetryAssignment {
    pub template_id: String,
    pub group_size: usize,
    pub is_canonical: bool,
    pub chirality: String, // "achiral" | "L" | "R"
    /// Maps branch index (0..deg) on this connector -> canonical branch index (0..deg) on template.
    pub branch_perm: Vec<usize>,
}

const ANG_TOL_RAD: f32 = 0.028; // ~1.6 degrees angular matching tolerance
const OFFSET_TOL_MM: f32 = 0.45; // 0.45 mm stop-offset tolerance

/// Build a deterministic right-handed (det = +1) or left-handed (det = -1) orthonormal frame
/// from two non-collinear unit vectors `(u, v)`.
fn pair_frame(u: Vec3, v: Vec3, reflect: bool) -> Option<Mat3> {
    let x = u.normalize();
    let cross = x.cross(v);
    if cross.length_sq() < 1e-4 {
        return None;
    }
    let z_pos = cross.normalize();
    let y = z_pos.cross(x).normalize();
    let z = if reflect { -z_pos } else { z_pos };
    // Rows are x, y, z so M * vec transforms world -> local frame (det=+1 if !reflect, det=-1 if reflect)
    Some(Mat3::from_basis_rows(x, y, z))
}

/// Matrix product `A^T * B` where `A` and `B` store orthonormal basis vectors as rows.
/// Maps a vector in frame B's world space to frame A's world space: `R = A^T * B`.
fn rotation_from_frames(frame_target: Mat3, frame_src: Mat3) -> Mat3 {
    let mut rows = [Vec3::ZERO; 3];
    // (A^T * B)_{ij} = sum_k A_{ki} * B_{kj}
    let a = [
        frame_target.rows[0].to_array(),
        frame_target.rows[1].to_array(),
        frame_target.rows[2].to_array(),
    ];
    let b = [
        frame_src.rows[0].to_array(),
        frame_src.rows[1].to_array(),
        frame_src.rows[2].to_array(),
    ];
    for i in 0..3 {
        let mut r = [0.0_f32; 3];
        for j in 0..3 {
            r[j] = a[0][i] * b[0][j] + a[1][i] * b[1][j] + a[2][i] * b[2][j];
        }
        rows[i] = Vec3::from_array(r);
    }
    Mat3 { rows }
}

/// Test whether `cand` matches `template` under a proper 3D rotation (`reflect = false`, det = +1)
/// or an improper reflection (`reflect = true`, det = -1).
/// Returns `Some(perm)` where `perm[cand_branch_idx] == template_branch_idx` if congruent.
fn match_congruence(
    template: &ConnectorSpec,
    cand: &ConnectorSpec,
    reflect: bool,
) -> Option<Vec<usize>> {
    if template.bridge_nodes.len() > 1 || cand.bridge_nodes.len() > 1 {
        return None;
    }
    let deg = template.branches.len();
    if deg != cand.branches.len() {
        return None;
    }
    if deg == 0 {
        return Some(Vec::new());
    }
    if deg == 1 {
        let d_err = (template.branches[0].stop_offset_mm - cand.branches[0].stop_offset_mm).abs();
        let same_slot = template.branches[0].is_closing_socket == cand.branches[0].is_closing_socket;
        return if d_err <= OFFSET_TOL_MM && same_slot { Some(vec![0]) } else { None };
    }

    let t_dirs: Vec<Vec3> = template
        .branches
        .iter()
        .map(|b| Vec3::from_array(b.dir).normalize())
        .collect();
    let c_dirs: Vec<Vec3> = cand
        .branches
        .iter()
        .map(|b| Vec3::from_array(b.dir).normalize())
        .collect();

    // Handle collinear 2-way case (e.g., straight 180-deg coupler)
    let mut non_collinear_pair = None;
    for j in 1..deg {
        if t_dirs[0].cross(t_dirs[j]).length_sq() >= 1e-4 {
            non_collinear_pair = Some((0usize, j));
            break;
        }
    }

    if non_collinear_pair.is_none() {
        if deg == 2 && c_dirs[0].cross(c_dirs[1]).length_sq() < 1e-4 {
            let dot_t = t_dirs[0].dot(t_dirs[1]);
            let dot_c = c_dirs[0].dot(c_dirs[1]);
            if (dot_t - dot_c).abs() < 0.05 {
                let direct = (template.branches[0].stop_offset_mm - cand.branches[0].stop_offset_mm).abs() <= OFFSET_TOL_MM
                    && (template.branches[1].stop_offset_mm - cand.branches[1].stop_offset_mm).abs() <= OFFSET_TOL_MM
                    && template.branches[0].is_closing_socket == cand.branches[0].is_closing_socket
                    && template.branches[1].is_closing_socket == cand.branches[1].is_closing_socket;
                if direct {
                    return Some(vec![0, 1]);
                }
                let swapped = (template.branches[0].stop_offset_mm - cand.branches[1].stop_offset_mm).abs() <= OFFSET_TOL_MM
                    && (template.branches[1].stop_offset_mm - cand.branches[0].stop_offset_mm).abs() <= OFFSET_TOL_MM
                    && template.branches[0].is_closing_socket == cand.branches[1].is_closing_socket
                    && template.branches[1].is_closing_socket == cand.branches[0].is_closing_socket;
                if swapped {
                    return Some(vec![1, 0]);
                }
            }
        }
        return None;
    }

    let (ti0, ti1) = non_collinear_pair.unwrap();
    let t_frame = pair_frame(t_dirs[ti0], t_dirs[ti1], false)?;
    let t_dot = t_dirs[ti0].dot(t_dirs[ti1]);
    let cos_tol = ANG_TOL_RAD.cos();

    for ci0 in 0..deg {
        if (cand.branches[ci0].stop_offset_mm - template.branches[ti0].stop_offset_mm).abs() > OFFSET_TOL_MM
            || cand.branches[ci0].is_closing_socket != template.branches[ti0].is_closing_socket
        {
            continue;
        }
        for ci1 in 0..deg {
            if ci1 == ci0 {
                continue;
            }
            if (cand.branches[ci1].stop_offset_mm - template.branches[ti1].stop_offset_mm).abs() > OFFSET_TOL_MM
                || cand.branches[ci1].is_closing_socket != template.branches[ti1].is_closing_socket
            {
                continue;
            }
            if (c_dirs[ci0].dot(c_dirs[ci1]) - t_dot).abs() > 0.04 {
                continue;
            }

            let Some(c_frame) = pair_frame(c_dirs[ci0], c_dirs[ci1], reflect) else {
                continue;
            };
            let rot = rotation_from_frames(t_frame, c_frame);

            let mut perm = vec![usize::MAX; deg];
            let mut used_t = vec![false; deg];
            let mut all_ok = true;

            for ci in 0..deg {
                let rotated = rot.mul_vec(c_dirs[ci]);
                let mut best_ti = usize::MAX;
                let mut best_dot = cos_tol;
                for ti in 0..deg {
                    if used_t[ti] {
                        continue;
                    }
                    let d = rotated.dot(t_dirs[ti]);
                    if d >= best_dot
                        && (cand.branches[ci].stop_offset_mm - template.branches[ti].stop_offset_mm).abs()
                            <= OFFSET_TOL_MM
                        && cand.branches[ci].is_closing_socket == template.branches[ti].is_closing_socket
                    {
                        best_dot = d;
                        best_ti = ti;
                    }
                }
                if best_ti == usize::MAX {
                    all_ok = false;
                    break;
                }
                perm[ci] = best_ti;
                used_t[best_ti] = true;
            }

            if all_ok {
                return Some(perm);
            }
        }
    }

    None
}

/// Group all connectors by strict `SO(3)` rotational congruence (det = +1).
/// Also detects mirror-image (chiral) pairs (`det = -1`) and labels them distinctly
/// as `T{k}L` and `T{k}R` so left- and right-handed hubs are never accidentally swapped!
pub fn analyze_symmetry(connectors: &[ConnectorSpec]) -> Vec<SymmetryAssignment> {
    let n = connectors.len();
    struct Group {
        rep_idx: usize,
        members: Vec<(usize, Vec<usize>)>, // (conn_idx, branch_perm)
        mirror_partner: Option<usize>,     // group index of chiral mirror if found
    }

    let mut groups: Vec<Group> = Vec::new();

    for ci in 0..n {
        let mut matched_group = None;
        for (gi, g) in groups.iter().enumerate() {
            if let Some(perm) = match_congruence(&connectors[g.rep_idx], &connectors[ci], false) {
                matched_group = Some((gi, perm));
                break;
            }
        }

        if let Some((gi, perm)) = matched_group {
            groups[gi].members.push((ci, perm));
        } else {
            let deg = connectors[ci].branches.len();
            let id_perm: Vec<usize> = (0..deg).collect();
            groups.push(Group {
                rep_idx: ci,
                members: vec![(ci, id_perm)],
                mirror_partner: None,
            });
        }
    }

    // Identify chiral mirror pairs among distinct proper-rotation groups
    let ng = groups.len();
    for i in 0..ng {
        if groups[i].mirror_partner.is_some() {
            continue;
        }
        for j in (i + 1)..ng {
            if groups[j].mirror_partner.is_some() {
                continue;
            }
            if match_congruence(&connectors[groups[i].rep_idx], &connectors[groups[j].rep_idx], true).is_some() {
                groups[i].mirror_partner = Some(j);
                groups[j].mirror_partner = Some(i);
                break;
            }
        }
    }

    // Assign clean template IDs: T1, T2, ... (with T3L / T3R for mirror pairs)
    let mut group_labels: Vec<(String, String)> = vec![(String::new(), "achiral".to_string()); ng];
    let mut next_num = 1usize;
    for i in 0..ng {
        if !group_labels[i].0.is_empty() {
            continue;
        }
        if let Some(partner) = groups[i].mirror_partner {
            group_labels[i] = (format!("T{}L", next_num), "L".to_string());
            group_labels[partner] = (format!("T{}R", next_num), "R".to_string());
        } else {
            group_labels[i] = (format!("T{}", next_num), "achiral".to_string());
        }
        next_num += 1;
    }

    let mut out = vec![
        SymmetryAssignment {
            template_id: String::new(),
            group_size: 1,
            is_canonical: true,
            chirality: "achiral".to_string(),
            branch_perm: Vec::new(),
        };
        n
    ];

    for (gi, g) in groups.into_iter().enumerate() {
        let count = g.members.len();
        let (tid, chir) = &group_labels[gi];
        for (mi, (ci, perm)) in g.members.into_iter().enumerate() {
            out[ci] = SymmetryAssignment {
                template_id: tid.clone(),
                group_size: count,
                is_canonical: mi == 0,
                chirality: chir.clone(),
                branch_perm: perm,
            };
        }
    }

    out
}
