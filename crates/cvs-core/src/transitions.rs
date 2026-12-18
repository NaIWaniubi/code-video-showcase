//! transitions.mjs + motion-profile.mjs + motion.js (transitionParams at t=0)
//! equivalents needed by plan compilation.

use crate::jsval::{cmp_js_strings, js_num, js_string, num_value, obj, str_value, trim_js, truthy};
use serde_json::Value;

pub const TRANSITION_NAMES: &[&str] = &[
    "fade", "dissolve", "fadeblack", "fadewhite", "fadegrays", "wipeleft", "wiperight", "wipeup",
    "wipedown", "slideleft", "slideright", "slideup", "slidedown", "coverleft", "coverright",
    "revealleft", "revealright", "circleopen", "circleclose", "circlecrop", "rectcrop", "radial",
    "smoothleft", "smoothright", "zoomin", "pixelize", "hblur", "squeezeh", "squeezev", "diagtl",
    "diagbr", "hlslice", "hrslice", "vuslice", "vdslice",
];

fn transition_dark(name: &str) -> bool {
    matches!(name, "fadeblack" | "fadewhite" | "circlecrop" | "rectcrop")
}

pub fn is_transition(v: Option<&Value>) -> bool {
    match v {
        Some(Value::String(s)) => TRANSITION_NAMES.contains(&s.as_str()),
        _ => false,
    }
}

pub fn is_transition_off(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) => true,
        Some(Value::Bool(false)) => true,
        Some(Value::String(s)) => s.is_empty() || s == "none" || s == "cut",
        _ => false,
    }
}

pub fn is_motion_blur_off(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) => true,
        Some(Value::Bool(false)) => true,
        Some(Value::String(s)) => {
            if s.is_empty() {
                return true;
            }
            let t = trim_js(s).to_lowercase();
            matches!(t.as_str(), "off" | "none" | "false" | "0")
        }
        _ => false,
    }
}

#[derive(Debug, Clone)]
pub struct TransitionError {
    pub code: &'static str,
    pub message: String,
}

/// normalizeTransition(raw, dur) → None for off, Some(object) otherwise.
pub fn normalize_transition(raw: Option<&Value>, dur: Option<&Value>) -> Result<Option<Value>, TransitionError> {
    if is_transition_off(raw) {
        return Ok(None);
    }
    let name = js_string(raw);
    if !TRANSITION_NAMES.contains(&name.as_str()) {
        return Err(TransitionError {
            code: "E_TRANSITION",
            message: format!("unknown transition \"{}\"; valid: {}", name, TRANSITION_NAMES.join(", ")),
        });
    }
    let dur_missing = matches!(dur, None | Some(Value::Null)) || matches!(dur, Some(Value::String(s)) if s.is_empty());
    let t = if dur_missing { 0.4 } else { js_num(dur) };
    if !t.is_finite() || t <= 0.0 {
        return Err(TransitionError {
            code: "E_TRANSITION_DURATION",
            message: format!("transition duration must be > 0, got {}", js_string(dur)),
        });
    }
    let t = t.min(2.0);
    Ok(Some(obj(vec![
        ("name", str_value(name.clone())),
        ("token", str_value(name.clone())),
        ("duration", num_value(t)),
        ("dark", Value::Bool(transition_dark(&name))),
    ])))
}

/// normalizeTransitionOut(raw, fallback): undefined inherits fallback.
pub fn normalize_transition_out(raw: Option<&Value>, fallback: Option<Value>) -> Result<Option<Value>, TransitionError> {
    let raw = match raw {
        None => return Ok(fallback),
        Some(v) => v,
    };
    if !raw.is_object() {
        return Err(TransitionError {
            code: "E_TRANSITION_OUT",
            message: "transitionOut must be an object {name,duration}".to_string(),
        });
    }
    let m = raw.as_object().unwrap();
    for key in m.keys() {
        if key != "name" && key != "duration" {
            return Err(TransitionError {
                code: "E_TRANSITION_OUT",
                message: format!("unknown transitionOut field \"{}\"; allowed: name, duration", key),
            });
        }
    }
    if !is_transition(m.get("name")) {
        return Err(TransitionError {
            code: "E_TRANSITION",
            message: format!(
                "unknown transition \"{}\"; valid: {}",
                js_string(m.get("name")),
                TRANSITION_NAMES.join(", ")
            ),
        });
    }
    let duration = js_num(m.get("duration"));
    if !duration.is_finite() || duration <= 0.0 || duration > 2.0 {
        return Err(TransitionError {
            code: "E_TRANSITION_DURATION",
            message: format!("transitionOut.duration must be in (0, 2] seconds, got {}", js_string(m.get("duration"))),
        });
    }
    normalize_transition(m.get("name"), Some(&num_value(duration)))
}

