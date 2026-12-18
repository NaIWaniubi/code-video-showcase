//! JS value semantics helpers (S1b): ToNumber / ToString / ToBoolean / spread order.
//! Everything operates on serde_json::Value with `preserve_order` enabled so
//! object key insertion order matches JS object literal order.

use serde_json::{Map, Number, Value};

pub fn map() -> Map<String, Value> {
    Map::new()
}

pub fn obj(pairs: Vec<(&str, Value)>) -> Value {
    let mut m = Map::new();
    for (k, v) in pairs {
        m.insert(k.to_string(), v);
    }
    Value::Object(m)
}

pub fn get<'a>(v: &'a Value, key: &str) -> Option<&'a Value> {
    v.as_object().and_then(|m| m.get(key))
}

pub fn get_opt<'a>(v: Option<&'a Value>, key: &str) -> Option<&'a Value> {
    v.and_then(|x| get(x, key))
}

pub fn get_path<'a>(v: &'a Value, path: &[&str]) -> Option<&'a Value> {
    let mut cur = v;
    for k in path {
        cur = get(cur, k)?;
    }
    Some(cur)
}

pub fn is_nullish(v: Option<&Value>) -> bool {
    matches!(v, None | Some(Value::Null))
}

/// JS truthiness (`ToBoolean`). Empty arrays/objects are truthy in JS.
pub fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().map(|x| x != 0.0 && !x.is_nan()).unwrap_or(false),
        Value::String(s) => !s.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

pub fn truthy_opt(v: Option<&Value>) -> bool {
    v.map(truthy).unwrap_or(false)
}

/// JS `String.prototype.trim` (also strips BOM U+FEFF).
pub fn trim_js(s: &str) -> &str {
    s.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
}

pub fn trim_js_string(s: &str) -> String {
    trim_js(s).to_string()
}

fn parse_js_number(s: &str) -> f64 {
    let t = trim_js(s);
    if t.is_empty() {
        return 0.0;
    }
    match t {
        "Infinity" | "+Infinity" => return f64::INFINITY,
        "-Infinity" => return f64::NEG_INFINITY,
        _ => {}
    }
    let (neg, body) = if let Some(r) = t.strip_prefix('-') {
        (true, r)
    } else if let Some(r) = t.strip_prefix('+') {
        (false, r)
    } else {
        (false, t)
    };
    if let Some(hex) = body.strip_prefix("0x").or_else(|| body.strip_prefix("0X")) {
        if !neg && !hex.is_empty() && hex.chars().all(|c| c.is_ascii_hexdigit()) {
            return u128::from_str_radix(hex, 16).map(|v| v as f64).unwrap_or(f64::NAN);
        }
        return f64::NAN;
    }
    if let Some(bin) = body.strip_prefix("0b").or_else(|| body.strip_prefix("0B")) {
        if !neg && !bin.is_empty() && bin.chars().all(|c| c == '0' || c == '1') {
            return u128::from_str_radix(bin, 2).map(|v| v as f64).unwrap_or(f64::NAN);
        }
        return f64::NAN;
    }
    if let Some(oct) = body.strip_prefix("0o").or_else(|| body.strip_prefix("0O")) {
        if !neg && !oct.is_empty() && oct.chars().all(|c| ('0'..='7').contains(&c)) {
            return u128::from_str_radix(oct, 8).map(|v| v as f64).unwrap_or(f64::NAN);
        }
        return f64::NAN;
    }
    if neg && (body.starts_with("0x") || body.starts_with("0X")) {
        return f64::NAN;
    }
    // Decimal grammar check (Rust's parse accepts "inf"/"nan"/"infinity").
    let bytes = body.as_bytes();
    let mut i = 0usize;
    let mut digits_before = 0usize;
    while i < bytes.len() && bytes[i].is_ascii_digit() {
        i += 1;
        digits_before += 1;
    }
    let mut digits_after = 0usize;
    if i < bytes.len() && bytes[i] == b'.' {
        i += 1;
        while i < bytes.len() && bytes[i].is_ascii_digit() {
            i += 1;
            digits_after += 1;
        }
    }
    if digits_before + digits_after == 0 {
        return f64::NAN;
    }
    if i < bytes.len() && (bytes[i] == b'e' || bytes[i] == b'E') {
        i += 1;
        if i < bytes.len() && (bytes[i] == b'+' || bytes[i] == b'-') {
            i += 1;
        }
        let mut exp_digits = 0usize;
        while i < bytes.len() && bytes[i].is_ascii_digit() {
            i += 1;
            exp_digits += 1;
        }
        if exp_digits == 0 {
            return f64::NAN;
        }
    }
    if i != bytes.len() {
        return f64::NAN;
    }
    let candidate = if neg { format!("-{body}") } else { body.to_string() };
    candidate.parse::<f64>().unwrap_or(f64::NAN)
}

