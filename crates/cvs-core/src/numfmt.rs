//! 数值格式等价基准（RUST-REWRITE §1 C2 / §4 第一裁决点）。
//!
//! JS 真值：`round3(n) = Math.round(Number(n) * 1000) / 1000`，再用
//! `Number.prototype.toFixed(3)` 输出字符串。Rust 侧必须产出完全相同的字符串，
//! 否则 plan.json 逐字节断言必红。本模块实现 `round3` + `fixed3` 并锁定语义：
//!   - Math.round 语义：.5 向 +∞ 取整（Rust `f64::round` 是「远离零」，不同！）
//!   - toFixed(3)：先 round3 再定点三分位（JS 的 toFixed 对已三分位的值是精确的）
//!   - -0 输出 "-0.000" 还是 "0.000"：JS (-0).toFixed(3) === "0.000"，照此实现

/// Math.round 的等价实现（半值向 +∞；Rust 的 `round()` 是远离零取整，不能用）。
pub fn js_round(x: f64) -> f64 {
    if !x.is_finite() {
        return x;
    }
    let floor = x.floor();
    let diff = x - floor;
    if diff >= 0.5 {
        floor + 1.0
    } else {
        floor
    }
}

/// `round3`：Math.round(n * 1000) / 1000。
pub fn round3(n: f64) -> f64 {
    if !n.is_finite() {
        return n;
    }
    js_round(n * 1000.0) / 1000.0
}

/// `fixed3`：round3 后输出三位小数（JS toFixed(3) 等价）。
/// JS: (-0).toFixed(3) === "0.000"；这里把 -0.0 归零后再格式化。
pub fn fixed3(n: f64) -> String {
    let r = round3(n);
    if !r.is_finite() {
        return if r.is_nan() { "NaN".to_string() } else if r > 0.0 { "Infinity".to_string() } else { "-Infinity".to_string() };
    }
    let v = if r == 0.0 { 0.0 } else { r };
    // 已三分位的值乘以 1000 再取整，避免二进制浮点尾差落成 xxx.999999
    let scaled = js_round(v * 1000.0) as i64;
    let neg = scaled < 0;
    let abs = scaled.unsigned_abs();
    let whole = abs / 1000;
    let frac = abs % 1000;
    if neg && whole == 0 && frac == 0 {
        // -0.000 在 JS 里不会出现（(-0).toFixed(3) === "0.000"）
        return "0.000".to_string();
    }
    let sign = if neg { "-" } else { "" };
    format!("{sign}{whole}.{frac:03}")
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 真值来自 Node 实测：`fixed3 = round3(n).toFixed(3)`，`round3 = Math.round(n*1000)/1000`
    /// （2026-12-15 实测；注意 production 是**先 round3 再 toFixed**，
    /// 不是裸 `n.toFixed(3)`——两者在 1.0005 这类二进制半值上不同：1.001 vs 1.000）。
    #[test]
    fn matches_js_fixed3_samples() {
        let cases: &[(f64, &str)] = &[
            (0.15, "0.150"),
            (1.0005, "1.001"),   // round3(1.0005)=1.001，再 toFixed → "1.001"
            (2.0005, "2.001"),
            (1.2345, "1.235"),
            (0.0505, "0.051"),
            (0.4995, "0.500"),
            (1.9995, "2.000"),
            (2.5, "2.500"),
            (0.1 + 0.2, "0.300"),
            (1e-7, "0.000"),
            (-0.0, "0.000"),
            (0.0, "0.000"),
            (1.9999, "2.000"),
            (-1.2346, "-1.235"),
            (1234.5675, "1234.568"),
        ];
        for (input, want) in cases {
            assert_eq!(fixed3(*input), *want, "fixed3({input})");
        }
    }

    #[test]
    fn js_round_is_half_up_not_away_from_zero() {
        assert_eq!(js_round(2.5), 3.0);
        assert_eq!(js_round(-2.5), -2.0); // Rust f64::round(-2.5) == -3.0（不同）
        assert_eq!(js_round(-0.5), 0.0);
        assert_eq!(js_round(0.49999999999999994), 0.0);
    }
}