// ── motion profiles ─────────────────────────────────────────────────────────

pub const MOTION_LEVELS: &[&str] = &["calm", "standard", "dynamic", "maximal"];

pub fn is_motion_level(v: Option<&Value>) -> bool {
    match v {
        Some(Value::String(s)) => MOTION_LEVELS.contains(&s.as_str()),
        _ => false,
    }
}

pub fn is_motion_level_str(v: &str) -> bool {
    MOTION_LEVELS.contains(&v)
}

fn style_motion(style: &str) -> Option<&'static str> {
    Some(match style {
        "cyber-pixel" => "maximal",
        "cyber-glitch" => "maximal",
        "pixel-8bit" => "dynamic",
        "ink-wash" => "calm",
        "guofeng" => "calm",
        "great-wall" => "dynamic",
        "whiteboard" => "calm",
        "three-d" => "dynamic",
        "data-viz" => "standard",
        "screencast" => "standard",
        "flat" => "standard",
        "minimal" => "calm",
        "vertical" => "dynamic",
        "kinetic" => "dynamic",
        "swiss" => "calm",
        "editorial" => "calm",
        "brutalist" => "dynamic",
        "vaporwave" => "dynamic",
        "blueprint" => "standard",
        "risograph" => "calm",
        _ => return None,
    })
}

fn kind_motion(kind: &str) -> Option<&'static str> {
    Some(match kind {
        "promo" => "dynamic",
        "launch" => "calm",
        "knowledge" => "standard",
        "ecommerce" => "dynamic",
        "brand-story" => "calm",
        "data-report" => "standard",
        "recruiting" => "standard",
        "annual" => "calm",
        "tutorial" => "standard",
        "changelog" => "dynamic",
        "event" => "dynamic",
        "podcast" => "calm",
        "travel" => "calm",
        "food" => "standard",
        "fitness" => "maximal",
        "realestate" => "calm",
        "fintech" => "standard",
        "healthcare" => "calm",
        "course" => "calm",
        "gaming" => "maximal",
        "music" => "dynamic",
        "nonprofit" => "calm",
        "sports" => "maximal",
        "localbiz" => "standard",
        _ => return None,
    })
}

/// deriveMotionProfile({kind, style}) — explicit level is not passed here.
pub fn derive_motion_profile(style: Option<&Value>, kind: Option<&Value>) -> String {
    let style_s = match style {
        Some(v) if truthy(v) => Some(js_string(Some(v))),
        _ => None,
    };
    let kind_s = match kind {
        Some(v) if truthy(v) => Some(js_string(Some(v))),
        _ => None,
    };
    if let Some(s) = &style_s {
        if let Some(m) = style_motion(s) {
            return m.to_string();
        }
    }
    if let Some(k) = &kind_s {
        if let Some(m) = kind_motion(k) {
            return m.to_string();
        }
    }
    "standard".to_string()
}

pub fn motion_profile_transition(level: &str) -> &'static str {
    match level {
        "calm" => "fade",
        "standard" => "slam",
        "dynamic" => "whip",
        "maximal" => "glitch",
        _ => "slam",
    }
}

/// Initial displacement of `transitionParams(name, 0)`.
pub fn transition_initial_xy(name: &str) -> (f64, f64) {
    match name {
        "whip" => (0.18, 0.0),
        _ => (0.0, 0.0),
    }
}

// ── premium seams (transitions.mjs PREMIUM_MOTION_START) ────────────────────

pub fn seam_default(kind: &str) -> (&'static str, f64, &'static str, &'static str, f64, &'static str) {
    // (exit_dir, exit_speed, exit_carrier, entry_dir, entry_speed, entry_carrier)
    match kind {
        "opening" => ("left", 1.0, "headline", "right", 0.8, "scene"),
        "card" => ("left", 1.0, "headline", "up", 1.1, "headline"),
        "more" => ("left", 1.0, "headline", "left", 0.9, "headline"),
        "flash" => ("left", 1.1, "headline", "left", 1.1, "headline"),
        "ending" => ("left", 0.7, "scene", "left", 0.9, "headline"),
        _ => ("left", 0.9, "headline", "left", 1.0, "headline"), // style default
    }
}

