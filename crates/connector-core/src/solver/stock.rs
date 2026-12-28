use crate::solver::{SolvedEdge, StockPipePlan};

const SCALE: f32 = 10.0; // 0.1 mm integer precision for exact kerf arithmetic
const NODE_BUDGET: usize = 80_000;
const MAX_PATTERNS_PER_NODE: usize = 192;

#[derive(Clone)]
struct BinResult {
    /// Each bin is a list of `(type_index, count)` pairs.
    bins: Vec<Vec<(usize, u32)>>,
    max_remnant: u32,
}

/// Exact Branch-and-Bound 1D Cutting-Stock Solver (Bin-Completion with Martello-Toth L2 bounds).
///
/// Accounts for saw kerf cleanly via the exact transformation:
///   sum(l_i) + (m - 1) * K <= S   <==>   sum(l_i + K) <= S + K.
///
/// Minimizes total stock pipes required first, and maximizes the largest single reusable
/// leftover remnant (consolidating offcuts onto the last pipe) as a secondary objective.
/// Runs with a strict node budget so even worst-case synthetic inputs never stall WASM.
pub fn build_stock_plan(
    edges: &[SolvedEdge],
    stock_len: f32,
    kerf: f32,
) -> (Vec<StockPipePlan>, f32) {
    let stock_u = (stock_len.max(10.0) * SCALE).floor() as u32;
    let kerf_u = (kerf.max(0.0) * SCALE).round() as u32;
    let cap = stock_u.saturating_add(kerf_u).max(1);

    let mut normal_items: Vec<(u32, f32, String)> = Vec::new();
    let mut oversized_items: Vec<(f32, String)> = Vec::new();

    for e in edges {
        if e.cut_length_mm <= 0.5 {
            continue;
        }
        let len_r = round1(e.cut_length_mm);
        let len_u = (len_r * SCALE).round() as u32;
        if len_u == 0 {
            continue;
        }
        if len_u > stock_u {
            oversized_items.push((len_r, e.id.clone()));
        } else {
            normal_items.push((len_u + kerf_u, len_r, e.id.clone()));
        }
    }

    // Sort normal items longest-first for canonical deterministic grouping & assignment
    normal_items.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.2.cmp(&b.2)));

    // Group identical effective weights into `(weight, count)` buckets + original item queues
    let mut types: Vec<u32> = Vec::new();
    let mut counts: Vec<u32> = Vec::new();
    let mut queues: Vec<Vec<(f32, String)>> = Vec::new();

    for (w, len_r, eid) in normal_items {
        if let Some(&last_w) = types.last() {
            if last_w == w {
                *counts.last_mut().unwrap() += 1;
                queues.last_mut().unwrap().push((len_r, eid));
                continue;
            }
        }
        types.push(w);
        counts.push(1);
        queues.push(vec![(len_r, eid)]);
    }

    let mut out_bins: Vec<StockPipePlan> = Vec::new();

    if !types.is_empty() {
        let solved_bins = solve_exact_bin_packing(&types, &counts, cap);
        // Materialize concrete StockPipePlan entries using exact original cut lengths & edge IDs
        let mut cursor = vec![0usize; types.len()];
        let mut raw_plans: Vec<(f32, f32, Vec<f32>, Vec<String>)> =
            Vec::with_capacity(solved_bins.len());

        for pat in solved_bins {
            let mut cuts_mm: Vec<f32> = Vec::new();
            let mut edge_ids: Vec<String> = Vec::new();
            for (ti, cnt) in pat {
                for _ in 0..cnt {
                    let (len_r, ref eid) = queues[ti][cursor[ti]];
                    cursor[ti] += 1;
                    cuts_mm.push(len_r);
                    edge_ids.push(eid.clone());
                }
            }
            if cuts_mm.is_empty() {
                continue;
            }
            let cuts_sum: f32 = cuts_mm.iter().sum();
            let kerf_total = if cuts_mm.len() > 1 {
                (cuts_mm.len() - 1) as f32 * kerf.max(0.0)
            } else {
                0.0
            };
            let used = round1(cuts_sum + kerf_total);
            let waste = round1((stock_len - used).max(0.0));
            raw_plans.push((used, waste, cuts_mm, edge_ids));
        }

        // Order pipes most-utilized first so the largest usable spare offcut sits cleanly on the last pipe
        raw_plans.sort_by(|a, b| {
            b.0.partial_cmp(&a.0)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| a.2.len().cmp(&b.2.len()))
        });

        for (used, waste, cuts_mm, edge_ids) in raw_plans {
            out_bins.push(StockPipePlan {
                pipe_index: out_bins.len() + 1,
                cuts_mm,
                edge_ids,
                used_mm: used,
                waste_mm: waste,
            });
        }
    }

    // Append any oversized cuts (> stock_len) as single-cut pipes so diagnostics remain complete
    oversized_items.sort_by(|a, b| {
        b.0.partial_cmp(&a.0)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.1.cmp(&b.1))
    });
    for (len_r, eid) in oversized_items {
        out_bins.push(StockPipePlan {
            pipe_index: out_bins.len() + 1,
            cuts_mm: vec![len_r],
            edge_ids: vec![eid],
            used_mm: len_r,
            waste_mm: 0.0,
        });
    }

    let total_waste = round1(out_bins.iter().map(|b| b.waste_mm).sum());
    (out_bins, total_waste)
}