fn array_to_js_string(items: &[Value]) -> String {
    let mut parts = Vec::with_capacity(items.len());
    for item in items {
        match item {
            Value::Null => parts.push(String::new()),
            other => parts.push(js_string(Some(other))),
        }
    }
    parts.join(",")
}

/// JS `Number(v)` conversion.
pub fn js_num(v: Option<&Value>) -> f64 {
    match v {
        None | Some(Value::Null) => {
            if v.is_none() {
                f64::NAN
            } else {
                0.0
            }
        }
        Some(Value::Bool(b)) => {
            if *b {
                1.0
            } else {
                0.0
            }
        }
        Some(Value::Number(n)) => n.as_f64().unwrap_or(f64::NAN),
        Some(Value::String(s)) => parse_js_number(s),
        Some(Value::Array(items)) => parse_js_number(&array_to_js_string(items)),
        Some(Value::Object(_)) => f64::NAN,
    }
}

pub fn js_num_ref(v: &Value) -> f64 {
    js_num(Some(v))
}

/// JS `String(v)` conversion.
pub fn js_string(v: Option<&Value>) -> String {
    match v {
        None => "undefined".to_string(),
        Some(Value::Null) => "null".to_string(),
        Some(Value::Bool(b)) => b.to_string(),
        Some(Value::Number(n)) => crate::jsjson::number_to_js(n),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(items)) => array_to_js_string(items),
        Some(Value::Object(_)) => "[object Object]".to_string(),
    }
}

pub fn num_value(x: f64) -> Value {
    if !x.is_finite() {
        return Value::Null;
    }
    Number::from_f64(x).map(Value::Number).unwrap_or(Value::Null)
}

pub fn int_value(x: i64) -> Value {
    Value::Number(Number::from(x))
}

pub fn str_value(s: impl Into<String>) -> Value {
    Value::String(s.into())
}

pub fn abs_f64(x: f64) -> f64 {
    x.abs()
}

/// JS `Math.round` result as i64 (for frame indices).
pub fn round_i64(x: f64) -> i64 {
    let r = crate::numfmt::js_round(x);
    if r >= i64::MAX as f64 {
        i64::MAX
    } else if r <= i64::MIN as f64 {
        i64::MIN
    } else {
        r as i64
    }
}

pub fn number_value_from(v: &Value) -> Value {
    num_value(js_num(Some(v)))
}

/// JS strict equality for two values (only used on numbers / strings / bools / null).
pub fn strict_eq(a: Option<&Value>, b: Option<&Value>) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(Value::Null), Some(Value::Null)) => true,
        (Some(Value::Bool(x)), Some(Value::Bool(y))) => x == y,
        (Some(Value::String(x)), Some(Value::String(y))) => x == y,
        (Some(Value::Number(x)), Some(Value::Number(y))) => {
            // serde_json numbers: compare numeric value; 1 and 1.0 are equal in JS.
            if let (Some(xi), Some(yi)) = (x.as_i64(), y.as_i64()) {
                xi == yi
            } else if let (Some(xu), Some(yu)) = (x.as_u64(), y.as_u64()) {
                xu == yu
            } else {
                x.as_f64() == y.as_f64()
            }
        }
        _ => false,
    }
}

