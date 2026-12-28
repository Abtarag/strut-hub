use crate::math::{Mat3, Vec3};
use crate::solid::font::{sd_string_centerline, string_width_norm};
use crate::solver::{ConnectorSpec, FrameParams};
use std::f32::consts::TAU;

/// Smooth polynomial union (quadratic smin) — exact outside radius `k`, creates
/// high-strength fillets across intersecting cylindrical branches without boolean failures.
#[inline]
pub fn smin_poly(a: f32, b: f32, k: f32) -> f32 {
    if k <= 1e-5 {
        return a.min(b);
    }
    let h = (k - (a - b).abs()).max(0.0) / k;
    a.min(b) - h * h * k * 0.25
}

/// Signed distance to a capped cylinder along `+Z` from `z0` to `z1` with radius `r`,
/// with optional rounded rim radius `round_r`.
#[inline]
fn sd_capped_cylinder_z(r_xy: f32, z: f32, z0: f32, z1: f32, radius: f32, round_r: f32) -> f32 {
    let half_h = (z1 - z0) * 0.5;
    let cz = z - (z0 + z1) * 0.5;
    let dx = r_xy - (radius - round_r);
    let dy = cz.abs() - (half_h - round_r);
    let outside = Vec3::new(dx.max(0.0), dy.max(0.0), 0.0).length();
    let inside = dx.max(dy).min(0.0);
    outside + inside - round_r
}

/// Compute inward radial protrusion of N evenly spaced compliant internal crush ribs
/// with a smooth tapered entry ramp near the socket mouth for easy self-centering insertion.
///
/// Semantics:
/// - Main relieved bore wall sits at `relieved_bore_r = target_bore_r + rib_height`.
/// - Rib crests protrude inward by `rib_height`, contacting the pipe at `target_bore_r`.
/// - Space between ribs provides stress relief for FDM tolerance / PVC OD ovality!
#[inline]
fn crush_rib_inward_offset(
    x: f32,
    y: f32,
    r_xy: f32,
    z: f32,
    z_mouth: f32,
    rib_count: u8,
    rib_height: f32,
) -> f32 {
    if rib_count == 0 || rib_height <= 1e-4 || r_xy < 1e-3 {
        return 0.0;
    }
    // Smooth 4.5 mm entry ramp starting 1.5 mm inside the mouth so the pipe self-centers before engaging ribs
    let dist_from_mouth = z_mouth - z;
    let ramp = ((dist_from_mouth - 1.4) / 4.5).clamp(0.0, 1.0);
    if ramp <= 0.0 {
        return 0.0;
    }
    let smooth_ramp = ramp * ramp * (3.0 - 2.0 * ramp);

    let sector = TAU / (rib_count as f32);
    // Crests sit at (k + 0.5) * sector (e.g. 45°, 135°, 225°, 315° for 4 ribs),
    // keeping valleys aligned with transverse bolt holes (0°, 180°) and the label face (0°).
    let phi = y.atan2(x).rem_euclid(TAU);
    let in_sector = phi.rem_euclid(sector);
    let ang_to_crest = (in_sector - sector * 0.5).abs();
    let arc_dist = r_xy * ang_to_crest;

    // Rounded-triangular crush rib profile: ~2.0–2.8 mm wide at base, gently sloped (< 30°) for clean printing
    let rib_half_w = (0.85 + rib_height * 1.35).clamp(1.0, 1.85);
    if arc_dist >= rib_half_w {
        return 0.0;
    }
    let t = 1.0 - arc_dist / rib_half_w;
    // Slightly pointed rounded crest (deforms predictably on press-fit without cracking outer wall)
    let profile = t * t * (2.2 - 1.2 * t);
    rib_height * smooth_ramp * profile
}

#[derive(Clone, Debug)]
pub struct LocalBranch {
    pub branch_index: usize,
    pub dir: Vec3,
    pub label_dir: Vec3,
    pub label_up: Vec3,
    pub stop_offset: f32,
    pub sleeve_tip: f32,
    pub label_text: String,
    pub label_z_center: f32,
    pub label_char_h: f32,
    pub label_stroke_half: f32,
    pub label_depth: f32,
}