/// Core exact 1D Bin-Completion Branch-and-Bound solver over sorted descending `(types, counts)`.
fn solve_exact_bin_packing(types: &[u32], counts: &[u32], cap: u32) -> Vec<Vec<(usize, u32)>> {
    let total_weight: u64 = types
        .iter()
        .zip(counts.iter())
        .map(|(&w, &c)| (w as u64) * (c as u64))
        .sum();
    if total_weight == 0 {
        return Vec::new();
    }
    if total_weight <= cap as u64 {
        let pat: Vec<(usize, u32)> = counts
            .iter()
            .enumerate()
            .filter(|&(_, &c)| c > 0)
            .map(|(i, &c)| (i, c))
            .collect();
        return vec![pat];
    }

    // 1. Compute initial lower bound (Martello-Toth L2)
    let root_lb = martello_toth_l2(types, counts, cap);

    // 2. Compute three fast primal upper bounds (FFD, BFD, Greedy Tightest-Bin)
    let mut best = heuristic_pack(types, counts, cap, false); // FFD
    let bfd = heuristic_pack(types, counts, cap, true); // BFD
    if is_better(&bfd, &best) {
        best = bfd;
    }
    let greedy_tight = greedy_tight_bin_pack(types, counts, cap);
    if is_better(&greedy_tight, &best) {
        best = greedy_tight;
    }

    // If a primal heuristic already matches the provable L2 lower bound, we are globally optimal!
    if best.bins.len() <= root_lb {
        return best.bins;
    }

    // 3. Exact Bin-Completion Branch-and-Bound search to strictly improve bin count down to OPT
    let mut rem_counts = counts.to_vec();
    let mut current: Vec<Vec<(usize, u32)>> = Vec::with_capacity(best.bins.len());
    let mut nodes_visited = 0usize;

    bnb_search(
        types,
        &mut rem_counts,
        total_weight,
        cap,
        root_lb,
        &mut current,
        &mut best,
        &mut nodes_visited,
    );

    best.bins
}

#[inline]
fn is_better(cand: &BinResult, best: &BinResult) -> bool {
    cand.bins.len() < best.bins.len()
        || (cand.bins.len() == best.bins.len() && cand.max_remnant > best.max_remnant)
}

fn compute_max_remnant(types: &[u32], bins: &[Vec<(usize, u32)>], cap: u32) -> u32 {
    let mut max_rem = 0u32;
    for pat in bins {
        let used: u32 = pat.iter().map(|&(ti, c)| types[ti] * c).sum();
        let rem = cap.saturating_sub(used);
        if rem > max_rem {
            max_rem = rem;
        }
    }
    max_rem
}

