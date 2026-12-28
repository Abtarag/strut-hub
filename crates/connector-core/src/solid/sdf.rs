use crate::math::{Mat3, Vec3};
use crate::solid::font::{sd_string_centerline, string_width_norm};
use crate::solver::{ConnectorSpec, FrameParams};
use std::f32::consts::TAU;

/// Smooth polynomial union (quadratic smin) — exact outside radius `k`, creates
/// high-strength fillets across intersecting branches without boolean failures.
#[inline]
pub fn smin_poly(a: f32, b: f32, k: f32) -> f32 {
    if k <= 1e-5 {
        return a.min(b);
    }
    let h = (k - (a - b).abs()).max(0.0) / k;
    a.min(b) - h * h * k * 0.25
}

/// 2D rounded-box SDF (centered at 0, half-extents `(hx, hy)`, corner radius `r`).
#[inline]
fn sd_rounded_box_2d(x: f32, y: f32, hx: f32, hy: f32, r: f32) -> f32 {
    let qx = x.abs() - (hx - r).max(0.0);
    let qy = y.abs() - (hy - r).max(0.0);
    let out = (qx.max(0.0).powi(2) + qy.max(0.0).powi(2)).sqrt();
    let inside = qx.max(qy).min(0.0);
    out + inside - r
}

/// Signed distance to a capped prism (round cylinder OR rounded-square extrusion) along `+Z` from `z0` to `z1`.
#[inline]
fn sd_capped_profile_z(
    lx: f32,
    ly: f32,
    z: f32,
    z0: f32,
    z1: f32,
    half_extent: f32,
    is_square: bool,
    square_corner_r: f32,
    end_round: f32,
) -> f32 {
    let d_2d = if is_square {
        sd_rounded_box_2d(
            lx,
            ly,
            (half_extent - end_round).max(0.1),
            (half_extent - end_round).max(0.1),
            (square_corner_r - end_round).max(0.0),
        )
    } else {
        (lx * lx + ly * ly).sqrt() - (half_extent - end_round)
    };
    let half_h = (z1 - z0) * 0.5;
    let cz = z - (z0 + z1) * 0.5;
    let dy = cz.abs() - (half_h - end_round);
    let out = (d_2d.max(0.0).powi(2) + dy.max(0.0).powi(2)).sqrt();
    let inside = d_2d.max(dy).min(0.0);
    out + inside - end_round
}

/// Signed distance to a 3D capsule connecting `a` and `b` with radius `r`.
#[inline]
fn sd_capsule(p: Vec3, a: Vec3, b: Vec3, r: f32) -> f32 {
    let pa = p - a;
    let ba = b - a;
    let denom = ba.dot(ba);
    let h = if denom > 1e-8 {
        (pa.dot(ba) / denom).clamp(0.0, 1.0)
    } else {
        0.0
    };
    (pa - ba * h).length() - r
}

/// Compliant axial crush rib offset (inward for female sockets, outward for male plugs)
/// with a smooth 4.5 mm entry ramp near the insertion mouth/tip.
#[inline]
fn crush_rib_offset(
    lx: f32,
    ly: f32,
    r_xy: f32,
    z: f32,
    z_entry: f32,
    rib_count: u8,
    rib_height: f32,
    is_square: bool,
) -> f32 {
    if rib_count == 0 || rib_height <= 1e-4 || r_xy < 1e-3 {
        return 0.0;
    }
    let dist_from_entry = z_entry - z;
    let ramp = ((dist_from_entry - 1.4) / 4.5).clamp(0.0, 1.0);
    if ramp <= 0.0 {
        return 0.0;
    }
    let smooth_ramp = ramp * ramp * (3.0 - 2.0 * ramp);

    let rib_half_w = (0.85 + rib_height * 1.35).clamp(1.0, 1.85);
    let arc_dist = if is_square {
        // Place one centered crush rib along each of the 4 flat square walls (at lx=0 or ly=0)
        lx.abs().min(ly.abs())
    } else {
        let sector = TAU / (rib_count as f32);
        let phi = ly.atan2(lx).rem_euclid(TAU);
        let in_sector = phi.rem_euclid(sector);
        let ang_to_crest = (in_sector - sector * 0.5).abs();
        r_xy * ang_to_crest
    };

    if arc_dist >= rib_half_w {
        return 0.0;
    }
    let t = 1.0 - arc_dist / rib_half_w;
    let profile = t * t * (2.2 - 1.2 * t);
    rib_height * smooth_ramp * profile
}

