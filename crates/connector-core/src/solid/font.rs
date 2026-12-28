/// Analytical 2D stroke-SDF vector font designed specifically for 3D-printable
/// debossed V-groove labels on cylindrical connector branches.
///
/// Glyphs are defined on a normalized `[0.0 .. 0.62] x [0.0 .. 1.0]` cell
/// where `(0, 0)` is bottom-left and `(0.62, 1.0)` is top-right.

const CHAR_WIDTH: f32 = 0.62;
const CHAR_ADVANCE: f32 = 0.86;

/// Euclidean distance from point `(px, py)` to 2D line segment `(ax, ay)-(bx, by)`.
#[inline]
fn sd_segment_2d(px: f32, py: f32, ax: f32, ay: f32, bx: f32, by: f32) -> f32 {
    let pax = px - ax;
    let pay = py - ay;
    let bax = bx - ax;
    let bay = by - ay;
    let denom = bax * bax + bay * bay;
    let h = if denom > 1e-10 {
        ((pax * bax + pay * bay) / denom).clamp(0.0, 1.0)
    } else {
        0.0
    };
    let dx = pax - bax * h;
    let dy = pay - bay * h;
    (dx * dx + dy * dy).sqrt()
}

/// Stroke segments `[x0, y0, x1, y1]` for uppercase ASCII + digits + punctuation.
fn glyph_segments(ch: char) -> &'static [[f32; 4]] {
    match ch.to_ascii_uppercase() {
        '0' => &[
            [0.12, 0.0, 0.50, 0.0],
            [0.50, 0.0, 0.62, 0.16],
            [0.62, 0.16, 0.62, 0.84],
            [0.62, 0.84, 0.50, 1.0],
            [0.50, 1.0, 0.12, 1.0],
            [0.12, 1.0, 0.0, 0.84],
            [0.0, 0.84, 0.0, 0.16],
            [0.0, 0.16, 0.12, 0.0],
        ],
        '1' => &[
            [0.12, 0.78, 0.34, 1.0],
            [0.34, 1.0, 0.34, 0.0],
            [0.10, 0.0, 0.56, 0.0],
        ],
        '2' => &[
            [0.02, 0.82, 0.16, 1.0],
            [0.16, 1.0, 0.48, 1.0],
            [0.48, 1.0, 0.62, 0.84],
            [0.62, 0.84, 0.62, 0.64],
            [0.62, 0.64, 0.0, 0.0],
            [0.0, 0.0, 0.62, 0.0],
        ],
        '3' => &[
            [0.04, 0.86, 0.16, 1.0],
            [0.16, 1.0, 0.48, 1.0],
            [0.48, 1.0, 0.62, 0.84],
            [0.62, 0.84, 0.62, 0.64],
            [0.62, 0.64, 0.46, 0.52],
            [0.20, 0.52, 0.46, 0.52],
            [0.46, 0.52, 0.62, 0.38],
            [0.62, 0.38, 0.62, 0.16],
            [0.62, 0.16, 0.48, 0.0],
            [0.48, 0.0, 0.16, 0.0],
            [0.16, 0.0, 0.02, 0.14],
        ],
        '4' => &[
            [0.46, 0.0, 0.46, 1.0],
            [0.46, 1.0, 0.0, 0.34],
            [0.0, 0.34, 0.62, 0.34],
        ],
        '5' => &[
            [0.60, 1.0, 0.04, 1.0],
            [0.04, 1.0, 0.04, 0.56],
            [0.04, 0.56, 0.46, 0.56],
            [0.46, 0.56, 0.62, 0.42],
            [0.62, 0.42, 0.62, 0.16],
            [0.62, 0.16, 0.48, 0.0],
            [0.48, 0.0, 0.14, 0.0],
            [0.14, 0.0, 0.02, 0.14],
        ],
        '6' => &[
            [0.56, 0.88, 0.44, 1.0],
            [0.44, 1.0, 0.16, 1.0],
            [0.16, 1.0, 0.0, 0.82],
            [0.0, 0.82, 0.0, 0.16],
            [0.0, 0.16, 0.14, 0.0],
            [0.14, 0.0, 0.48, 0.0],
            [0.48, 0.0, 0.62, 0.16],
            [0.62, 0.16, 0.62, 0.40],
            [0.62, 0.40, 0.48, 0.54],
            [0.48, 0.54, 0.0, 0.54],
        ],
        '7' => &[
            [0.0, 1.0, 0.62, 1.0],
            [0.62, 1.0, 0.22, 0.0],
        ],
        '8' => &[
            [0.14, 0.52, 0.02, 0.64],
            [0.02, 0.64, 0.02, 0.86],
            [0.02, 0.86, 0.16, 1.0],
            [0.16, 1.0, 0.46, 1.0],
            [0.46, 1.0, 0.60, 0.86],
            [0.60, 0.86, 0.60, 0.64],
            [0.60, 0.64, 0.48, 0.52],
            [0.14, 0.52, 0.48, 0.52],
            [0.14, 0.52, 0.0, 0.38],
            [0.0, 0.38, 0.0, 0.16],
            [0.0, 0.16, 0.14, 0.0],
            [0.14, 0.0, 0.48, 0.0],
            [0.48, 0.0, 0.62, 0.16],
            [0.62, 0.16, 0.62, 0.38],
            [0.62, 0.38, 0.48, 0.52],
        ],
        '9' => &[
            [0.62, 0.48, 0.14, 0.48],
            [0.14, 0.48, 0.0, 0.62],
            [0.0, 0.62, 0.0, 0.84],
            [0.0, 0.84, 0.14, 1.0],
            [0.14, 1.0, 0.48, 1.0],
            [0.48, 1.0, 0.62, 0.84],
            [0.62, 0.84, 0.62, 0.16],
            [0.62, 0.16, 0.46, 0.0],
            [0.46, 0.0, 0.12, 0.0],
        ],
        'C' => &[
            [0.60, 0.82, 0.46, 1.0],
            [0.46, 1.0, 0.16, 1.0],
            [0.16, 1.0, 0.0, 0.82],
            [0.0, 0.82, 0.0, 0.18],
            [0.0, 0.18, 0.16, 0.0],
            [0.16, 0.0, 0.46, 0.0],
            [0.46, 0.0, 0.60, 0.18],
        ],
        'A' => &[
            [0.0, 0.0, 0.31, 1.0],
            [0.31, 1.0, 0.62, 0.0],
            [0.12, 0.34, 0.50, 0.34],
        ],
        'B' => &[
            [0.0, 0.0, 0.0, 1.0],
            [0.0, 1.0, 0.44, 1.0],
            [0.44, 1.0, 0.58, 0.84],
            [0.58, 0.84, 0.58, 0.66],
            [0.58, 0.66, 0.44, 0.52],
            [0.0, 0.52, 0.46, 0.52],
            [0.46, 0.52, 0.62, 0.36],
            [0.62, 0.36, 0.62, 0.16],
            [0.62, 0.16, 0.46, 0.0],
            [0.46, 0.0, 0.0, 0.0],
        ],
        'E' => &[
            [0.60, 1.0, 0.0, 1.0],
            [0.0, 1.0, 0.0, 0.0],
            [0.0, 0.0, 0.60, 0.0],
            [0.0, 0.52, 0.48, 0.52],
        ],
        'L' => &[
            [0.04, 1.0, 0.04, 0.0],
            [0.04, 0.0, 0.60, 0.0],
        ],
        'R' => &[
            [0.0, 0.0, 0.0, 1.0],
            [0.0, 1.0, 0.46, 1.0],
            [0.46, 1.0, 0.60, 0.84],
            [0.60, 0.84, 0.60, 0.64],
            [0.60, 0.64, 0.46, 0.50],
            [0.46, 0.50, 0.0, 0.50],
            [0.34, 0.50, 0.62, 0.0],
        ],
        'T' => &[
            [0.0, 1.0, 0.62, 1.0],
            [0.31, 1.0, 0.31, 0.0],
        ],
        '-' => &[
            [0.10, 0.50, 0.52, 0.50],
        ],
        '+' => &[
            [0.08, 0.50, 0.54, 0.50],
            [0.31, 0.24, 0.31, 0.76],
        ],
        '.' => &[
            [0.26, 0.06, 0.36, 0.06],
            [0.31, 0.02, 0.31, 0.12],
        ],
        _ => &[],
    }
}