#[derive(Clone, Debug)]
pub struct ConnectorSdf {
    pub branches: Vec<LocalBranch>,
    pub core_radius: f32,
    /// Relieved outer bore cylinder radius (`target_bore_r + rib_height` when crush ribs are on).
    pub bore_radius: f32,
    pub outer_radius: f32,
    pub fillet_radius: f32,
    pub chamfer_size: f32,
    pub fastener_radius: f32,
    pub crush_rib_count: u8,
    pub crush_rib_height: f32,
    pub enable_labels: bool,
    pub enable_branch1_ring: bool,
    pub flat_base_z: Option<f32>,
    pub bbox_min: Vec3,
    pub bbox_max: Vec3,
    pub print_rotation: Mat3,
}

impl ConnectorSdf {
    pub fn from_spec(spec: &ConnectorSpec, params: &FrameParams) -> Self {
        let crush_rib_count = params.crush_rib_count.min(12);
        let crush_rib_height = if crush_rib_count > 0 {
            params.crush_rib_height_mm.clamp(0.15, 0.90)
        } else {
            0.0
        };
        let target_bore_radius = (params.pipe_od_mm + params.fit_clearance_mm) * 0.5;
        let bore_radius = target_bore_radius + crush_rib_height;
        let outer_radius = bore_radius + params.wall_thickness_mm;
        let core_radius = outer_radius * 1.06;
        let fillet_radius = params.fillet_radius_mm.clamp(1.0, outer_radius * 1.15);
        let chamfer_size = (params.wall_thickness_mm * 0.35).clamp(0.6, 1.4);

        let raw_dirs: Vec<Vec3> = spec.branches.iter().map(|b| Vec3::from_array(b.dir)).collect();
        let print_rotation = compute_print_rotation(&raw_dirs);

        let mut branches = Vec::with_capacity(spec.branches.len());
        let core_pad = core_radius + fillet_radius * 1.25 + 4.0;
        let mut bmin = Vec3::new(-core_pad, -core_pad, -core_pad);
        let mut bmax = Vec3::new(core_pad, core_pad, core_pad);

        let label_depth = (params.wall_thickness_mm * 0.28).clamp(0.45, 0.78);

        for b in &spec.branches {
            let dir = print_rotation.mul_vec(Vec3::from_array(b.dir)).normalize_or(Vec3::Z);
            let mut label_dir = print_rotation
                .mul_vec(Vec3::from_array(b.label_dir))
                .normalize_or(Vec3::X);
            label_dir = (label_dir - dir * label_dir.dot(dir)).normalize_or(dir.orthonormal_basis().0);
            let label_up = label_dir.cross(dir).normalize_or(Vec3::Y);

            let tip = b.sleeve_tip_mm;
            let stop = b.stop_offset_mm;
            let engage = (tip - stop).max(6.0);

            let mouth_margin = if b.branch_index == 1 && params.enable_branch1_ring {
                4.2
            } else {
                2.0
            };
            let hub_margin = (engage * 0.18).max(2.0);
            let avail_axial = (engage - mouth_margin - hub_margin).max(5.0);
            let label_z_center = stop + hub_margin + avail_axial * 0.5;

            let max_circ_h = (outer_radius * 0.95).clamp(3.6, 6.2);
            let w_norm = string_width_norm(&b.label_text).max(0.6);
            let max_axial_h = (avail_axial / w_norm).clamp(3.0, 6.4);
            let label_char_h = max_circ_h.min(max_axial_h);
            let label_stroke_half = (label_char_h * 0.115).clamp(0.48, 0.75);

            let tip_pt = dir * tip;
            let pad = Vec3::new(outer_radius + 1.0, outer_radius + 1.0, outer_radius + 1.0);
            bmin = bmin.min(tip_pt - pad);
            bmax = bmax.max(tip_pt + pad);

            branches.push(LocalBranch {
                branch_index: b.branch_index,
                dir,
                label_dir,
                label_up,
                stop_offset: stop,
                sleeve_tip: tip,
                label_text: b.label_text.clone(),
                label_z_center,
                label_char_h,
                label_stroke_half,
                label_depth,
            });
        }

        let flat_base_z = if params.enable_flat_base {
            let mut min_outer_z = -core_radius;
            let mut min_bore_z = f32::INFINITY;
            for br in &branches {
                let xy_rad_z = (1.0 - br.dir.z * br.dir.z).max(0.0).sqrt();
                let sleeve_low = (br.dir.z * br.sleeve_tip).min(0.0) - outer_radius * xy_rad_z;
                min_outer_z = min_outer_z.min(sleeve_low);
                let bore_start_z = br.dir.z * br.stop_offset - bore_radius * xy_rad_z;
                let bore_end_z = br.dir.z * br.sleeve_tip - bore_radius * xy_rad_z;
                min_bore_z = min_bore_z.min(bore_start_z.min(bore_end_z));
            }
            let candidate = min_outer_z + 0.85;
            if candidate < min_bore_z - (params.wall_thickness_mm * 0.65).max(1.4) {
                Some(candidate)
            } else {
                None
            }
        } else {
            None
        };

        Self {
            branches,
            core_radius,
            bore_radius,
            outer_radius,
            fillet_radius,
            chamfer_size,
            fastener_radius: (params.fastener_hole_mm * 0.5).max(0.0),
            crush_rib_count,
            crush_rib_height,
            enable_labels: params.enable_labels,
            enable_branch1_ring: params.enable_branch1_ring,
            flat_base_z,
            bbox_min: bmin,
            bbox_max: bmax,
            print_rotation,
        }
    }