#[derive(Clone, Debug)]
pub struct LocalBranch {
    pub branch_index: usize,
    pub origin: Vec3,
    pub dir: Vec3,
    pub label_dir: Vec3,
    pub label_up: Vec3,
    pub stop_offset: f32,
    pub sleeve_tip: f32,
    pub is_closing_socket: bool,
    pub label_text: String,
    pub label_z_center: f32,
    pub label_char_h: f32,
    pub label_stroke_half: f32,
    pub label_depth: f32,
}

#[derive(Clone, Debug)]
pub struct ConnectorSdf {
    pub branches: Vec<LocalBranch>,
    pub bridge_nodes: Vec<Vec3>,
    pub bridge_segments: Vec<[usize; 2]>,
    pub core_radius: f32,
    pub is_male: bool,
    pub is_square: bool,
    /// Relieved internal bore half-width (female) OR outer shoulder half-width (male).
    pub bore_radius: f32,
    /// Male plug base core half-width (inner peg).
    pub plug_radius: f32,
    /// Outer sleeve half-width (female) OR flush shoulder half-width (male).
    pub outer_radius: f32,
    pub square_corner_r: f32,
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
        let is_male = params.joint_style == "male_plug";
        let is_square = params.tube_profile == "square";
        let crush_rib_count = params.crush_rib_count.min(12);
        let crush_rib_height = if crush_rib_count > 0 {
            params.crush_rib_height_mm.clamp(0.15, 0.90)
        } else {
            0.0
        };

        let (bore_radius, plug_radius, outer_radius) = if is_male {
            let shoulder_r = params.pipe_od_mm * 0.5;
            let tight_plug_r = ((params.pipe_id_mm - params.fit_clearance_mm) * 0.5).max(2.0);
            // For male plugs with external crush ribs, recess the peg core by `rib_height`
            // so the rib tips contact `pipe_id - clearance`!
            let peg_core_r = (tight_plug_r - crush_rib_height).max(1.8);
            (shoulder_r, peg_core_r, shoulder_r)
        } else {
            let target_bore_r = (params.pipe_od_mm + params.fit_clearance_mm) * 0.5;
            let relieved_bore_r = target_bore_r + crush_rib_height;
            let sleeve_outer_r = relieved_bore_r + params.wall_thickness_mm;
            (relieved_bore_r, 0.0, sleeve_outer_r)
        };

        let profile_diag_r = if is_square {
            outer_radius * std::f32::consts::SQRT_2
        } else {
            outer_radius
        };
        let core_radius = profile_diag_r * 1.04;
        let square_corner_r = (params.wall_thickness_mm * 0.65).clamp(1.0, outer_radius * 0.35);
        let fillet_radius = params.fillet_radius_mm.clamp(1.0, profile_diag_r * 1.12);
        let chamfer_size = (params.wall_thickness_mm * 0.35).clamp(0.6, 1.4);

        let raw_dirs: Vec<Vec3> = spec.branches.iter().map(|b| Vec3::from_array(b.dir)).collect();
        let print_rotation = compute_print_rotation(&raw_dirs);

        let bridge_nodes: Vec<Vec3> = if spec.bridge_nodes.is_empty() {
            vec![Vec3::ZERO]
        } else {
            spec.bridge_nodes
                .iter()
                .map(|&n| print_rotation.mul_vec(Vec3::from_array(n)))
                .collect()
        };

        let mut branches = Vec::with_capacity(spec.branches.len());
        let core_pad = core_radius + fillet_radius * 1.25 + 4.0;
        let mut bmin = Vec3::new(f32::INFINITY, f32::INFINITY, f32::INFINITY);
        let mut bmax = Vec3::new(f32::NEG_INFINITY, f32::NEG_INFINITY, f32::NEG_INFINITY);
        for &node in &bridge_nodes {
            let cp = Vec3::new(core_pad, core_pad, core_pad);
            bmin = bmin.min(node - cp);
            bmax = bmax.max(node + cp);
        }

        let label_depth = (params.wall_thickness_mm * 0.28).clamp(0.45, 0.78);