/// Fast First-Fit Decreasing (`best_fit = false`) or Best-Fit Decreasing (`best_fit = true`).
fn heuristic_pack(types: &[u32], counts: &[u32], cap: u32, best_fit: bool) -> BinResult {
    let mut bins: Vec<Vec<(usize, u32)>> = Vec::new();
    let mut rem: Vec<u32> = Vec::new();

    for (ti, &cnt) in counts.iter().enumerate() {
        let w = types[ti];
        for _ in 0..cnt {
            let mut chosen: Option<usize> = None;
            if best_fit {
                let mut best_left = u32::MAX;
                for (bi, &r) in rem.iter().enumerate() {
                    if r >= w {
                        let left = r - w;
                        if left < best_left {
                            best_left = left;
                            chosen = Some(bi);
                            if left == 0 {
                                break;
                            }
                        }
                    }
                }
            } else {
                for (bi, &r) in rem.iter().enumerate() {
                    if r >= w {
                        chosen = Some(bi);
                        break;
                    }
                }
            }

            if let Some(bi) = chosen {
                rem[bi] -= w;
                if let Some(last) = bins[bi].last_mut() {
                    if last.0 == ti {
                        last.1 += 1;
                    } else {
                        bins[bi].push((ti, 1));
                    }
                } else {
                    bins[bi].push((ti, 1));
                }
            } else {
                bins.push(vec![(ti, 1)]);
                rem.push(cap - w);
            }
        }
    }

    let max_remnant = rem.into_iter().max().unwrap_or(0);
    BinResult { bins, max_remnant }
}

/// Greedy Tightest-Bin Packing: repeatedly selects the tightest-fitting valid pattern containing
/// the largest remaining item. Often hits exact OPT and maximizes the final reusable offcut!
fn greedy_tight_bin_pack(types: &[u32], counts: &[u32], cap: u32) -> BinResult {
    let mut rem_counts = counts.to_vec();
    let mut bins: Vec<Vec<(usize, u32)>> = Vec::new();

    loop {
        let Some(first_idx) = rem_counts.iter().position(|&c| c > 0) else {
            break;
        };
        let w0 = types[first_idx];
        rem_counts[first_idx] -= 1;

        let mut best_rem = cap - w0;
        let mut best_tail: Vec<(usize, u32)> = Vec::new();
        let mut cur_tail: Vec<(usize, u32)> = Vec::new();
        let mut steps = 0usize;

        find_tightest_fill(
            types,
            &rem_counts,
            first_idx,
            cap - w0,
            &mut cur_tail,
            &mut best_rem,
            &mut best_tail,
            &mut steps,
            4000,
        );

        let mut pat = Vec::with_capacity(best_tail.len() + 1);
        let mut extra_first = 0u32;
        for &(ti, c) in &best_tail {
            rem_counts[ti] -= c;
            if ti == first_idx {
                extra_first += c;
            }
        }
        pat.push((first_idx, 1 + extra_first));
        for &(ti, c) in &best_tail {
            if ti != first_idx {
                pat.push((ti, c));
            }
        }
        bins.push(pat);
    }

    let max_remnant = compute_max_remnant(types, &bins, cap);
    BinResult { bins, max_remnant }
}

fn find_tightest_fill(
    types: &[u32],
    counts: &[u32],
    start: usize,
    rem: u32,
    cur: &mut Vec<(usize, u32)>,
    best_rem: &mut u32,
    best: &mut Vec<(usize, u32)>,
    steps: &mut usize,
    step_limit: usize,
) {
    if rem < *best_rem {
        *best_rem = rem;
        best.clear();
        best.extend_from_slice(cur);
        if rem == 0 {
            return;
        }
    }
    if *steps >= step_limit || start >= types.len() {
        return;
    }
    *steps += 1;

    // Upper-bound remaining suffix volume check
    for i in start..types.len() {
        let avail = counts[i];
        if avail == 0 {
            continue;
        }
        let w = types[i];
        if w > rem {
            continue;
        }
        let max_take = avail.min(rem / w);
        for take in (1..=max_take).rev() {
            cur.push((i, take));
            find_tightest_fill(
                types,
                counts,
                i + 1,
                rem - take * w,
                cur,
                best_rem,
                best,
                steps,
                step_limit,
            );
            cur.pop();
            if *best_rem == 0 || *steps >= step_limit {
                return;
            }
        }
    }
}