    /// Evaluate the exact Signed Distance Field at point `p` (negative inside solid, positive outside).
    #[inline]
    pub fn eval(&self, p: Vec3) -> f32 {
        // 1. Smoothly filleted outer hub core + all female socket sleeves
        let mut d_outer = p.length() - self.core_radius;
        for br in &self.branches {
            let lz = p.dot(br.dir);
            let perp = p - br.dir * lz;
            let r_xy = perp.length();
            let d_sleeve = sd_capped_cylinder_z(
                r_xy,
                lz,
                0.0,
                br.sleeve_tip,
                self.outer_radius,
                0.55,
            );
            d_outer = smin_poly(d_outer, d_sleeve, self.fillet_radius);
        }

        let mut d = d_outer;

        // 2. Subtract internal cylindrical pipe bores (with optional compliant crush ribs) + 45° mouth chamfers
        for br in &self.branches {
            let lz = p.dot(br.dir);
            if lz < br.stop_offset - 3.0 {
                continue;
            }
            let lx = p.dot(br.label_dir);
            let ly = p.dot(br.label_up);
            let r_xy = (lx * lx + ly * ly).sqrt();

            let rib_inward = if self.crush_rib_count > 0 && lz < br.sleeve_tip {
                crush_rib_inward_offset(
                    lx,
                    ly,
                    r_xy,
                    lz,
                    br.sleeve_tip,
                    self.crush_rib_count,
                    self.crush_rib_height,
                )
            } else {
                0.0
            };
            let eff_bore_r = self.bore_radius - rib_inward;

            // Slight Lipschitz damping (0.88) when ribs are active keeps surface projection exact
            let d_cyl_raw = sd_capped_cylinder_z(
                r_xy,
                lz,
                br.stop_offset,
                br.sleeve_tip + 6.0,
                eff_bore_r,
                0.0,
            );
            let d_cyl = if rib_inward > 0.0 { d_cyl_raw * 0.88 } else { d_cyl_raw };

            // 45° flared chamfer cone at mouth for effortless tube insertion
            let z_chamfer = br.sleeve_tip - self.chamfer_size;
            let chamfer_r = self.bore_radius + (lz - z_chamfer).max(0.0);
            let d_chamfer_side = (r_xy - chamfer_r) * 0.70710678;
            let d_chamfer = d_chamfer_side
                .max(z_chamfer - lz)
                .max(lz - (br.sleeve_tip + 4.0));

            let d_bore = d_cyl.min(d_chamfer);
            d = d.max(-d_bore);

            // 3. Optional transverse fastener hole along `label_up` (never intersects debossed label!)
            if self.fastener_radius > 0.25 {
                let hole_z = br.stop_offset + (br.sleeve_tip - br.stop_offset) * 0.5;
                let dz = lz - hole_z;
                let d_hole = (lx * lx + dz * dz).sqrt() - self.fastener_radius;
                d = d.max(-d_hole);
            }

            // 4. Optional tactile orientation ring near mouth of Branch 1
            if self.enable_branch1_ring && br.branch_index == 1 {
                let ring_z = br.sleeve_tip - 2.3;
                let dz_ring = (lz - ring_z).abs();
                if dz_ring < 1.6 {
                    let delta_r = self.outer_radius - r_xy;
                    let ring_depth = (br.label_depth * 0.75).min(0.5);
                    let ring_half_w = ring_depth + 0.15;
                    let d_ring = (delta_r - ring_depth)
                        .max((dz_ring - ring_half_w + delta_r) * 0.70710678);
                    d = d.max(-d_ring);
                }
            }

            // 5. Debossed 45° V-groove connector/branch label on the outward face of the sleeve
            if self.enable_labels && !br.label_text.is_empty() {
                if lx > 0.0
                    && r_xy > self.outer_radius - br.label_depth - 1.2
                    && r_xy < self.outer_radius + 1.5
                {
                    let u = lz - br.label_z_center;
                    let max_rel = br.label_stroke_half + br.label_depth + 1.2;
                    let v = self.outer_radius * ly.atan2(lx);
                    let d_2d = sd_string_centerline(
                        &br.label_text,
                        u,
                        v,
                        br.label_char_h,
                        max_rel,
                    );
                    if d_2d < max_rel {
                        let delta_r = self.outer_radius - r_xy;
                        let d_groove = (delta_r - br.label_depth)
                            .max((d_2d - br.label_stroke_half + delta_r) * 0.70710678);
                        d = d.max(-d_groove);
                    }
                }
            }
        }

        // 6. Optional flat build-plate pad on bottom
        if let Some(z_floor) = self.flat_base_z {
            d = d.max(z_floor - p.z);
        }

        d
    }

