//! JS 兼容的 JSON 序列化（JSON.stringify(v) / JSON.stringify(v, null, 2)）。
//!
//! Node 真值写 plan.json 用 `JSON.stringify(plan, null, 2)`（无尾换行、保持插入序、
//! 浮点按 JS Number.toString 规则）。serde_json 默认输出与 JS 有几处差异：
//!   - f64 整值会输出 `8.0`（JS 输出 `8`）；
//!   - 指数阈值/正号不同（JS: abs<1e-6 或 >=1e21 用 `1e-7` / `1e+21`）；
//!   - NaN/Infinity 在 JS JSON 里是 `null`。
//! 这里按 JS 规则逐字节复刻，供 plan 输出与差分台比对。

use serde_json::{Number, Value};

pub fn stringify(value: &Value) -> String {
    let mut out = String::new();
    write_compact(value, &mut out);
    out
}

pub fn stringify_pretty(value: &Value) -> String {
    let mut out = String::new();
    write_pretty(value, 0, &mut out);
    out
}

pub fn number_to_js(number: &Number) -> String {
    if let Some(i) = number.as_i64() {
        return i.to_string();
    }
    if let Some(u) = number.as_u64() {
        return u.to_string();
    }
    let x = number.as_f64().unwrap_or(0.0);
    format_f64(x)
}

pub fn format_f64(x: f64) -> String {
    if !x.is_finite() {
        // JSON.stringify(NaN|Infinity|-Infinity) === "null"
        return "null".to_string();
    }
    if x == 0.0 {
        return "0".to_string();
    }
    let abs = x.abs();
    if abs < 1e-6 || abs >= 1e21 {
        // Rust `{:e}` gives shortest mantissa with `e` exponent, e.g. "1e-7", "1.25e21".
        let raw = format!("{:e}", x);
        if let Some(pos) = raw.find('e') {
            let (mant, exp) = raw.split_at(pos);
            let exp_num: i32 = exp[1..].parse().unwrap_or(0);
            let sign = if exp_num >= 0 { "+" } else { "" };
            return format!("{mant}e{sign}{exp_num}");
        }
        return raw;
    }
    // Rust Display for f64 yields the shortest decimal round-trip, no trailing ".0".
    let s = format!("{}", x);
    if let Some(stripped) = s.strip_suffix(".0") {
        return stripped.to_string();
    }
    s
}

fn escape_string(s: &str, out: &mut String) {
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{08}' => out.push_str("\\b"),
            '\u{0c}' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                out.push_str(&format!("\\u{:04x}", c as u32));
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

fn write_compact(value: &Value, out: &mut String) {
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(true) => out.push_str("true"),
        Value::Bool(false) => out.push_str("false"),
        Value::Number(n) => out.push_str(&number_to_js(n)),
        Value::String(s) => escape_string(s, out),
        Value::Array(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_compact(item, out);
            }
            out.push(']');
        }
        Value::Object(map) => {
            out.push('{');
            for (i, (k, v)) in map.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                escape_string(k, out);
                out.push(':');
                write_compact(v, out);
            }
            out.push('}');
        }
    }
}

fn indent(level: usize, out: &mut String) {
    for _ in 0..level {
        out.push_str("  ");
    }
}

fn write_pretty(value: &Value, level: usize, out: &mut String) {
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(true) => out.push_str("true"),
        Value::Bool(false) => out.push_str("false"),
        Value::Number(n) => out.push_str(&number_to_js(n)),
        Value::String(s) => escape_string(s, out),
        Value::Array(items) => {
            if items.is_empty() {
                out.push_str("[]");
                return;
            }
            out.push_str("[\n");
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push_str(",\n");
                }
                indent(level + 1, out);
                write_pretty(item, level + 1, out);
            }
            out.push('\n');
            indent(level, out);
            out.push(']');
        }
        Value::Object(map) => {
            if map.is_empty() {
                out.push_str("{}");
                return;
            }
            out.push_str("{\n");
            for (i, (k, v)) in map.iter().enumerate() {
                if i > 0 {
                    out.push_str(",\n");
                }
                indent(level + 1, out);
                escape_string(k, out);
                out.push_str(": ");
                write_pretty(v, level + 1, out);
            }
            out.push('\n');
            indent(level, out);
            out.push('}');
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn numbers_match_js() {
        assert_eq!(format_f64(8.0), "8");
        assert_eq!(format_f64(-0.0), "0");
        assert_eq!(format_f64(0.3), "0.3");
        assert_eq!(format_f64(1.0424847479423869), "1.0424847479423869");
        assert_eq!(format_f64(1e-7), "1e-7");
        assert_eq!(format_f64(1.5e-7), "1.5e-7");
        assert_eq!(format_f64(1e21), "1e+21");
        assert_eq!(format_f64(f64::NAN), "null");
        assert_eq!(format_f64(f64::INFINITY), "null");
    }

    #[test]
    fn pretty_matches_js_shape() {
        let v = json!({"a": 1, "b": [true, null, "x\n\"y\""], "c": {}, "d": []});
        // preserve_order 下 serde_json::json! 的顺序仍按字面量插入（由宏构造 Map）
        let out = stringify_pretty(&v);
        assert_eq!(out, "{\n  \"a\": 1,\n  \"b\": [\n    true,\n    null,\n    \"x\\n\\\"y\\\"\"\n  ],\n  \"c\": {},\n  \"d\": []\n}");
        assert_eq!(stringify(&json!({"k": -0.0})), "{\"k\":0}");
        let _ = Number::from(1);
    }
}