/// Martello-Toth L2 lower bound for 1D Bin Packing over sorted descending `(types, counts)`.
fn martello_toth_l2(types: &[u32], counts: &[u32], cap: u32) -> usize {
    let mut total_w = 0u64;
    for (&w, &c) in types.iter().zip(counts.iter()) {
        total_w += (w as u64) * (c as u64);
    }
    if total_w == 0 {
        return 0;
    }
    let cap64 = cap as u64;
    let mut best_lb = ((total_w + cap64 - 1) / cap64) as usize;
    let half_cap = cap / 2;

    // Evaluate L2(alpha) at every distinct active weight <= cap/2 (plus half_cap)
    let eval_alpha = |alpha: u32| -> usize {
        if alpha == 0 || alpha > half_cap {
            return 0;
        }
        let upper = cap - alpha;
        let mut n1 = 0u64;
        let mut n2 = 0u64;
        let mut sum_n2 = 0u64;
        let mut sum_n3 = 0u64;

        for (&w, &c) in types.iter().zip(counts.iter()) {
            if c == 0 {
                continue;
            }
            let c64 = c as u64;
            if w > upper {
                n1 += c64;
            } else if w > half_cap {
                n2 += c64;
                sum_n2 += (w as u64) * c64;
            } else if w >= alpha {
                sum_n3 += (w as u64) * c64;
            }
        }

        let resid_n2 = n2 * cap64 - sum_n2;
        let extra = if sum_n3 > resid_n2 {
            (sum_n3 - resid_n2 + cap64 - 1) / cap64
        } else {
            0
        };
        (n1 + n2 + extra) as usize
    };

    best_lb = best_lb.max(eval_alpha(half_cap));
    for (&w, &c) in types.iter().zip(counts.iter()) {
        if c > 0 && w <= half_cap {
            best_lb = best_lb.max(eval_alpha(w));
        }
    }
    best_lb
}

/// Recursive Bin-Completion Branch-and-Bound with Martello-Toth dominance reductions.
#[allow(clippy::too_many_arguments)]
fn bnb_search(
    types: &[u32],
    counts: &mut [u32],
    rem_weight: u64,
    cap: u32,
    root_lb: usize,
    current: &mut Vec<Vec<(usize, u32)>>,
    best: &mut BinResult,
    nodes_visited: &mut usize,
) {
    if *nodes_visited >= NODE_BUDGET || best.bins.len() <= root_lb {
        return;
    }

    // All items placed!
    if rem_weight == 0 {
        let cand = BinResult {
            bins: current.clone(),
            max_remnant: compute_max_remnant(types, current, cap),
        };
        if is_better(&cand, best) {
            *best = cand;
        }
        return;
    }

    // Single remaining bin closure: all remaining items fit together in 1 final pipe!
    if rem_weight <= cap as u64 {
        let final_bin_count = current.len() + 1;
        if final_bin_count < best.bins.len() {
            let pat: Vec<(usize, u32)> = counts
                .iter()
                .enumerate()
                .filter(|&(_, &c)| c > 0)
                .map(|(i, &c)| (i, c))
                .collect();
            current.push(pat);
            let cand = BinResult {
                bins: current.clone(),
                max_remnant: compute_max_remnant(types, current, cap),
            };
            if is_better(&cand, best) {
                *best = cand;
            }
            current.pop();
        }
        return;
    }

    // Fast L1 pruning before computing L2
    let l1 = ((rem_weight + cap as u64 - 1) / cap as u64) as usize;
    if current.len() + l1 >= best.bins.len() {
        return;
    }

    // Tight Martello-Toth L2 pruning
    let l2 = martello_toth_l2(types, counts, cap);
    if current.len() + l2 >= best.bins.len() {
        return;
    }

    *nodes_visited += 1;

    // Locate largest remaining item `i0` and smallest remaining item `i_min`
    let Some(i0) = counts.iter().position(|&c| c > 0) else {
        return;
    };
    let i_min = counts.iter().rposition(|&c| c > 0).unwrap();
    let w0 = types[i0];
    let w_min = types[i_min];

    // Dominance Rule 1 (Singleton): largest item cannot pair with even the smallest remaining item
    if w0 + w_min > cap {
        counts[i0] -= 1;
        current.push(vec![(i0, 1)]);
        bnb_search(
            types,
            counts,
            rem_weight - w0 as u64,
            cap,
            root_lb,
            current,
            best,
            nodes_visited,
        );
        current.pop();
        counts[i0] += 1;
        return;
    }

    // Dominance Rule 2 (Martello-Toth Exact Pair): if `w0 + w_j == cap`, pairing `{i0, j}` is provably optimal!
    let target = cap - w0;
    if let Ok(j) = types[i0..].binary_search_by(|probe| target.cmp(probe)) {
        let j_idx = i0 + j;
        let needed = if j_idx == i0 { 2 } else { 1 };
        if counts[j_idx] >= needed {
            counts[i0] -= 1;
            counts[j_idx] -= 1;
            let pat = if j_idx == i0 {
                vec![(i0, 2)]
            } else {
                vec![(i0, 1), (j_idx, 1)]
            };
            current.push(pat);
            bnb_search(
                types,
                counts,
                rem_weight - cap as u64,
                cap,
                root_lb,
                current,
                best,
                nodes_visited,
            );
            current.pop();
            counts[j_idx] += 1;
            counts[i0] += 1;
            return;
        }
    }

    // Generate maximal (undominated) bin completions containing at least 1 copy of `i0`
    counts[i0] -= 1;
    let mut patterns: Vec<(u32, Vec<(usize, u32)>)> = Vec::new();
    let mut cur_tail: Vec<(usize, u32)> = Vec::new();
    generate_maximal_completions(
        types,
        counts,
        i0,
        cap - w0,
        u32::MAX,
        &mut cur_tail,
        &mut patterns,
        MAX_PATTERNS_PER_NODE * 2,
    );
    counts[i0] += 1;

    // Order tightest-fit (least leftover) first for rapid incumbent tightening & largest final remnant
    patterns.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.len().cmp(&b.1.len())));
    patterns.truncate(MAX_PATTERNS_PER_NODE);

    for (leftover, tail) in patterns {
        let bin_weight = (cap - leftover) as u64;
        counts[i0] -= 1;
        let mut extra_i0 = 0u32;
        for &(ti, c) in &tail {
            counts[ti] -= c;
            if ti == i0 {
                extra_i0 += c;
            }
        }
        let mut pat = Vec::with_capacity(tail.len() + 1);
        pat.push((i0, 1 + extra_i0));
        for &(ti, c) in &tail {
            if ti != i0 {
                pat.push((ti, c));
            }
        }
        current.push(pat);

        bnb_search(
            types,
            counts,
            rem_weight - bin_weight,
            cap,
            root_lb,
            current,
            best,
            nodes_visited,
        );

        current.pop();
        for &(ti, c) in &tail {
            counts[ti] += c;
        }
        counts[i0] += 1;

        if *nodes_visited >= NODE_BUDGET || best.bins.len() <= root_lb {
            return;
        }
    }
}