/// JS `x !== undefined && x !== y` style helper for Value keys.
pub fn key_neq(a: Option<&Value>, b: Option<&Value>) -> bool {
    match (a, b) {
        (None, _) => false, // undefined !== value is true in JS, but callers guard undefined first
        (Some(_), _) => !strict_eq(a, b),
    }
}

/// Copy JS object spread: existing keys keep position, new keys append.
pub fn spread_into(dst: &mut Map<String, Value>, src: &Map<String, Value>) {
    for (k, v) in src {
        dst.insert(k.clone(), v.clone());
    }
}

/// Compare strings by UTF-16 code units (JS Array.prototype.sort default).
pub fn cmp_js_strings(a: &str, b: &str) -> std::cmp::Ordering {
    let mut ai = a.encode_utf16();
    let mut bi = b.encode_utf16();
    loop {
        match (ai.next(), bi.next()) {
            (None, None) => return std::cmp::Ordering::Equal,
            (None, Some(_)) => return std::cmp::Ordering::Less,
            (Some(_), None) => return std::cmp::Ordering::Greater,
            (Some(x), Some(y)) => {
                if x != y {
                    return x.cmp(&y);
                }
            }
        }
    }
}

/// JS `Number.prototype.toFixed(digits)` approximation sufficient for diagnostics.
pub fn to_fixed(x: f64, digits: usize) -> String {
    if !x.is_finite() {
        return if x.is_nan() {
            "NaN".to_string()
        } else if x > 0.0 {
            "Infinity".to_string()
        } else {
            "-Infinity".to_string()
        };
    }
    let s = format!("{:.*}", digits, x);
    if s.starts_with("-0.") && s[3..].chars().all(|c| c == '0') {
        s[1..].to_string()
    } else {
        s
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn js_number_coercion_matches_node() {
        assert_eq!(js_num(Some(&json!(null))), 0.0);
        assert!(js_num(None).is_nan());
        assert_eq!(js_num(Some(&json!(true))), 1.0);
        assert_eq!(js_num(Some(&json!("  12.5 "))), 12.5);
        assert_eq!(js_num(Some(&json!(""))), 0.0);
        assert!(js_num(Some(&json!("abc"))).is_nan());
        assert_eq!(js_num(Some(&json!("Infinity"))), f64::INFINITY);
        assert_eq!(js_num(Some(&json!([5]))), 5.0);
        assert_eq!(js_num(Some(&json!([]))), 0.0);
    }

    #[test]
    fn js_string_coercion_matches_node() {
        assert_eq!(js_string(Some(&json!(null))), "null");
        assert_eq!(js_string(None), "undefined");
        assert_eq!(js_string(Some(&json!(30))), "30");
        assert_eq!(js_string(Some(&json!(1.5))), "1.5");
        assert_eq!(js_string(Some(&json!([1, null, "x"]))), "1,,x");
    }

    #[test]
    fn truthiness_matches_node() {
        assert!(!truthy(&json!(null)));
        assert!(!truthy(&json!(0)));
        assert!(!truthy(&json!("")));
        assert!(truthy(&json!([])));
        assert!(truthy(&json!({})));
        assert!(truthy(&json!("0")));
    }

    #[test]
    fn spread_preserves_existing_key_position() {
        let mut m = serde_json::Map::new();
        m.insert("a".into(), json!(1));
        m.insert("b".into(), json!(2));
        let src = json!({"a": 9, "c": 3});
        spread_into(&mut m, src.as_object().unwrap());
        let keys: Vec<&String> = m.keys().collect();
        assert_eq!(keys, vec!["a", "b", "c"]);
        assert_eq!(m["a"], json!(9));
    }
}