    /// Analytical central-difference surface gradient (outward unit normal on zero-level set).
    #[inline]
    pub fn gradient(&self, p: Vec3, eps: f32) -> Vec3 {
        let gx = self.eval(Vec3::new(p.x + eps, p.y, p.z))
            - self.eval(Vec3::new(p.x - eps, p.y, p.z));
        let gy = self.eval(Vec3::new(p.x, p.y + eps, p.z))
            - self.eval(Vec3::new(p.x, p.y - eps, p.z));
        let gz = self.eval(Vec3::new(p.x, p.y, p.z + eps))
            - self.eval(Vec3::new(p.x, p.y, p.z - eps));
        Vec3::new(gx, gy, gz).normalize_or(Vec3::Z)
    }
}

fn compute_print_rotation(dirs: &[Vec3]) -> Mat3 {
    if dirs.is_empty() {
        return Mat3::IDENTITY;
    }

    let mut candidates: Vec<Vec3> = vec![
        Vec3::Z,
        -Vec3::Z,
        Vec3::X,
        -Vec3::X,
        Vec3::Y,
        -Vec3::Y,
    ];

    let mut sum = Vec3::ZERO;
    for &d in dirs {
        sum += d;
    }
    if sum.length() > 1e-3 {
        let u = sum.normalize();
        candidates.push(u);
        candidates.push(-u);
    }

    for i in 0..dirs.len() {
        for j in (i + 1)..dirs.len() {
            let n = dirs[i].cross(dirs[j]);
            if n.length() > 0.15 {
                let nu = n.normalize();
                candidates.push(nu);
                candidates.push(-nu);
            }
        }
    }

    let mut best_up = Vec3::Z;
    let mut best_cost = f32::INFINITY;

    for up in candidates {
        let mut cost = 0.0_f32;
        let mut flat_count = 0.0_f32;
        for &d in dirs {
            let z = d.dot(up);
            if z < -0.05 {
                cost += (-z) * (-z) * 12.0 + (-z) * 3.0;
            } else if z.abs() < 0.15 {
                flat_count += 1.0;
            } else if z < 0.65 {
                cost += (0.65 - z) * 0.6;
            }
        }
        cost -= flat_count * 0.45;
        if cost < best_cost {
            best_cost = cost;
            best_up = up;
        }
    }

    Mat3::align_to_z(best_up)
}