/// Generate maximal feasible completions for a bin with remaining capacity `rem`.
/// `min_skipped_w` tracks the smallest weight of any available item that was skipped (left unused),
/// ensuring a completion is only emitted if NO available item could still fit (`rem < min_skipped_w`).
#[allow(clippy::too_many_arguments)]
fn generate_maximal_completions(
    types: &[u32],
    counts: &[u32],
    idx: usize,
    rem: u32,
    min_skipped_w: u32,
    cur: &mut Vec<(usize, u32)>,
    out: &mut Vec<(u32, Vec<(usize, u32)>)>,
    cap_limit: usize,
) {
    if out.len() >= cap_limit {
        return;
    }
    if idx >= types.len() {
        if rem < min_skipped_w {
            out.push((rem, cur.clone()));
        }
        return;
    }

    let avail = counts[idx];
    let w = types[idx];
    if avail == 0 || w > rem {
        // Cannot fit any copy of `idx`
        let next_min_skip = if avail > 0 { min_skipped_w.min(w) } else { min_skipped_w };
        generate_maximal_completions(types, counts, idx + 1, rem, next_min_skip, cur, out, cap_limit);
        return;
    }

    let max_take = avail.min(rem / w);
    // Try largest multiplicity first so tightest-fit patterns are discovered immediately
    for take in (0..=max_take).rev() {
        let next_min_skip = if take < avail {
            min_skipped_w.min(w)
        } else {
            min_skipped_w
        };
        if take > 0 {
            cur.push((idx, take));
        }
        generate_maximal_completions(
            types,
            counts,
            idx + 1,
            rem - take * w,
            next_min_skip,
            cur,
            out,
            cap_limit,
        );
        if take > 0 {
            cur.pop();
        }
        if out.len() >= cap_limit {
            return;
        }
    }
}

#[inline]
fn round1(v: f32) -> f32 {
    (v * 10.0).round() / 10.0
}