/// Precomputed string width in normalized height units (multiply by `char_height` for mm).
pub fn string_width_norm(text: &str) -> f32 {
    let n = text.chars().count();
    if n == 0 {
        0.0
    } else {
        (n as f32 - 1.0) * CHAR_ADVANCE + CHAR_WIDTH
    }
}

/// Evaluate exact 2D Euclidean distance from `(u, v)` (centered at `(0, 0)`) to the stroke
/// centerlines of `text` rendered at `char_height` (mm).
/// Returns a conservative distance `> pad` quickly if `(u, v)` is outside the string AABB.
pub fn sd_string_centerline(text: &str, u: f32, v: f32, char_height: f32, max_relevant: f32) -> f32 {
    if text.is_empty() || char_height <= 1e-4 {
        return f32::INFINITY;
    }
    let total_w = string_width_norm(text) * char_height;
    let half_w = total_w * 0.5;
    let half_h = char_height * 0.5;

    let dx_box = (u.abs() - half_w).max(0.0);
    let dy_box = (v.abs() - half_h).max(0.0);
    let box_dist = (dx_box * dx_box + dy_box * dy_box).sqrt();
    if box_dist > max_relevant {
        return box_dist;
    }

    let inv_h = 1.0 / char_height;
    let x_start = -half_w;
    let ny = (v + half_h) * inv_h;
    let mut best_norm = f32::INFINITY;

    for (ci, ch) in text.chars().enumerate() {
        let cx0 = x_start + (ci as f32) * CHAR_ADVANCE * char_height;
        let nx = (u - cx0) * inv_h;
        // Quick per-character horizontal reject
        let char_dx = if nx < 0.0 {
            -nx
        } else if nx > CHAR_WIDTH {
            nx - CHAR_WIDTH
        } else {
            0.0
        };
        if char_dx >= best_norm {
            continue;
        }
        for &[ax, ay, bx, by] in glyph_segments(ch) {
            let d = sd_segment_2d(nx, ny, ax, ay, bx, by);
            if d < best_norm {
                best_norm = d;
            }
        }
    }

    best_norm * char_height
}