/// SDF for a 5-socket Fit-Test Calibration Strip matching the active crush-rib settings
/// (`-0.10, 0.00, +0.15, +0.30, +0.45 mm` nominal pipe clearance).
pub struct FitGaugeSdf {
    pub pipe_od: f32,
    pub wall: f32,
    pub height: f32,
    pub pitch: f32,
    pub crush_rib_count: u8,
    pub crush_rib_height: f32,
    pub offsets: [(f32, &'static str); 5],
    pub bbox_min: Vec3,
    pub bbox_max: Vec3,
}

impl FitGaugeSdf {
    pub fn new(params: &FrameParams) -> Self {
        let wall = params.wall_thickness_mm.clamp(2.4, 5.0);
        let crush_rib_count = params.crush_rib_count.min(12);
        let crush_rib_height = if crush_rib_count > 0 {
            params.crush_rib_height_mm.clamp(0.15, 0.90)
        } else {
            0.0
        };
        let outer_d = params.pipe_od_mm + 0.5 + (wall + crush_rib_height) * 2.0;
        let pitch = outer_d + 2.5;
        let height = 18.0_f32;
        let offsets = [
            (-0.10, "-.1"),
            (0.00, "0.0"),
            (0.15, "+.15"),
            (0.30, "+.3"),
            (0.45, "+.45"),
        ];
        let half_x = pitch * 2.0 + outer_d * 0.5 + 2.0;
        let half_y = outer_d * 0.5 + 5.0;
        Self {
            pipe_od: params.pipe_od_mm,
            wall,
            height,
            pitch,
            crush_rib_count,
            crush_rib_height,
            offsets,
            bbox_min: Vec3::new(-half_x, -half_y, -1.0),
            bbox_max: Vec3::new(half_x, half_y, height + 1.5),
        }
    }

    #[inline]
    pub fn eval(&self, p: Vec3) -> f32 {
        let outer_r = (self.pipe_od + 0.45) * 0.5 + self.crush_rib_height + self.wall;
        let strip_half_x = self.pitch * 2.0 + outer_r * 0.7;
        let strip_half_y = outer_r * 0.72;

        let bx = (p.x.abs() - strip_half_x).max(0.0);
        let by = (p.y.abs() - strip_half_y).max(0.0);
        let bz = ((p.z - 2.2).abs() - 2.2).max(0.0);
        let mut d = (bx * bx + by * by + bz * bz).sqrt()
            + (p.x.abs() - strip_half_x)
                .max(p.y.abs() - strip_half_y)
                .max((p.z - 2.2).abs() - 2.2)
                .min(0.0);

        for (i, &(_tol, _label)) in self.offsets.iter().enumerate() {
            let cx = (i as f32 - 2.0) * self.pitch;
            let r_xy = ((p.x - cx).powi(2) + p.y * p.y).sqrt();
            let d_cyl = sd_capped_cylinder_z(r_xy, p.z, 0.0, self.height, outer_r, 0.4);
            d = smin_poly(d, d_cyl, 2.0);
        }

        // Subtract bores (including matching internal crush ribs!) + chamfers + front labels
        for (i, &(tol, label)) in self.offsets.iter().enumerate() {
            let cx = (i as f32 - 2.0) * self.pitch;
            let dx = p.x - cx;
            let r_xy = (dx * dx + p.y * p.y).sqrt();
            let relieved_bore_r = (self.pipe_od + tol) * 0.5 + self.crush_rib_height;
            let rib_inward = if self.crush_rib_count > 0 && p.z < self.height {
                crush_rib_inward_offset(
                    dx,
                    p.y,
                    r_xy,
                    p.z,
                    self.height,
                    self.crush_rib_count,
                    self.crush_rib_height,
                )
            } else {
                0.0
            };
            let eff_bore_r = relieved_bore_r - rib_inward;
            let d_bore_raw = sd_capped_cylinder_z(r_xy, p.z, 2.6, self.height + 4.0, eff_bore_r, 0.0);
            let d_bore = if rib_inward > 0.0 { d_bore_raw * 0.88 } else { d_bore_raw };

            let z_ch = self.height - 1.0;
            let d_ch = ((r_xy - (relieved_bore_r + (p.z - z_ch).max(0.0))) * 0.70710678)
                .max(z_ch - p.z);
            d = d.max(-d_bore.min(d_ch));

            if p.y < 0.0 && r_xy > outer_r - 1.8 && r_xy < outer_r + 1.2 {
                let u = outer_r * dx.atan2(-p.y);
                let v = p.z - (self.height * 0.54);
                let char_h = (outer_r * 0.42).clamp(3.2, 4.8);
                let d_2d = sd_string_centerline(label, u, v, char_h, 1.5);
                if d_2d < 1.5 {
                    let delta_r = outer_r - r_xy;
                    let d_gr = (delta_r - 0.55).max((d_2d - 0.48 + delta_r) * 0.70710678);
                    d = d.max(-d_gr);
                }
            }
        }

        d.max(-p.z)
    }

    #[inline]
    pub fn gradient(&self, p: Vec3, eps: f32) -> Vec3 {
        let gx = self.eval(Vec3::new(p.x + eps, p.y, p.z))
            - self.eval(Vec3::new(p.x - eps, p.y, p.z));
        let gy = self.eval(Vec3::new(p.x, p.y + eps, p.z))
            - self.eval(Vec3::new(p.x, p.y - eps, p.z));
        let gz = self.eval(Vec3::new(p.x, p.y, p.z + eps))
            - self.eval(Vec3::new(p.x, p.y, p.z - eps));
        Vec3::new(gx, gy, gz).normalize_or(Vec3::Z)
    }
}
