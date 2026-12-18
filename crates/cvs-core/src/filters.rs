//! lib/filters/index.mjs — normalisation, validation and stack identity.

use crate::jsval::{cmp_js_strings, js_num, js_string, num_value, obj, str_value, trim_js, truthy};
use serde_json::Value;

pub const FILTER_TYPES: &[&str] = &[
    "exposure", "contrast", "saturation", "temperature", "tint", "vignette", "grain", "halation",
    "chromatic", "sharpen", "fade", "lut",
];

fn range_of(t: &str) -> Option<(f64, f64)> {
    Some(match t {
        "exposure" => (-2.0, 2.0),
        "contrast" => (-1.0, 1.0),
        "saturation" => (-1.0, 2.0),
        "temperature" => (-1.0, 1.0),
        "tint" => (-1.0, 1.0),
        "vignette" => (0.0, 1.0),
        "grain" => (0.0, 1.0),
        "halation" => (0.0, 1.0),
        "chromatic" => (0.0, 1.0),
        "sharpen" => (0.0, 1.0),
        "fade" => (0.0, 1.0),
        "lut" => (0.0, 1.0),
        _ => return None,
    })
}

fn preset_stack(id: &str) -> Option<Vec<(&'static str, f64, Option<i64>)>> {
    Some(match id {
        "teal-orange" => vec![("contrast", 0.16, None), ("saturation", 0.12, None), ("temperature", 0.16, None), ("vignette", 0.24, None), ("sharpen", 0.18, None)],
        "noir" => vec![("saturation", -1.0, None), ("contrast", 0.42, None), ("exposure", -0.08, None), ("vignette", 0.38, None), ("grain", 0.16, Some(7))],
        "warm-film" => vec![("temperature", 0.34, None), ("contrast", -0.08, None), ("saturation", -0.08, None), ("grain", 0.2, Some(11)), ("vignette", 0.18, None), ("fade", 0.08, None)],
        "cool-cinematic" => vec![("temperature", -0.28, None), ("contrast", 0.12, None), ("saturation", 0.04, None), ("sharpen", 0.12, None), ("vignette", 0.2, None)],
        "vintage" => vec![("temperature", 0.22, None), ("saturation", -0.24, None), ("contrast", -0.18, None), ("fade", 0.2, None), ("grain", 0.32, Some(19)), ("vignette", 0.3, None)],
        "cyberpunk" => vec![("contrast", 0.24, None), ("saturation", 0.38, None), ("temperature", -0.18, None), ("tint", 0.24, None), ("chromatic", 0.28, None), ("halation", 0.22, None)],
        "dreamy" => vec![("contrast", -0.2, None), ("saturation", 0.08, None), ("temperature", 0.12, None), ("halation", 0.34, None), ("fade", 0.1, None)],
        "documentary" => vec![("contrast", 0.08, None), ("saturation", -0.04, None), ("sharpen", 0.24, None), ("vignette", 0.08, None)],
        "vibrant" => vec![("saturation", 0.42, None), ("contrast", 0.14, None), ("exposure", 0.08, None), ("sharpen", 0.22, None)],
        "monochrome" => vec![("saturation", -1.0, None), ("contrast", 0.12, None), ("sharpen", 0.1, None)],
        "sepia" => vec![("temperature", 0.48, None), ("saturation", -0.52, None), ("contrast", -0.04, None), ("fade", 0.12, None), ("vignette", 0.2, None)],
        "matrix" => vec![("saturation", -0.86, None), ("temperature", -0.36, None), ("tint", 0.52, None), ("contrast", 0.28, None), ("grain", 0.12, Some(23))],
        _ => return None,
    })
}

fn has_preset(id: &str) -> bool {
    preset_stack(id).is_some()
}

fn clamp(v: f64, a: f64, b: f64) -> f64 {
    v.min(b).max(a)
}

fn round_n(v: f64, n: usize) -> f64 {
    let s = format!("{:.*}", n, v);
    s.parse::<f64>().unwrap_or(v)
}

fn normalize_obj(raw: &Value) -> Option<Value> {
    let m = raw.as_object()?;
    let type_v = match m.get("type") {
        Some(v) if truthy(v) => js_string(Some(v)),
        _ => String::new(),
    };
    if !FILTER_TYPES.contains(&type_v.as_str()) {
        return None;
    }
    let (min, max) = range_of(&type_v).unwrap();
    let default_amount = if type_v == "saturation" { 0.0 } else { 0.5 };
    let amt_in = match m.get("amount") {
        Some(v) => {
            let n = js_num(Some(v));
            if n.is_finite() {
                n
            } else {
                default_amount
            }
        }
        None => default_amount,
    };
    let amount = round_n(clamp(amt_in, min, max), 4);
    let mut item = obj(vec![("type", str_value(type_v)), ("amount", num_value(amount))]);
    if let Some(seed_v) = m.get("seed") {
        if !seed_v.is_null() {
            let n = js_num(Some(seed_v));
            let n = if n.is_finite() { n } else { 1.0 };
            item.as_object_mut().unwrap().insert("seed".to_string(), num_value(n.trunc()));
        }
    }
    if let Some(path_v) = m.get("path") {
        if !path_v.is_null() {
            item.as_object_mut().unwrap().insert("path".to_string(), str_value(js_string(Some(path_v))));
        }
    }
    for key in ["name", "author", "sourceUrl", "license", "licenseUrl", "sha256"] {
        if let Some(v) = m.get(key) {
            if !v.is_null() {
                let s = js_string(Some(v));
                let t = trim_js(&s);
                if !t.is_empty() {
                    item.as_object_mut().unwrap().insert(key.to_string(), str_value(t));
                }
            }
        }
    }
    if let Some(v) = m.get("allowRedistribution") {
        if !v.is_null() {
            item.as_object_mut().unwrap().insert("allowRedistribution".to_string(), Value::Bool(matches!(v, Value::Bool(true))));
        }
    }
    Some(item)
}