        for b in &spec.branches {
            let origin = print_rotation.mul_vec(Vec3::from_array(b.origin_offset));
            let dir = print_rotation.mul_vec(Vec3::from_array(b.dir)).normalize_or(Vec3::Z);
            let mut label_dir = print_rotation
                .mul_vec(Vec3::from_array(b.label_dir))
                .normalize_or(Vec3::X);
            label_dir = (label_dir - dir * label_dir.dot(dir)).normalize_or(dir.orthonormal_basis().0);
            let label_up = label_dir.cross(dir).normalize_or(Vec3::Y);

            let tip = b.sleeve_tip_mm;
            let stop = b.stop_offset_mm;
            let engage = (tip - stop).max(6.0);

            // For female sockets, engrave on the straight outer sleeve `[stop..tip]`.
            // For male plugs, engrave on the exposed collar neck `[0..stop]` (or near stop shoulder)!
            let (avail_axial, label_z_center) = if is_male {
                let neck_avail = (stop - core_radius * 0.35 - 1.5).max(5.5);
                let zc = (stop - neck_avail * 0.5 - 1.2).max(core_radius * 0.45);
                (neck_avail, zc)
            } else {
                let mouth_margin = if b.branch_index == 1 && params.enable_branch1_ring {
                    4.2
                } else {
                    2.0
                };
                let hub_margin = (engage * 0.18).max(2.0);
                let av = (engage - mouth_margin - hub_margin).max(5.0);
                (av, stop + hub_margin + av * 0.5)
            };

            let max_circ_h = (outer_radius * 0.92).clamp(3.4, 6.0);
            let w_norm = string_width_norm(&b.label_text).max(0.6);
            let max_axial_h = (avail_axial / w_norm).clamp(2.8, 6.2);
            let label_char_h = max_circ_h.min(max_axial_h);
            let label_stroke_half = (label_char_h * 0.115).clamp(0.48, 0.75);

            let tip_pt = origin + dir * tip;
            let pad = Vec3::new(profile_diag_r + 1.5, profile_diag_r + 1.5, profile_diag_r + 1.5);
            bmin = bmin.min(tip_pt - pad);
            bmax = bmax.max(tip_pt + pad);

            branches.push(LocalBranch {
                branch_index: b.branch_index,
                origin,
                dir,
                label_dir,
                label_up,
                stop_offset: stop,
                sleeve_tip: tip,
                is_closing_socket: !is_male && b.is_closing_socket,
                label_text: b.label_text.clone(),
                label_z_center,
                label_char_h,
                label_stroke_half,
                label_depth,
            });
        }

        let flat_base_z = if params.enable_flat_base {
            let mut min_outer_z = f32::INFINITY;
            let mut min_bore_z = f32::INFINITY;
            for &node in &bridge_nodes {
                min_outer_z = min_outer_z.min(node.z - core_radius);
            }
            for br in &branches {
                let xy_rad_z = (1.0 - br.dir.z * br.dir.z).max(0.0).sqrt();
                let sleeve_low =
                    br.origin.z + (br.dir.z * br.sleeve_tip).min(0.0) - profile_diag_r * xy_rad_z;
                min_outer_z = min_outer_z.min(sleeve_low);
                if !is_male {
                    let bore_diag = if is_square {
                        bore_radius * std::f32::consts::SQRT_2
                    } else {
                        bore_radius
                    };
                    let bore_start_z =
                        br.origin.z + br.dir.z * br.stop_offset - bore_diag * xy_rad_z;
                    let bore_end_z = br.origin.z + br.dir.z * br.sleeve_tip - bore_diag * xy_rad_z;
                    min_bore_z = min_bore_z.min(bore_start_z.min(bore_end_z));
                }
            }
            let candidate = min_outer_z + 0.85;
            if is_male || candidate < min_bore_z - (params.wall_thickness_mm * 0.65).max(1.4) {
                Some(candidate)
            } else {
                None
            }
        } else {
            None
        };

