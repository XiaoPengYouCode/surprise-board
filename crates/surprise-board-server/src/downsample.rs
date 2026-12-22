#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SamplePoint {
    pub x: f64,
    pub y: f64,
    pub step: i64,
}

#[must_use]
pub fn lttb_downsample(points: &[SamplePoint], threshold: usize) -> Vec<SamplePoint> {
    let n = points.len();
    if threshold == 0 || n <= threshold || threshold < 3 {
        if threshold > 0 && threshold < 3 && n > threshold {
            return match threshold {
                1 => vec![points[n - 1]],
                2 => vec![points[0], points[n - 1]],
                _ => points.to_vec(),
            };
        }
        return points.to_vec();
    }

    let mut sampled = Vec::with_capacity(threshold);
    sampled.push(points[0]);

    let bucket_size = (n - 2) as f64 / (threshold - 2) as f64;
    let mut prev_selected = 0usize;

    for i in 0..(threshold - 2) {
        let cur_start = bucket_bound(i, bucket_size, n - 1);
        let cur_end = bucket_bound(i + 1, bucket_size, n - 1);

        let next_start = cur_end;
        let next_end = if i + 2 == threshold - 1 {
            n
        } else {
            bucket_bound(i + 2, bucket_size, n)
        };

        let (avg_x, avg_y) = bucket_average(&points[next_start..next_end]);
        let anchor = points[prev_selected];

        let mut best_idx = cur_start;
        let mut best_area = -1.0_f64;

        for (offset, p) in points[cur_start..cur_end].iter().enumerate() {
            let area = ((anchor.x - avg_x) * (p.y - anchor.y)
                - (anchor.x - p.x) * (avg_y - anchor.y))
                .abs();
            if area > best_area {
                best_area = area;
                best_idx = cur_start + offset;
            }
        }

        sampled.push(points[best_idx]);
        prev_selected = best_idx;
    }

    sampled.push(points[n - 1]);
    sampled
}

#[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
fn bucket_bound(bucket_idx: usize, bucket_size: f64, upper: usize) -> usize {
    let floored = ((bucket_idx as f64) * bucket_size).floor().max(0.0) as usize;
    floored.saturating_add(1).min(upper)
}

fn bucket_average(slice: &[SamplePoint]) -> (f64, f64) {
    if slice.is_empty() {
        return (0.0, 0.0);
    }
    let (sum_x, sum_y) = slice
        .iter()
        .fold((0.0_f64, 0.0_f64), |(sx, sy), p| (sx + p.x, sy + p.y));
    let count = slice.len() as f64;
    (sum_x / count, sum_y / count)
}