/// normalizeFilterStack(input) → ordered array Value.
pub fn normalize_filter_stack(input: Option<&Value>) -> Vec<Value> {
    let input = match input {
        None | Some(Value::Null) => return Vec::new(),
        Some(v) => v,
    };
    if let Value::String(s) = input {
        if s.is_empty() {
            return Vec::new();
        }
        let stack = match preset_stack(s) { Some(st) => st, None => Vec::new() };
        return stack
            .into_iter()
            .map(|(t, amt, seed)| {
                let mut item = obj(vec![("type", str_value(t)), ("amount", num_value(amt))]);
                if let Some(sd) = seed {
                    item.as_object_mut().unwrap().insert("seed".to_string(), num_value(sd as f64));
                }
                item
            })
            .collect();
    }
    let arr = match input.as_array() {
        Some(a) => a,
        None => return Vec::new(),
    };
    let mut out = Vec::new();
    for raw in arr {
        if let Some(item) = normalize_obj(raw) {
            out.push(item);
        }
    }
    out
}

#[derive(Debug, Clone)]
pub struct FilterIssue {
    pub code: String,
    pub path: Option<String>,
    pub message: String,
}

pub fn validate_filter_stack(input: Option<&Value>) -> Vec<FilterIssue> {
    let mut issues = Vec::new();
    let input = match input {
        None | Some(Value::Null) => return issues,
        Some(v) => v,
    };
    if let Some(s) = input.as_str() {
        if s.is_empty() {
            return issues;
        }
        if !has_preset(s) {
            issues.push(FilterIssue { code: "E_FILTER_PRESET".into(), path: None, message: format!("unknown filter preset: {}", s) });
        }
        return issues;
    }
    let arr = match input.as_array() {
        Some(a) => a,
        None => {
            issues.push(FilterIssue { code: "E_FILTER_STACK".into(), path: None, message: "look.filters must be an array or preset id".into() });
            return issues;
        }
    };
    for (i, raw) in arr.iter().enumerate() {
        let m = match raw.as_object() {
            Some(m) => m,
            None => {
                issues.push(FilterIssue { code: "E_FILTER_ENTRY".into(), path: Some(format!("look.filters[{}]", i)), message: "entry must be an object".into() });
                continue;
            }
        };
        let t = match m.get("type").and_then(|v| v.as_str()) {
            Some(s) => s,
            None => {
                issues.push(FilterIssue { code: "E_FILTER_TYPE".into(), path: Some(format!("look.filters[{}].type", i)), message: format!("unknown filter type: {}", js_string(m.get("type"))) });
                continue;
            }
        };
        let (min, max) = match range_of(t) {
            Some(r) => r,
            None => {
                issues.push(FilterIssue { code: "E_FILTER_TYPE".into(), path: Some(format!("look.filters[{}].type", i)), message: format!("unknown filter type: {}", t) });
                continue;
            }
        };
        let amount = js_num(m.get("amount"));
        if !amount.is_finite() || amount < min || amount > max {
            issues.push(FilterIssue { code: "E_FILTER_RANGE".into(), path: Some(format!("look.filters[{}].amount", i)), message: format!("{}.amount must be in [{}, {}]", t, js_number_str(min), js_number_str(max)) });
        }
        if t == "lut" {
            let path_ok = m.get("path").and_then(|v| v.as_str()).map(|s| !trim_js(s).is_empty()).unwrap_or(false);
            if !path_ok {
                issues.push(FilterIssue { code: "E_FILTER_LUT".into(), path: Some(format!("look.filters[{}].path", i)), message: "lut filter requires a .cube path".into() });
            } else {
                let p = js_string(m.get("path"));
                let bare = p.split('?').next().unwrap_or("").split('#').next().unwrap_or("");
                if !bare.to_lowercase().ends_with(".cube") {
                    issues.push(FilterIssue { code: "E_FILTER_LUT".into(), path: Some(format!("look.filters[{}].path", i)), message: "lut filter path must end in .cube".into() });
                }
            }
        }
    }
    issues
}

fn js_number_str(x: f64) -> String {
    crate::jsjson::format_f64(x)
}

/// filterStackIdentity(input): JSON.stringify of [{type, amount, [seed], [path]}].
pub fn filter_stack_identity(input: Option<&Value>) -> String {
    let stack = normalize_filter_stack(input);
    let mapped: Vec<Value> = stack
        .iter()
        .map(|f| {
            let mut m = serde_json::Map::new();
            m.insert("type".to_string(), f.get("type").cloned().unwrap_or(Value::Null));
            m.insert("amount".to_string(), f.get("amount").cloned().unwrap_or(Value::Null));
            if let Some(seed) = f.get("seed") {
                if !seed.is_null() {
                    m.insert("seed".to_string(), seed.clone());
                }
            }
            if let Some(path) = f.get("path") {
                if !path.is_null() {
                    m.insert("path".to_string(), path.clone());
                }
            }
            Value::Object(m)
        })
        .collect();
    crate::jsjson::stringify(&Value::Array(mapped))
}

pub fn _cmp(a: &str, b: &str) -> std::cmp::Ordering {
    cmp_js_strings(a, b)
}