        Self {
            branches,
            bridge_nodes,
            bridge_segments: spec.bridge_segments.clone(),
            core_radius,
            is_male,
            is_square,
            bore_radius,
            plug_radius,
            outer_radius,
            square_corner_r,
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

    #[inline]
    pub fn eval(&self, p: Vec3) -> f32 {
        // 1. Central hub core(s) + internal printed bridge beams (for merged short-edge connectors)
        let mut d_outer = f32::INFINITY;
        for &node in &self.bridge_nodes {
            let d_core = (p - node).length() - self.core_radius;
            d_outer = smin_poly(d_outer, d_core, self.fillet_radius);
        }
        for &[ia, ib] in &self.bridge_segments {
            if ia < self.bridge_nodes.len() && ib < self.bridge_nodes.len() {
                let d_beam = sd_capsule(
                    p,
                    self.bridge_nodes[ia],
                    self.bridge_nodes[ib],
                    self.outer_radius * 0.95,
                );
                d_outer = smin_poly(d_outer, d_beam, self.fillet_radius);
            }
        }

        // 2. Outer branch geometry (Female Socket sleeve OR Male Plug shoulder + spigot)
        for br in &self.branches {
            let q = p - br.origin;
            let lz = q.dot(br.dir);
            let lx = q.dot(br.label_dir);
            let ly = q.dot(br.label_up);

            if self.is_male {
                // Flush shoulder collar from 0..stop_offset
                let d_collar = sd_capped_profile_z(
                    lx,
                    ly,
                    lz,
                    0.0,
                    br.stop_offset,
                    self.outer_radius,
                    self.is_square,
                    self.square_corner_r,
                    0.45,
                );
                d_outer = smin_poly(d_outer, d_collar, self.fillet_radius);

                // Internal plug spigot from stop_offset..sleeve_tip with 45° tip lead-in + external crush ribs!
                if lz >= br.stop_offset - 3.0 {
                    let r_xy = (lx * lx + ly * ly).sqrt();
                    let rib_out = if self.crush_rib_count > 0 && lz > br.stop_offset + 1.0 {
                        crush_rib_offset(
                            lx,
                            ly,
                            r_xy,
                            lz,
                            br.sleeve_tip,
                            self.crush_rib_count,
                            self.crush_rib_height,
                            self.is_square,
                        )
                    } else {
                        0.0
                    };
                    // 45° tip taper over last 2.0 mm of peg for easy pipe insertion
                    let tip_taper = (lz - (br.sleeve_tip - 2.0)).max(0.0) * 0.65;
                    let eff_plug_r = (self.plug_radius + rib_out - tip_taper).max(1.2);
                    let d_plug_raw = sd_capped_profile_z(
                        lx,
                        ly,
                        lz,
                        br.stop_offset - 1.5,
                        br.sleeve_tip,
                        eff_plug_r,
                        self.is_square,
                        (self.square_corner_r * 0.45).max(0.5),
                        0.35,
                    );
                    let d_plug = if rib_out > 0.0 { d_plug_raw * 0.88 } else { d_plug_raw };
                    // Small 1.5 mm base fillet where peg meets shoulder for bending strength
                    d_outer = smin_poly(d_outer, d_plug, 1.4);
                }
            } else {
                let d_sleeve = sd_capped_profile_z(
                    lx,
                    ly,
                    lz,
                    0.0,
                    br.sleeve_tip,
                    self.outer_radius,
                    self.is_square,
                    self.square_corner_r,
                    0.55,
                );
                d_outer = smin_poly(d_outer, d_sleeve, self.fillet_radius);
            }
        }

        let mut d = d_outer;

        // 3. Subtractive features per branch: bores, Open-C closing slots, bolt holes, tactile ring, labels
        for br in &self.branches {
            let q = p - br.origin;
            let lz = q.dot(br.dir);
            let lx = q.dot(br.label_dir);
            let ly = q.dot(br.label_up);
            let r_xy = (lx * lx + ly * ly).sqrt();

            // 3a. Female Socket Bore + Corner Relief (square) + Crush Ribs + 45° Mouth Chamfer + Open-C Slot
            if !self.is_male && lz >= br.stop_offset - 3.0 {
                let rib_inward = if self.crush_rib_count > 0 && lz < br.sleeve_tip {
                    crush_rib_offset(
                        lx,
                        ly,
                        r_xy,
                        lz,
                        br.sleeve_tip,
                        self.crush_rib_count,
                        self.crush_rib_height,
                        self.is_square,
                    )
                } else {
                    0.0
                };
                let eff_bore_r = self.bore_radius - rib_inward;

                let mut d_cyl = sd_capped_profile_z(
                    lx,
                    ly,
                    lz,
                    br.stop_offset,
                    br.sleeve_tip + 6.0,
                    eff_bore_r,
                    self.is_square,
                    0.25,
                    0.0,
                );

                // Square tube dogbone corner-relief fillets so square bars never bind on FDM corner bulging!
                if self.is_square {
                    let c_off = self.bore_radius - 0.15;
                    let cr_dx = lx.abs() - c_off;
                    let cr_dy = ly.abs() - c_off;
                    let d_corner = ((cr_dx * cr_dx + cr_dy * cr_dy).sqrt() - 0.85)
                        .max(br.stop_offset - lz)
                        .max(lz - (br.sleeve_tip + 6.0));
                    d_cyl = d_cyl.min(d_corner);
                }

                if rib_inward > 0.0 {
                    d_cyl *= 0.88;
                }

                // 45° flared chamfer at mouth
                let z_chamfer = br.sleeve_tip - self.chamfer_size;
                let flare = (lz - z_chamfer).max(0.0);
                let d_ch_2d = if self.is_square {
                    sd_rounded_box_2d(lx, ly, self.bore_radius + flare, self.bore_radius + flare, 0.4)
                } else {
                    r_xy - (self.bore_radius + flare)
                };
                let d_chamfer = (d_ch_2d * 0.70710678)
                    .max(z_chamfer - lz)
                    .max(lz - (br.sleeve_tip + 4.0));

                let mut d_bore = d_cyl.min(d_chamfer);

                // Open-C drop-in closing cradle along +label_up (`ly > 0`), leaving +label_dir (engraved label!) intact!
                if br.is_closing_socket {
                    let slot_half_x = self.bore_radius + 0.15;
                    let d_slot_x = lx.abs() - slot_half_x;
                    let d_slot_y = -(ly - 0.05 * self.bore_radius);
                    let d_slot_z = (br.stop_offset + 1.2 - lz).max(lz - (br.sleeve_tip + 6.0));
                    let d_slot = d_slot_x.max(d_slot_y).max(d_slot_z);
                    d_bore = d_bore.min(d_slot);
                }

                d = d.max(-d_bore);

                // Circumferential zip-tie retention groove around Open-C closing cradle midpoint
                if br.is_closing_socket {
                    let z_tie = br.stop_offset + (br.sleeve_tip - br.stop_offset) * 0.55;
                    let dz_tie = (lz - z_tie).abs();
                    if dz_tie < 2.2 {
                        let surf_dist = if self.is_square {
                            self.outer_radius - lx.abs().max(ly.abs())
                        } else {
                            self.outer_radius - r_xy
                        };
                        let d_tie = (surf_dist - 0.9).max(dz_tie - 1.4);
                        d = d.max(-d_tie);
                    }
                }
            }

            // 3b. Optional transverse fastener hole along `label_up` (never intersects debossed label!)
            if self.fastener_radius > 0.25 && lz >= br.stop_offset - 2.0 {
                let hole_z = br.stop_offset + (br.sleeve_tip - br.stop_offset) * 0.5;
                let dz = lz - hole_z;
                let d_hole = (lx * lx + dz * dz).sqrt() - self.fastener_radius;
                d = d.max(-d_hole);
            }

            // 3c. Optional tactile orientation ring on Branch 1
            if self.enable_branch1_ring && br.branch_index == 1 {
                let ring_z = if self.is_male {
                    (br.stop_offset - 1.8).max(2.0)
                } else {
                    br.sleeve_tip - 2.3
                };
                let dz_ring = (lz - ring_z).abs();
                if dz_ring < 1.6 {
                    let delta_r = if self.is_square {
                        self.outer_radius - lx.abs().max(ly.abs())
                    } else {
                        self.outer_radius - r_xy
                    };
                    let ring_depth = (br.label_depth * 0.75).min(0.5);
                    let ring_half_w = ring_depth + 0.15;
                    let d_ring = (delta_r - ring_depth)
                        .max((dz_ring - ring_half_w + delta_r) * 0.70710678);
                    d = d.max(-d_ring);
                }
            }

            // 3d. Debossed 45° V-groove connector/branch label on outward face (`+label_dir`)
            if self.enable_labels && !br.label_text.is_empty() && lx > 0.0 {
                let (in_band, delta_r, v_coord) = if self.is_square {
                    let dr = self.outer_radius - lx;
                    (
                        dr > -1.5 && dr < br.label_depth + 1.2 && ly.abs() < self.outer_radius,
                        dr,
                        ly,
                    )
                } else {
                    let dr = self.outer_radius - r_xy;
                    (
                        dr > -1.5 && dr < br.label_depth + 1.2,
                        dr,
                        self.outer_radius * ly.atan2(lx),
                    )
                };

                if in_band {
                    let u = lz - br.label_z_center;
                    let max_rel = br.label_stroke_half + br.label_depth + 1.2;
                    let d_2d = sd_string_centerline(
                        &br.label_text,
                        u,
                        v_coord,
                        br.label_char_h,
                        max_rel,
                    );
                    if d_2d < max_rel {
                        let d_groove = (delta_r - br.label_depth)
                            .max((d_2d - br.label_stroke_half + delta_r) * 0.70710678);
                        d = d.max(-d_groove);
                    }
                }
            }
        }

        // 4. Optional flat build-plate pad on bottom
        if let Some(z_floor) = self.flat_base_z {
            d = d.max(z_floor - p.z);
        }

        d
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

/// Adaptive 5-tolerance Fit-Test Calibration Strip matching active Profile (Round / Square),
/// Joint Style (Female Socket / Male Plug), and Crush Ribs!
pub struct FitGaugeSdf {
    pub pipe_od: f32,
    pub pipe_id: f32,
    pub is_male: bool,
    pub is_square: bool,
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
        let is_male = params.joint_style == "male_plug";
        let is_square = params.tube_profile == "square";
        let wall = params.wall_thickness_mm.clamp(2.4, 5.0);
        let crush_rib_count = params.crush_rib_count.min(12);
        let crush_rib_height = if crush_rib_count > 0 {
            params.crush_rib_height_mm.clamp(0.15, 0.90)
        } else {
            0.0
        };
        let outer_d = if is_male {
            params.pipe_od_mm.max(params.pipe_id_mm + 4.0)
        } else {
            params.pipe_od_mm + 0.5 + (wall + crush_rib_height) * 2.0
        };
        let pitch = outer_d + 3.0;
        let height = 18.0_f32;
        let offsets = [
            (-0.10, "-.1"),
            (0.00, "0.0"),
            (0.15, "+.15"),
            (0.30, "+.3"),
            (0.45, "+.45"),
        ];
        let half_x = pitch * 2.0 + outer_d * 0.5 + 2.5;
        let half_y = outer_d * 0.5 + 5.0;
        Self {
            pipe_od: params.pipe_od_mm,
            pipe_id: params.pipe_id_mm,
            is_male,
            is_square,
            wall,
            height,
            pitch,
            crush_rib_count,
            crush_rib_height,
            offsets,
            bbox_min: Vec3::new(-half_x, -half_y, -1.0),
            bbox_max: Vec3::new(half_x, half_y, height + 2.0),
        }
    }

    #[inline]
    pub fn eval(&self, p: Vec3) -> f32 {
        let outer_r = if self.is_male {
            self.pipe_od * 0.5
        } else {
            (self.pipe_od + 0.45) * 0.5 + self.crush_rib_height + self.wall
        };
        let strip_half_x = self.pitch * 2.0 + outer_r * 0.75;
        let strip_half_y = outer_r * 0.78;
        let base_h = if self.is_male { 5.0 } else { 2.2 };

        let bx = (p.x.abs() - strip_half_x).max(0.0);
        let by = (p.y.abs() - strip_half_y).max(0.0);
        let bz = ((p.z - base_h).abs() - base_h).max(0.0);
        let mut d = (bx * bx + by * by + bz * bz).sqrt()
            + (p.x.abs() - strip_half_x)
                .max(p.y.abs() - strip_half_y)
                .max((p.z - base_h).abs() - base_h)
                .min(0.0);

        if self.is_male {
            // 5 upright male test plugs of decreasing diameter (pipe_id - tol)
            for (i, &(tol, label)) in self.offsets.iter().enumerate() {
                let cx = (i as f32 - 2.0) * self.pitch;
                let dx = p.x - cx;
                let r_xy = (dx * dx + p.y * p.y).sqrt();
                let peg_core_r = ((self.pipe_id - tol) * 0.5 - self.crush_rib_height).max(2.0);
                let rib_out = if self.crush_rib_count > 0 && p.z > base_h * 2.0 {
                    crush_rib_offset(
                        dx,
                        p.y,
                        r_xy,
                        p.z,
                        self.height,
                        self.crush_rib_count,
                        self.crush_rib_height,
                        self.is_square,
                    )
                } else {
                    0.0
                };
                let tip_taper = (p.z - (self.height - 1.8)).max(0.0) * 0.65;
                let eff_r = (peg_core_r + rib_out - tip_taper).max(1.2);
                let d_peg_raw = sd_capped_profile_z(
                    dx,
                    p.y,
                    p.z,
                    base_h * 1.5,
                    self.height,
                    eff_r,
                    self.is_square,
                    0.8,
                    0.3,
                );
                let d_peg = if rib_out > 0.0 { d_peg_raw * 0.88 } else { d_peg_raw };
                d = smin_poly(d, d_peg, 1.2);

                // Engrave tolerance label on the front face of the base bar beneath each peg
                if p.y < 0.0 && p.y > -strip_half_y - 1.2 && p.y < -strip_half_y + 1.8 && p.z < base_h * 2.0 {
                    let u = dx;
                    let v = p.z - base_h;
                    let d_2d = sd_string_centerline(label, u, v, 3.6, 1.5);
                    if d_2d < 1.5 {
                        let dr = p.y + strip_half_y;
                        let d_gr = (dr - 0.55).max((d_2d - 0.45 + dr) * 0.70710678);
                        d = d.max(-d_gr);
                    }
                }
            }
        } else {
            let corner_r = (self.wall * 0.65).clamp(1.0, outer_r * 0.35);
            for i in 0..self.offsets.len() {
                let cx = (i as f32 - 2.0) * self.pitch;
                let dx = p.x - cx;
                let d_cyl = sd_capped_profile_z(
                    dx,
                    p.y,
                    p.z,
                    0.0,
                    self.height,
                    outer_r,
                    self.is_square,
                    corner_r,
                    0.4,
                );
                d = smin_poly(d, d_cyl, 2.0);
            }

            for (i, &(tol, label)) in self.offsets.iter().enumerate() {
                let cx = (i as f32 - 2.0) * self.pitch;
                let dx = p.x - cx;
                let r_xy = (dx * dx + p.y * p.y).sqrt();
                let relieved_bore_r = (self.pipe_od + tol) * 0.5 + self.crush_rib_height;
                let rib_inward = if self.crush_rib_count > 0 && p.z < self.height {
                    crush_rib_offset(
                        dx,
                        p.y,
                        r_xy,
                        p.z,
                        self.height,
                        self.crush_rib_count,
                        self.crush_rib_height,
                        self.is_square,
                    )
                } else {
                    0.0
                };
                let eff_bore_r = relieved_bore_r - rib_inward;
                let mut d_bore = sd_capped_profile_z(
                    dx,
                    p.y,
                    p.z,
                    2.6,
                    self.height + 4.0,
                    eff_bore_r,
                    self.is_square,
                    0.25,
                    0.0,
                );
                if self.is_square {
                    let c_off = relieved_bore_r - 0.15;
                    let cr_dx = dx.abs() - c_off;
                    let cr_dy = p.y.abs() - c_off;
                    let d_c = ((cr_dx * cr_dx + cr_dy * cr_dy).sqrt() - 0.85).max(2.6 - p.z);
                    d_bore = d_bore.min(d_c);
                }
                if rib_inward > 0.0 {
                    d_bore *= 0.88;
                }

                let z_ch = self.height - 1.0;
                let flare = (p.z - z_ch).max(0.0);
                let d_ch_2d = if self.is_square {
                    sd_rounded_box_2d(dx, p.y, relieved_bore_r + flare, relieved_bore_r + flare, 0.4)
                } else {
                    r_xy - (relieved_bore_r + flare)
                };
                let d_ch = (d_ch_2d * 0.70710678).max(z_ch - p.z);
                d = d.max(-d_bore.min(d_ch));

                // Front label at -Y side
                let (in_band, delta_r, u_coord) = if self.is_square {
                    let dr = outer_r + p.y;
                    (p.y < 0.0 && dr > -1.2 && dr < 1.8 && dx.abs() < outer_r, dr, dx)
                } else {
                    let dr = outer_r - r_xy;
                    (p.y < 0.0 && dr > -1.2 && dr < 1.8, dr, outer_r * dx.atan2(-p.y))
                };
                if in_band {
                    let v = p.z - (self.height * 0.54);
                    let char_h = (outer_r * 0.42).clamp(3.2, 4.8);
                    let d_2d = sd_string_centerline(label, u_coord, v, char_h, 1.5);
                    if d_2d < 1.5 {
                        let d_gr = (delta_r - 0.55).max((d_2d - 0.48 + delta_r) * 0.70710678);
                        d = d.max(-d_gr);
                    }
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