pub fn seam_vector(v: Option<&Value>, fallback_dir: &str, fallback_speed: f64, fallback_carrier: &str) -> Value {
    let dir = match v.and_then(|x| x.get("direction")) {
        Some(Value::String(s)) => s.clone(),
        _ => fallback_dir.to_string(),
    };
    let speed_v = v.and_then(|x| x.get("speed")).map(|x| js_num(Some(x))).unwrap_or(f64::NAN);
    let speed = if speed_v.is_finite() && speed_v > 0.0 { speed_v } else { fallback_speed };
    let carrier = match v.and_then(|x| x.get("carrier")) {
        Some(Value::String(s)) => s.clone(),
        _ => fallback_carrier.to_string(),
    };
    obj(vec![
        ("direction", str_value(dir)),
        ("speed", num_value(speed)),
        ("carrier", str_value(carrier)),
    ])
}

pub fn segment_seam(segment: &Value) -> Value {
    let kind = segment.get("kind").and_then(|v| v.as_str()).unwrap_or("style");
    let (ed, es, ec, nd, ns, nc) = seam_default(kind);
    let seam = segment.get("seam");
    let entry = seam_vector(seam.and_then(|s| s.get("entry")), nd, ns, nc);
    let exit = seam_vector(seam.and_then(|s| s.get("exit")), ed, es, ec);
    obj(vec![("entry", entry), ("exit", exit)])
}

pub fn build_seam_ledger(segments: &[Value]) -> Vec<Value> {
    let mut rows = Vec::new();
    for i in 0..segments.len().saturating_sub(1) {
        let a = segment_seam(&segments[i]);
        let b = segment_seam(&segments[i + 1]);
        rows.push(obj(vec![
            ("index", Value::Number(serde_json::Number::from(i as i64))),
            ("from", segments[i].get("id").cloned().unwrap_or(Value::Null)),
            ("to", segments[i + 1].get("id").cloned().unwrap_or(Value::Null)),
            ("exit", a.get("exit").cloned().unwrap_or(Value::Null)),
            ("entry", b.get("entry").cloned().unwrap_or(Value::Null)),
        ]));
    }
    rows
}

#[derive(Debug, Clone)]
pub struct SeamIssue {
    pub code: &'static str,
    pub path: String,
    pub message: String,
    pub level: &'static str,
}

pub fn seam_continuity_issues(ledger: &[Value]) -> Vec<SeamIssue> {
    let mut issues = Vec::new();
    for row in ledger {
        let from = row.get("from").and_then(|v| v.as_str()).unwrap_or("");
        let to = row.get("to").and_then(|v| v.as_str()).unwrap_or("");
        let path = format!("{}→{}", from, to);
        let exit = row.get("exit").cloned().unwrap_or(Value::Null);
        let entry = row.get("entry").cloned().unwrap_or(Value::Null);
        let ex_dir = exit.get("direction").and_then(|v| v.as_str()).unwrap_or("");
        let en_dir = entry.get("direction").and_then(|v| v.as_str()).unwrap_or("");
        if ex_dir != en_dir {
            issues.push(SeamIssue {
                code: "W_SEAM_DIRECTION",
                path: path.clone(),
                message: format!("seam direction changes {}→{}; use one house current or add a visible cause", ex_dir, en_dir),
                level: "warn",
            });
        }
        let ex_speed = js_num(exit.get("speed"));
        let en_speed = js_num(entry.get("speed"));
        let ratio = ex_speed.max(en_speed) / (1e-6_f64).max(ex_speed.min(en_speed));
        if ratio > 1.5 {
            issues.push(SeamIssue {
                code: "W_SEAM_SPEED",
                path: path.clone(),
                message: format!(
                    "seam speed mismatch {}→{} (ratio {}); match exit/entry velocity",
                    js_string(exit.get("speed")),
                    js_string(entry.get("speed")),
                    crate::jsval::to_fixed(ratio, 2)
                ),
                level: "warn",
            });
        }
        let ex_carrier = exit.get("carrier").and_then(|v| v.as_str()).unwrap_or("");
        let en_carrier = entry.get("carrier").and_then(|v| v.as_str()).unwrap_or("");
        if ex_carrier != en_carrier {
            issues.push(SeamIssue {
                code: "W_SEAM_CARRIER",
                path,
                message: format!(
                    "FAIL suggestion: carrier changes {}→{}; hand off the same object or stage a motivated cut",
                    ex_carrier, en_carrier
                ),
                level: "fail",
            });
        }
    }
    issues
}

/// Used by transitions sort/compare if ever needed.
pub fn _cmp(a: &str, b: &str) -> std::cmp::Ordering {
    cmp_js_strings(a, b)
}
