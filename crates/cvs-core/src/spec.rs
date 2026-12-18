//! spec.mjs equivalent: normalizeSpec / validateSpec / specDuration /
//! specToTimeline / renderProfile / normalizeAccentOverride / migrateTimeline.

use crate::filters::{normalize_filter_stack, validate_filter_stack};
use crate::jsval::{
    get, get_opt, get_path, js_num, js_string, num_value, obj, spread_into, str_value, to_fixed,
    trim_js, truthy, truthy_opt,
};
use crate::transitions::{
    derive_motion_profile, is_motion_blur_off, is_transition, is_transition_off,
    normalize_transition, MOTION_LEVELS,
};
use crate::urlparams::UrlSearchParams;
use crate::Issue;
use serde_json::{Map, Value};

pub const SPEC_VERSION: i64 = 1;
pub const CONTRACT_VERSION: i64 = 1;
pub const ENGINE_VERSION: i64 = 7;
pub const FLASH_WORD_MAX_CODEPOINTS: usize = 8;
pub const MAX_FLASH_COUNT: i64 = 256;
pub const MAX_SEGMENT_SECONDS: f64 = 600.0;
pub const MAX_TOTAL_FRAMES: f64 = 18000.0;
pub const CARD_COPY_DEFAULT_FIRST: &str = "想做";
pub const CARD_COPY_DEFAULT_KEYWORD: &str = "视频？";
pub const DEFAULT_PAGES: &[(&str, &str)] = &[
    ("opening", "segments/00-opening.html"),
    ("card", "segments/big-card.html"),
    ("style", "segments/01.html"),
    ("more", "segments/big-card.html"),
    ("flash", "segments/flash.html"),
    ("ending", "segments/99-ending.html"),
];

pub fn default_page(key: &str) -> &'static str {
    for (k, v) in DEFAULT_PAGES {
        if *k == key {
            return v;
        }
    }
    ""
}

const THEME_IDS: &[&str] = &[
    "coral-noir", "claude-light", "aqua-morandi", "amber-noir", "blueprint-stone",
    "graphite-signal", "celadon-paper", "crimson-theater", "cyber-neon", "paper-journal",
    "dark-gold-cinema", "ice-minimal", "pop-acid", "terminal-phosphor", "solar-dusk",
    "abyss-teal", "sand-linen",
];
const PRESETS: &[&str] = &["bilibili", "douyin", "youtube", "wechat", "weixin", "xiaohongshu", "master", "square"];
const MOODS: &[&str] = &["electronic", "restrained", "epic", "upbeat", "guofeng"];
const STYLE_KEYS: &[&str] = &["page", "recipe", "t0", "speed", "motion", "video", "copy", "reflow", "name", "label", "params", "duration", "transitionOut"];
const FLASH_KEYS: &[&str] = &["page", "name", "params", "words", "layout", "first", "keyword", "color", "durations", "transitionOut"];

pub fn is_absolute_url(s: &str) -> bool {
    let lower = s.to_ascii_lowercase();
    lower.starts_with("http://") || lower.starts_with("https://")
}

pub fn is_hex_str(s: &str) -> bool {
    let b = s.as_bytes();
    if b.len() < 4 || b[0] != b'#' {
        return false;
    }
    let body = &b[1..];
    if !(body.len() == 3 || body.len() == 6) {
        return false;
    }
    body.iter().all(|c| c.is_ascii_hexdigit())
}

fn is_hex_value(v: Option<&Value>) -> bool {
    match v {
        Some(Value::String(s)) => is_hex_str(s),
        _ => false,
    }
}

fn has_own(v: Option<&Value>, key: &str) -> bool {
    match v {
        Some(Value::Object(m)) => m.contains_key(key),
        _ => false,
    }
}

pub fn clone_json(v: &Value) -> Value {
    match v {
        Value::Number(n) => {
            if let Some(x) = n.as_f64() {
                if x == 0.0 {
                    return num_value(0.0);
                }
            }
            v.clone()
        }
        Value::Array(items) => Value::Array(items.iter().map(clone_json).collect()),
        Value::Object(m) => {
            let mut out = Map::new();
            for (k, val) in m {
                out.insert(k.clone(), clone_json(val));
            }
            Value::Object(out)
        }
        other => other.clone(),
    }
}

fn is_plain_object(v: &Value) -> bool {
    matches!(v, Value::Object(_))
}

/// deepMerge(base, over) from spec.mjs (with untrusted-input prototype guard).
pub fn deep_merge(base: &Value, over: Option<&Value>) -> Value {
    let over = match over {
        None => return clone_json(base),
        Some(v) => v,
    };
    if over.is_null() || !is_plain_object(over) {
        return clone_json(over);
    }
    let mut out = match base {
        Value::Object(m) => m.clone(),
        Value::Array(items) => {
            let mut m = Map::new();
            for (i, v) in items.iter().enumerate() {
                m.insert(i.to_string(), v.clone());
            }
            m
        }
        _ => Map::new(),
    };
    let over_map = over.as_object().unwrap();
    for (k, v) in over_map {
        if k == "__proto__" || k == "constructor" || k == "prototype" {
            continue;
        }
        if is_plain_object(v) {
            let child_base = match out.get(k) {
                Some(Value::Object(_)) | Some(Value::Array(_)) => out.get(k).cloned().unwrap(),
                _ => Value::Object(Map::new()),
            };
            out.insert(k.clone(), deep_merge(&child_base, Some(v)));
        } else {
            out.insert(k.clone(), clone_json(v));
        }
    }
    Value::Object(out)
}

fn default_structure_spec() -> Value {
    obj(vec![
        ("opening", num_value(8.0)),
        ("round", num_value(4.0)),
        ("card", num_value(1.0)),
        ("ending", num_value(6.0)),
        ("moreCard", num_value(1.0)),
        ("flash", obj(vec![("count", num_value(8.0)), ("each", num_value(0.25))])),
    ])
}

/// timeline-core.mjs DEFAULT_STRUCTURE (flash count 4 / each 0.5).
pub fn timeline_default_structure() -> Value {
    obj(vec![
        ("opening", num_value(8.0)),
        ("round", num_value(4.0)),
        ("card", num_value(1.0)),
        ("ending", num_value(6.0)),
        ("moreCard", num_value(1.0)),
        ("flash", obj(vec![("count", num_value(4.0)), ("each", num_value(0.5))])),
    ])
}

fn defaults() -> Value {
    obj(vec![
        ("specVersion", num_value(1.0)),
        (
            "meta",
            obj(vec![
                ("name", str_value("untitled")),
                ("title", str_value("")),
                ("description", str_value("")),
                ("tags", Value::Array(vec![])),
                ("brand", str_value("{{BRAND}}")),
                ("cta", str_value("")),
                ("locale", str_value("zh-CN")),
            ]),
        ),
        (
            "format",
            obj(vec![
                ("width", num_value(1920.0)),
                ("height", num_value(1080.0)),
                ("fps", num_value(30.0)),
                ("aspect", str_value("16:9")),
                ("duration", Value::Null),
            ]),
        ),
        (
            "look",
            obj(vec![
                ("mode", str_value("showcase")),
                ("style", Value::Null),
                ("theme", str_value("coral-noir")),
                ("accentOverride", Value::Null),
                ("motion", Value::Null),
                ("filters", Value::Array(vec![])),
            ]),
        ),
        (
            "audio",
            obj(vec![
                ("mood", str_value("electronic")),
                ("bpm", num_value(120.0)),
                ("vo", Value::Null),
            ]),
        ),
        ("structure", default_structure_spec()),
        ("opening", obj(vec![])),
        ("rounds", Value::Array(vec![])),
        ("moreCard", obj(vec![])),
        ("flash", obj(vec![])),
        ("ending", obj(vec![])),
        ("script", Value::Null),
        ("assets", Value::Array(vec![])),
        ("patches", Value::Array(vec![])),
        (
            "render",
            obj(vec![
                ("quality", str_value("master")),
                ("preset", str_value("master")),
                ("concurrency", num_value(4.0)),
                ("outDir", str_value("out")),
                ("allowRemotePages", Value::Bool(false)),
            ]),
        ),
    ])
}

pub fn aspect_of(w: f64, h: f64) -> String {
    let ratio = w / h;
    if (ratio - 16.0 / 9.0).abs() < 0.01 {
        "16:9".to_string()
    } else if (ratio - 9.0 / 16.0).abs() < 0.01 {
        "9:16".to_string()
    } else if (ratio - 1.0).abs() < 0.01 {
        "1:1".to_string()
    } else if (ratio - 3.0 / 4.0).abs() < 0.01 {
        "3:4".to_string()
    } else if (ratio - 6.0 / 7.0).abs() < 0.01 {
        "6:7".to_string()
    } else {
        format!("{}:{}", crate::jsjson::format_f64(w), crate::jsjson::format_f64(h))
    }
}

pub fn render_profile(spec: &Value) -> &'static str {
    if let Some(Value::String(s)) = get_path(spec, &["render", "profile"]) {
        if s == "premium" {
            return "premium";
        }
    }
    "legacy"
}

pub fn normalize_accent_override(input: Option<&Value>) -> Value {
    let input = match input {
        None | Some(Value::Null) => return Value::Null,
        Some(v) => v,
    };
    if let Value::String(s) = input {
        if is_hex_str(s) {
            return obj(vec![("accent", str_value(s.clone()))]);
        }
        return Value::Null;
    }
    if !input.is_object() {
        return Value::Null;
    }
    let mut out = Map::new();
    for k in ["accent", "accentInk", "accentSoft"] {
        if let Some(v) = input.get(k) {
            if is_hex_value(Some(v)) {
                out.insert(k.to_string(), v.clone());
            }
        }
    }
    if out.is_empty() {
        Value::Null
    } else {
        Value::Object(out)
    }
}

fn migrate_timeline(raw: &Value) -> Value {
    let meta = get(raw, "meta").cloned().unwrap_or(Value::Null);
    let num_or_default = |v: Option<&Value>, d: f64| -> f64 {
        match v {
            Some(x) if !x.is_null() => js_num(Some(x)),
            _ => d,
        }
    };
    let w = num_or_default(get(&meta, "width"), 1920.0);
    let h = num_or_default(get(&meta, "height"), 1080.0);
    let pick_or = |a: Option<&Value>, b: Option<&Value>, d: &str| -> Value {
        if truthy_opt(a) {
            a.cloned().unwrap()
        } else if truthy_opt(b) {
            b.cloned().unwrap()
        } else {
            str_value(d)
        }
    };
    let name = pick_or(get(&meta, "title"), get(&meta, "name"), "untitled");
    let brand = pick_or(get(&meta, "brand"), None, "{{BRAND}}");
    let cta = pick_or(get(&meta, "cta"), None, "");
    let fps = num_or_default(get(&meta, "fps"), 30.0);
    let bpm = num_or_default(get(&meta, "bpm"), 120.0);
    let theme = pick_or(get(&meta, "theme"), None, "coral-noir");
    let out_dir = pick_or(get(&meta, "outDir"), None, "out");
    let or_obj = |k: &str| match get(raw, k) {
        Some(v) if truthy(v) => v.clone(),
        _ => obj(vec![]),
    };
    obj(vec![
        ("specVersion", num_value(1.0)),
        ("meta", obj(vec![("name", name), ("brand", brand), ("cta", cta), ("locale", str_value("zh-CN"))])),
        (
            "format",
            obj(vec![
                ("width", num_value(w)),
                ("height", num_value(h)),
                ("fps", num_value(fps)),
                ("aspect", str_value(aspect_of(w, h))),
                ("duration", Value::Null),
            ]),
        ),
        (
            "look",
            obj(vec![
                ("mode", str_value("showcase")),
                ("style", Value::Null),
                ("theme", theme),
                ("accentOverride", Value::Null),
                ("motion", Value::Null),
                ("filters", Value::Array(vec![])),
            ]),
        ),
        ("audio", obj(vec![("mood", str_value("electronic")), ("bpm", num_value(bpm)), ("vo", Value::Null)])),
        ("structure", or_obj("structure")),
        ("opening", or_obj("opening")),
        ("rounds", or_obj("rounds")),
        ("moreCard", or_obj("moreCard")),
        ("flash", or_obj("flash")),
        ("ending", or_obj("ending")),
        ("assets", or_obj("assets")),
        ("patches", or_obj("patches")),
        (
            "render",
            obj(vec![
                ("outDir", out_dir),
                ("quality", str_value("master")),
                ("preset", str_value("master")),
                ("concurrency", num_value(4.0)),
            ]),
        ),
    ])
}

fn derive_from_script(script: &Value, base: &Value) -> (Value, Value, Vec<Value>, Value, Value, Value, i64) {
    let mut blocks: Vec<Value> = script.as_array().cloned().unwrap_or_default();
    blocks.sort_by(|a, b| {
        let ta = get_path(a, &["t"]).and_then(|t| t.as_array()).and_then(|t| t.first()).map(|v| js_num(Some(v))).unwrap_or(0.0);
        let tb = get_path(b, &["t"]).and_then(|t| t.as_array()).and_then(|t| t.first()).map(|v| js_num(Some(v))).unwrap_or(0.0);
        ta.partial_cmp(&tb).unwrap_or(std::cmp::Ordering::Equal)
    });
    let def_st = default_structure_spec();
    let mut structure = deep_merge(&def_st, get(base, "structure"));
    let mut opening = Map::new();
    let mut ending = Map::new();
    let mut more_card = Map::new();
    let mut flash = match get(base, "flash") {
        Some(Value::Object(m)) => m.clone(),
        _ => Map::new(),
    };
    let mut rounds: Vec<Value> = Vec::new();
    let mut pending: Option<Value> = None;
    let mut orphan_cards: i64 = 0;
    for b in blocks {
        let dur = match get(&b, "t") {
            Some(Value::Array(t)) if t.len() >= 2 => js_num(Some(&t[1])) - js_num(Some(&t[0])),
            _ => {
                let d = js_num(get(&b, "duration"));
                if d == 0.0 || d.is_nan() { 0.0 } else { d }
            }
        };
        let role = get(&b, "role").and_then(|v| v.as_str()).unwrap_or("");
        match role {
            "opening" => {
                let page = match get(&b, "page") { Some(v) if truthy(v) => v.clone(), _ => str_value(default_page("opening")) };
                opening.insert("page".to_string(), page);
                if dur > 0.0 {
                    if let Some(sm) = structure.as_object_mut() { sm.insert("opening".to_string(), num_value(dur)); }
                }
            }
            "card" => {
                pending = Some(b.clone());
                if dur > 0.0 {
                    if let Some(sm) = structure.as_object_mut() { sm.insert("card".to_string(), num_value(dur)); }
                }
            }
            "scene" => {
                let pending_card = match pending.take() {
                    None => { orphan_cards += 1; continue; }
                    Some(p) => p,
                };
                let card_dur = match get(&pending_card, "t") {
                    Some(Value::Array(t)) if t.len() >= 2 => {
                        let d = js_num(Some(&t[1])) - js_num(Some(&t[0]));
                        if d != 0.0 && d.is_finite() { d } else { js_num(get(&structure, "card")) }
                    }
                    _ => js_num(get(&structure, "card")),
                };
                let scene_dur = if dur > 0.0 { dur } else { 0.5_f64.max(js_num(get(&structure, "round")) - card_dur) };
                let round_dur = crate::numfmt::js_round((card_dur + scene_dur) * 1000.0) / 1000.0;
                if round_dur > 0.0 {
                    if let Some(sm) = structure.as_object_mut() { sm.insert("round".to_string(), num_value(round_dur)); }
                }
                let id = match get(&b, "id") {
                    Some(v) if truthy(v) => {
                        let s = js_string(Some(v));
                        let s = if let Some(rest) = s.strip_prefix('s') { format!("c{}", rest) } else { s };
                        str_value(s)
                    }
                    _ => str_value(format!("r{:02}", rounds.len() + 1)),
                };
                let name = if truthy_opt(get(&b, "name")) {
                    get(&b, "name").cloned().unwrap()
                } else if truthy_opt(get(&b, "recipe")) {
                    get(&b, "recipe").cloned().unwrap()
                } else {
                    str_value(format!("round {}", rounds.len() + 1))
                };
                let copy_arr = get(&pending_card, "copy").and_then(|v| v.as_array()).cloned().unwrap_or_default();
                let first = match copy_arr.first() {
                    Some(v) if !v.is_null() => v.clone(),
                    _ => str_value(CARD_COPY_DEFAULT_FIRST),
                };
                let keyword = match copy_arr.get(1) {
                    Some(v) if !v.is_null() => v.clone(),
                    _ => match copy_arr.first() {
                        Some(v) if !v.is_null() => v.clone(),
                        _ => str_value(CARD_COPY_DEFAULT_KEYWORD),
                    },
                };
                let mut card = Map::new();
                card.insert("page".to_string(), match get(&pending_card, "page") { Some(v) if truthy(v) => v.clone(), _ => str_value(default_page("card")) });
                for k in ["layout", "color"] {
                    if let Some(v) = get(&pending_card, k) { card.insert(k.to_string(), v.clone()); }
                }
                card.insert("first".to_string(), first);
                card.insert("keyword".to_string(), keyword);
                let mut style = Map::new();
                style.insert("page".to_string(), match get(&b, "page") { Some(v) if truthy(v) => v.clone(), _ => str_value(default_page("style")) });
                style.insert("recipe".to_string(), match get(&b, "recipe") { Some(v) if truthy(v) => v.clone(), _ => Value::Null });
                style.insert("t0".to_string(), get(&b, "t0").cloned().unwrap_or_else(|| num_value(0.3)));
                style.insert("speed".to_string(), get(&b, "speed").cloned().unwrap_or_else(|| num_value(1.3)));
                rounds.push(obj(vec![
                    ("id", id),
                    ("name", name),
                    ("card", Value::Object(card)),
                    ("style", Value::Object(style)),
                ]));
            }
            "more" => {
                let page = match get(&b, "page") { Some(v) if truthy(v) => v.clone(), _ => str_value(default_page("more")) };
                more_card.insert("page".to_string(), page);
                if dur > 0.0 {
                    if let Some(sm) = structure.as_object_mut() { sm.insert("moreCard".to_string(), num_value(dur)); }
                }
                if let Some(Value::Array(copy)) = get(&b, "copy") {
                    if let Some(f) = copy.first() { more_card.insert("first".to_string(), f.clone()); }
                    if let Some(kw) = copy.get(1).or_else(|| copy.first()) {
                        more_card.insert("keyword".to_string(), kw.clone());
                    }
                }
            }
            "flash" => {
                if let Some(sm) = structure.as_object_mut() {
                    if let Some(fm) = sm.get_mut("flash").and_then(|f| f.as_object_mut()) {
                        let c = js_num(fm.get("count")) + 1.0;
                        fm.insert("count".to_string(), num_value(c));
                    }
                }
                if dur > 0.0 {
                    if let Some(sm) = structure.as_object_mut() {
                        if let Some(fm) = sm.get_mut("flash").and_then(|f| f.as_object_mut()) {
                            fm.insert("each".to_string(), num_value(dur));
                        }
                    }
                }
                let existing: Vec<Value> = flash.get("words").and_then(|v| v.as_array()).cloned().unwrap_or_default();
                let extra: Vec<Value> = match get(&b, "copy") { Some(Value::Array(a)) => a.clone(), _ => Vec::new() };
                let mut words = existing;
                words.extend(extra);
                flash.insert("words".to_string(), Value::Array(words));
            }
            "ending" => {
                let page = match get(&b, "page") { Some(v) if truthy(v) => v.clone(), _ => str_value(default_page("ending")) };
                ending.insert("page".to_string(), page);
                if dur > 0.0 {
                    if let Some(sm) = structure.as_object_mut() { sm.insert("ending".to_string(), num_value(dur)); }
                }
            }
            _ => {}
        }
    }
    if pending.is_some() {
        orphan_cards += 1;
    }
    (structure, Value::Object(opening), rounds, Value::Object(more_card), Value::Object(flash), Value::Object(ending), orphan_cards)
}

pub struct NormalizedSpec {
    pub value: Value,
    pub authored_by: String,
}

pub fn normalize_spec(input: &Value) -> Result<NormalizedSpec, String> {
    if !input.is_object() {
        return Err("spec must be an object".to_string());
    }
    let raw: Value;
    let spec_version_eq = match get(input, "specVersion") {
        Some(Value::Number(n)) => n.as_f64() == Some(1.0),
        _ => false,
    };
    if spec_version_eq {
        raw = clone_json(input);
    } else if matches!(get(input, "version"), Some(Value::Number(n)) if n.as_f64() == Some(1.0)) {
        raw = migrate_timeline(input);
    } else if truthy_opt(get(input, "format")) || truthy_opt(get(input, "look")) {
        raw = clone_json(input);
    } else {
        return Err(format!("unsupported spec: expected specVersion={} or timeline version=1", SPEC_VERSION));
    }

    let defs = defaults();
    let mut spec = deep_merge(&defs, Some(&raw));

    let rounds_empty = match get(&spec, "rounds") {
        Some(Value::Array(a)) => a.is_empty(),
        None | Some(Value::Null) => true,
        _ => false,
    };
    let script_arr = get(&spec, "script").and_then(|v| v.as_array()).cloned();
    if rounds_empty {
        if let Some(script) = script_arr {
            if !script.is_empty() {
                let (structure, opening, rounds, more_card, flash, ending, orphans) = derive_from_script(&Value::Array(script), &spec);
                if let Some(sm) = spec.as_object_mut() {
                    sm.insert("structure".to_string(), structure);
                    let mut op = match sm.get("opening") { Some(Value::Object(m)) => m.clone(), _ => Map::new() };
                    if let Value::Object(d) = opening { spread_into(&mut op, &d); }
                    sm.insert("opening".to_string(), Value::Object(op));
                    sm.insert("rounds".to_string(), Value::Array(rounds));
                    let mut mc = match sm.get("moreCard") { Some(Value::Object(m)) => m.clone(), _ => Map::new() };
                    if let Value::Object(d) = more_card { spread_into(&mut mc, &d); }
                    sm.insert("moreCard".to_string(), Value::Object(mc));
                    let mut fl = match sm.get("flash") { Some(Value::Object(m)) => m.clone(), _ => Map::new() };
                    if let Value::Object(d) = flash { spread_into(&mut fl, &d); }
                    sm.insert("flash".to_string(), Value::Object(fl));
                    let mut en = match sm.get("ending") { Some(Value::Object(m)) => m.clone(), _ => Map::new() };
                    if let Value::Object(d) = ending { spread_into(&mut en, &d); }
                    sm.insert("ending".to_string(), Value::Object(en));
                    let meta = sm.entry("meta".to_string()).or_insert_with(|| Value::Object(Map::new()));
                    if let Some(mm) = meta.as_object_mut() {
                        mm.insert("orphanCards".to_string(), num_value(orphans as f64));
                    }
                }
            }
        }
    }

    // rounds defaults
    let rounds_raw: Vec<Value> = match get(&spec, "rounds") {
        Some(Value::Array(a)) => a.clone(),
        _ => Vec::new(),
    };
    let rounds_len = rounds_raw.len();
    let mut rounds_out: Vec<Value> = Vec::new();
    for (i, r) in rounds_raw.iter().enumerate() {
        let r_id = match get(r, "id") {
            Some(v) if truthy(v) => v.clone(),
            _ => str_value(format!("r{:02}", i + 1)),
        };
        let mut card = Map::new();
        card.insert("page".to_string(), str_value(default_page("card")));
        if let Some(Value::Object(m)) = get(r, "card") {
            spread_into(&mut card, m);
        }
        let mut style = Map::new();
        style.insert("page".to_string(), str_value(default_page("style")));
        style.insert("t0".to_string(), num_value(0.3));
        style.insert("speed".to_string(), num_value(1.3));
        if let Some(Value::Object(m)) = get(r, "style") {
            spread_into(&mut style, m);
        }
        let name = if truthy_opt(get(r, "name")) {
            get(r, "name").cloned().unwrap()
        } else if truthy_opt(style.get("recipe")) {
            style.get("recipe").cloned().unwrap()
        } else {
            r_id.clone()
        };
        let pick = |key: &str, default: Value| -> Value {
            match card.get(key) {
                Some(v) if !v.is_null() => v.clone(),
                _ => default,
            }
        };
        let mut card_out = Map::new();
        card_out.insert("layout".to_string(), pick("layout", num_value((i % 4) as f64)));
        card_out.insert("index".to_string(), pick("index", num_value((i + 1) as f64)));
        card_out.insert("total".to_string(), pick("total", num_value(rounds_len as f64)));
        card_out.insert("first".to_string(), pick("first", str_value(CARD_COPY_DEFAULT_FIRST)));
        card_out.insert("keyword".to_string(), pick("keyword", str_value(CARD_COPY_DEFAULT_KEYWORD)));
        card_out.insert("color".to_string(), pick("color", str_value("#ffcf5c")));
        for (k, v) in &card {
            card_out.insert(k.clone(), v.clone());
        }
        let recipe = match style.get("recipe") {
            Some(v) if truthy(v) => v.clone(),
            _ => Value::Null,
        };
        style.insert("recipe".to_string(), recipe);
        rounds_out.push(obj(vec![
            ("id", r_id),
            ("name", name),
            ("card", Value::Object(card_out)),
            ("style", Value::Object(style)),
        ]));
    }
    if let Some(sm) = spec.as_object_mut() {
        sm.insert("rounds".to_string(), Value::Array(rounds_out));
    }

    // page defaults
    let set_page_default = |spec: &mut Value, key: &str, default_key: &str, default_first: bool| {
        if let Some(sm) = spec.as_object_mut() {
            let mut m = Map::new();
            if default_first {
                m.insert("page".to_string(), str_value(default_page(default_key)));
            }
            if let Some(Value::Object(existing)) = sm.get(key) {
                for (k, v) in existing {
                    m.insert(k.clone(), v.clone());
                }
            }
            if !default_first {
                if !m.get("page").map(truthy).unwrap_or(false) {
                    m.insert("page".to_string(), str_value(default_page(default_key)));
                }
            }
            sm.insert(key.to_string(), Value::Object(m));
        }
    };
    set_page_default(&mut spec, "opening", "opening", true);
    set_page_default(&mut spec, "moreCard", "more", true);
    {
        if let Some(sm) = spec.as_object_mut() {
            let mut m = match sm.get("flash") { Some(Value::Object(m)) => m.clone(), _ => Map::new() };
            if !m.get("page").map(truthy).unwrap_or(false) {
                m.insert("page".to_string(), str_value(default_page("flash")));
            }
            sm.insert("flash".to_string(), Value::Object(m));
        }
    }
    set_page_default(&mut spec, "ending", "ending", true);

    let overrides = has_duration_overrides(&spec);
    let dur_num = js_num(get_path(&spec, &["format", "duration"]));
    if overrides || !dur_num.is_finite() || dur_num <= 0.0 {
        let sd = spec_duration(&spec);
        if let Some(fmt) = spec.as_object_mut().and_then(|m| m.get_mut("format")).and_then(|f| f.as_object_mut()) {
            fmt.insert("duration".to_string(), num_value(sd));
        }
    }
    let aspect_truthy = truthy_opt(get_path(&spec, &["format", "aspect"]));
    if !aspect_truthy {
        let w = js_num(get_path(&spec, &["format", "width"]));
        let h = js_num(get_path(&spec, &["format", "height"]));
        let a = aspect_of(w, h);
        if let Some(fmt) = spec.as_object_mut().and_then(|m| m.get_mut("format")).and_then(|f| f.as_object_mut()) {
            fmt.insert("aspect".to_string(), str_value(a));
        }
    }

    let input_script_is_array = get(input, "script").map(|v| v.is_array()).unwrap_or(false);
    let input_rounds_empty = match get(input, "rounds") {
        None => true,
        Some(Value::Array(a)) => a.is_empty(),
        Some(Value::Null) => true,
        Some(_) => false,
    };
    let authored_by = if input_script_is_array && input_rounds_empty { "script" } else { "rounds" }.to_string();
    Ok(NormalizedSpec { value: spec, authored_by })
}

pub fn resolve_flash_each(spec: &Value) -> f64 {
    if let Some(v) = get_path(spec, &["structure", "flash", "each"]) {
        if !v.is_null() {
            let n = js_num(Some(v));
            if n > 0.0 {
                return n;
            }
        }
    }
    let bpm = js_num(get_path(spec, &["audio", "bpm"]));
    let bpm = if bpm == 0.0 || bpm.is_nan() { 120.0 } else { bpm };
    60.0 / bpm
}

pub fn has_duration_overrides(spec: &Value) -> bool {
    if has_own(get(spec, "opening"), "duration")
        || has_own(get(spec, "moreCard"), "duration")
        || has_own(get(spec, "ending"), "duration")
        || has_own(get(spec, "flash"), "durations")
    {
        return true;
    }
    if let Some(Value::Array(rounds)) = get(spec, "rounds") {
        for r in rounds {
            if has_own(get(r, "card"), "duration") || has_own(get(r, "style"), "duration") {
                return true;
            }
        }
    }
    false
}

pub fn has_per_segment_contract(spec: &Value) -> bool {
    if has_duration_overrides(spec)
        || has_own(get(spec, "opening"), "transitionOut")
        || has_own(get(spec, "moreCard"), "transitionOut")
        || has_own(get(spec, "ending"), "transitionOut")
        || has_own(get(spec, "flash"), "transitionOut")
    {
        return true;
    }
    if let Some(Value::Array(rounds)) = get(spec, "rounds") {
        for r in rounds {
            if has_own(get(r, "card"), "transitionOut") || has_own(get(r, "style"), "transitionOut") {
                return true;
            }
        }
    }
    false
}

fn duration_of(block: Option<&Value>, fallback: Option<&Value>) -> f64 {
    match block {
        Some(b) => match get(b, "duration") {
            Some(v) => js_num(Some(v)),
            None => js_num(fallback),
        },
        None => js_num(fallback),
    }
}

pub fn flash_durations(spec: &Value, st: &Value) -> Vec<f64> {
    if let Some(Value::Array(arr)) = get_path(spec, &["flash", "durations"]) {
        return arr.iter().map(|v| js_num(Some(v))).collect();
    }
    let count = js_num(get_path(st, &["flash", "count"]));
    let each = resolve_flash_each(spec);
    let n = if count.is_finite() && count > 0.0 { count as usize } else { 0 };
    vec![each; n]
}

pub fn merge_timeline_structure(spec: &Value) -> Value {
    let mut st = timeline_default_structure().as_object().cloned().unwrap();
    if let Some(Value::Object(m)) = get(spec, "structure") {
        spread_into(&mut st, m);
    }
    let mut flash = obj(vec![("count", num_value(4.0)), ("each", num_value(0.5))]).as_object().cloned().unwrap();
    if let Some(Value::Object(m)) = get_path(spec, &["structure", "flash"]) {
        spread_into(&mut flash, m);
    }
    st.insert("flash".to_string(), Value::Object(flash));
    Value::Object(st)
}

pub fn total_duration(spec: &Value) -> f64 {
    let st = merge_timeline_structure(spec);
    let rounds: Vec<Value> = match get(spec, "rounds") {
        Some(Value::Array(a)) => a.clone(),
        _ => Vec::new(),
    };
    let n = if !rounds.is_empty() {
        rounds.len() as f64
    } else {
        js_num(get_path(spec, &["structure", "styles"]))
    };
    if !has_duration_overrides(spec) {
        let flash = js_num(get_path(&st, &["flash", "count"])) * resolve_flash_each(spec);
        return js_num(get(&st, "opening"))
            + n * js_num(get(&st, "round"))
            + js_num(get(&st, "moreCard"))
            + flash
            + js_num(get(&st, "ending"));
    }
    let mut total = duration_of(get(spec, "opening"), get(&st, "opening"));
    for r in &rounds {
        total += duration_of(get(r, "card"), get(&st, "card"));
        let style_default = num_value(js_num(get(&st, "round")) - js_num(get(&st, "card")));
        total += duration_of(get(r, "style"), Some(&style_default));
    }
    total += duration_of(get(spec, "moreCard"), get(&st, "moreCard"));
    total += flash_durations(spec, &st).iter().sum::<f64>();
    total += duration_of(get(spec, "ending"), get(&st, "ending"));
    crate::numfmt::js_round(total * 1e9) / 1e9
}

pub fn spec_duration(spec: &Value) -> f64 {
    if has_duration_overrides(spec) {
        return total_duration(spec);
    }
    let default_st = default_structure_spec();
    let st = match get(spec, "structure") {
        Some(v) if truthy(v) => v,
        _ => &default_st,
    };
    let n = match get(spec, "rounds") {
        Some(Value::Array(a)) => a.len() as f64,
        _ => {
            let x = js_num(get(st, "rounds"));
            if x == 0.0 || x.is_nan() { 0.0 } else { x }
        }
    };
    let flash = match get_path(st, &["flash", "count"]) {
        Some(v) if !v.is_null() => js_num(Some(v)),
        _ => 0.0,
    } * resolve_flash_each(spec);
    js_num(get(st, "opening"))
        + n * js_num(get(st, "round"))
        + js_num(get(st, "moreCard"))
        + flash
        + js_num(get(st, "ending"))
}

// ── validateSpec ────────────────────────────────────────────────────────────

fn err(issues: &mut Vec<Issue>, code: &str, path: &str, message: String) {
    issues.push(Issue { code: code.to_string(), path: path.to_string(), message, level: "error".to_string() });
}
fn warn(issues: &mut Vec<Issue>, code: &str, path: &str, message: String) {
    issues.push(Issue { code: code.to_string(), path: path.to_string(), message, level: "warn".to_string() });
}

fn cjk_length(v: Option<&Value>) -> usize {
    match v {
        None | Some(Value::Null) => 0,
        Some(v) => js_string(Some(v)).chars().count(),
    }
}

fn is_abs_path(s: &str) -> bool {
    let b = s.as_bytes();
    if b.first() == Some(&b'/') {
        return true;
    }
    if b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && (b[2] == b'\\' || b[2] == b'/') {
        return true;
    }
    s.starts_with("\\\\")
}

fn has_control(s: &str) -> bool {
    s.chars().any(|c| (c as u32) < 0x20)
}

fn split_segments(s: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let mut start = 0usize;
    let bytes = s.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'\\' || bytes[i] == b'/' {
            out.push(&s[start..i]);
            while i < bytes.len() && (bytes[i] == b'\\' || bytes[i] == b'/') {
                i += 1;
            }
            start = i;
        } else {
            i += 1;
        }
    }
    out.push(&s[start..]);
    out
}

fn decode_uri_component(s: &str) -> Option<String> {
    let bytes = s.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let h = (bytes[i + 1] as char).to_digit(16)?;
            let l = (bytes[i + 2] as char).to_digit(16)?;
            out.push(((h << 4) | l) as u8);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn is_integer_num(x: f64) -> bool {
    x.is_finite() && x.fract() == 0.0
}

fn js_number_str(x: f64) -> String {
    crate::jsjson::format_f64(x)
}

fn validate_duration_override(issues: &mut Vec<Issue>, block: Option<&Value>, path: &str, fps: f64) {
    if !has_own(block, "duration") {
        return;
    }
    let block = block.unwrap();
    let duration = js_num(get(block, "duration"));
    if !duration.is_finite() || duration <= 0.0 || duration > MAX_SEGMENT_SECONDS {
        let raw = js_string(get(block, "duration"));
        err(issues, "E_SEGMENT_DURATION", &format!("{}.duration", path), format!("duration must be finite in (0, {}] seconds, got {}", MAX_SEGMENT_SECONDS as i64, raw));
    } else if crate::numfmt::js_round(duration * fps) < 1.0 {
        let raw = js_string(get(block, "duration"));
        err(issues, "E_SEGMENT_DURATION", &format!("{}.duration", path), format!("duration {}s rounds to 0 frames at {}fps; use at least {}s", raw, js_number_str(fps), to_fixed(1.0 / fps, 4)));
    }
}

fn validate_transition_out(issues: &mut Vec<Issue>, raw: Option<&Value>, path: &str, ending: bool) {
    let raw = match raw {
        None => return,
        Some(v) => v,
    };
    if ending {
        err(issues, "E_TRANSITION_OUT", &format!("{}.transitionOut", path), "ending.transitionOut is not allowed; the ending has no outgoing boundary".to_string());
        return;
    }
    if !raw.is_object() {
        err(issues, "E_TRANSITION_OUT", &format!("{}.transitionOut", path), "transitionOut must be an object {name,duration}".to_string());
        return;
    }
    let m = raw.as_object().unwrap();
    for key in m.keys() {
        if key != "name" && key != "duration" {
            err(issues, "E_TRANSITION_OUT", &format!("{}.transitionOut.{}", path, key), format!("unknown transitionOut field \"{}\"; allowed: name, duration", key));
        }
    }
    if !is_transition(m.get("name")) {
        err(issues, "E_TRANSITION", &format!("{}.transitionOut.name", path), format!("unknown transition \"{}\"; see templates/transitions.mjs TRANSITIONS", js_string(m.get("name"))));
    }
    let duration = js_num(m.get("duration"));
    if !duration.is_finite() || duration <= 0.0 || duration > 2.0 {
        err(issues, "E_TRANSITION_DURATION", &format!("{}.transitionOut.duration", path), format!("transitionOut.duration must be in (0, 2] seconds, got {}", js_string(m.get("duration"))));
    }
}

pub fn validate_spec(spec: &mut Value) -> Vec<Issue> {
    validate_spec_with_authored(spec, "rounds")
}

pub fn validate_spec_with_authored(spec: &mut Value, authored_by: &str) -> Vec<Issue> {
    let mut issues: Vec<Issue> = Vec::new();
    let fps = js_num(get_path(spec, &["format", "fps"]));

    let sv = get(spec, "specVersion").cloned().unwrap_or(Value::Null);
    let sv_ok = matches!(&sv, Value::Number(n) if n.as_f64() == Some(1.0));
    if !sv_ok {
        err(&mut issues, "E_VERSION", "specVersion", format!("expected {}, got {}", SPEC_VERSION, js_string(Some(&sv))));
    }

    let width = js_num(get_path(spec, &["format", "width"]));
    let height = js_num(get_path(spec, &["format", "height"]));
    let aspect = get_path(spec, &["format", "aspect"]).cloned().unwrap_or(Value::Null);
    let duration = get_path(spec, &["format", "duration"]).cloned().unwrap_or(Value::Null);
    let fps_raw = get_path(spec, &["format", "fps"]).cloned().unwrap_or(Value::Null);
    if !is_integer_num(fps) || fps < 1.0 || fps > 120.0 {
        err(&mut issues, "E_FPS", "format.fps", format!("fps must be an integer 1..120, got {}", js_string(Some(&fps_raw))));
    }
    if !(width > 0.0) || !(height > 0.0) {
        err(&mut issues, "E_SIZE", "format", "width/height must be > 0".to_string());
    }
    if (width % 2.0) != 0.0 || (height % 2.0) != 0.0 {
        warn(&mut issues, "W_ODD_SIZE", "format", "odd width/height breaks yuv420p; use even numbers".to_string());
    }
    let expected_aspect = aspect_of(width, height);
    if truthy(&aspect) && js_string(Some(&aspect)) != expected_aspect {
        warn(&mut issues, "W_ASPECT", "format.aspect", format!("aspect {} != {} from {}x{}", js_string(Some(&aspect)), expected_aspect, js_number_str(width), js_number_str(height)));
    }

    let rounds: Vec<Value> = match get(spec, "rounds") {
        Some(Value::Array(a)) => a.clone(),
        _ => Vec::new(),
    };
    let rounds_is_array = matches!(get(spec, "rounds"), Some(Value::Array(_)));
    if !rounds_is_array || rounds.is_empty() {
        err(&mut issues, "E_ROUNDS", "rounds", "rounds[] must be non-empty".to_string());
    }
    if rounds.len() > 24 {
        err(&mut issues, "E_ROUNDS_MAX", "rounds", "more than 24 rounds is not supported in one film".to_string());
    }

    let st = get(spec, "structure").cloned().unwrap_or_else(|| obj(vec![]));
    for k in ["opening", "round", "card", "ending", "moreCard"] {
        let v = get(&st, k);
        if !(js_num(v) > 0.0) {
            err(&mut issues, "E_STRUCTURE", &format!("structure.{}", k), format!("{} must be > 0, got {}", k, js_string(v)));
        }
    }
    if !(js_num(get(&st, "card")) < js_num(get(&st, "round"))) {
        err(&mut issues, "E_CARD_GE_ROUND", "structure.card", format!("card ({}) must be smaller than round ({})", js_string(get(&st, "card")), js_string(get(&st, "round"))));
    }
    let flash_count_val = get_path(&st, &["flash", "count"]).cloned().unwrap_or(Value::Null);
    let flash_each_val = get_path(&st, &["flash", "each"]).cloned().unwrap_or(Value::Null);
    let flash_count = js_num(Some(&flash_count_val));
    let flash_each = js_num(Some(&flash_each_val));
    if !(flash_count >= 0.0) {
        err(&mut issues, "E_FLASH", "structure.flash.count", "flash.count must be >= 0".to_string());
    }
    if !is_integer_num(flash_count) {
        err(&mut issues, "E_FLASH", "structure.flash.count", format!("flash.count must be an integer, got {}", js_string(Some(&flash_count_val))));
    }
    if flash_count > 0.0 && !(flash_each > 0.0) {
        err(&mut issues, "E_FLASH", "structure.flash.each", "flash.each must be > 0".to_string());
    }
    if flash_each > MAX_SEGMENT_SECONDS {
        err(&mut issues, "E_STRUCTURE_MAX", "structure.flash.each", format!("flash.each must be <= {}s, got {}", MAX_SEGMENT_SECONDS as i64, js_string(Some(&flash_each_val))));
    }
    if flash_count > 0.0 && flash_each > 0.0 && crate::numfmt::js_round(flash_each * fps) < 1.0 {
        err(&mut issues, "E_FLASH", "structure.flash.each", format!("flash.each {}s rounds to 0 frames at {}fps; use >= {}s", js_string(Some(&flash_each_val)), js_number_str(fps), to_fixed(1.0 / fps, 4)));
    }
    if flash_count > 16.0 {
        warn(&mut issues, "W_FLASH_MAX", "structure.flash", "more than 16 flashes is visually noisy".to_string());
    }
    if flash_count > MAX_FLASH_COUNT as f64 {
        err(&mut issues, "E_FLASH_MAX", "structure.flash.count", format!("flash.count must be <= {}, got {}", MAX_FLASH_COUNT, js_string(Some(&flash_count_val))));
    }

    validate_duration_override(&mut issues, get(spec, "opening"), "opening", fps);
    validate_duration_override(&mut issues, get(spec, "moreCard"), "moreCard", fps);
    validate_duration_override(&mut issues, get(spec, "ending"), "ending", fps);
    validate_transition_out(&mut issues, get_path(spec, &["opening", "transitionOut"]), "opening", false);
    validate_transition_out(&mut issues, get_path(spec, &["moreCard", "transitionOut"]), "moreCard", false);
    validate_transition_out(&mut issues, get_path(spec, &["flash", "transitionOut"]), "flash", false);
    validate_transition_out(&mut issues, get_path(spec, &["ending", "transitionOut"]), "ending", true);
    if let Some(durs) = get_path(spec, &["flash", "durations"]) {
        if !durs.is_array() {
            err(&mut issues, "E_FLASH_DURATIONS", "flash.durations", "durations must be an array aligned with structure.flash.count".to_string());
        } else {
            let arr = durs.as_array().unwrap();
            if arr.len() as f64 != flash_count {
                err(&mut issues, "E_FLASH_DURATIONS", "flash.durations", format!("durations has {} entries but structure.flash.count={}", arr.len(), js_string(Some(&flash_count_val))));
            } else {
                for (index, duration) in arr.iter().enumerate() {
                    let value = js_num(Some(duration));
                    if !value.is_finite() || value <= 0.0 || value > MAX_SEGMENT_SECONDS {
                        err(&mut issues, "E_FLASH_DURATIONS", &format!("flash.durations[{}]", index), format!("duration must be finite in (0, {}] seconds, got {}", MAX_SEGMENT_SECONDS as i64, js_string(Some(duration))));
                    } else if crate::numfmt::js_round(value * fps) < 1.0 {
                        err(&mut issues, "E_FLASH_DURATIONS", &format!("flash.durations[{}]", index), format!("duration {}s rounds to 0 frames at {}fps; use at least {}s", js_string(Some(duration)), js_number_str(fps), to_fixed(1.0 / fps, 4)));
                    }
                }
            }
        }
    }

    if let Some(Value::Object(flash_block)) = get(spec, "flash") {
        for k in flash_block.keys() {
            if !FLASH_KEYS.contains(&k.as_str()) {
                err(&mut issues, "E_UNKNOWN_FIELD", &format!("flash.{}", k), format!("unknown flash field \"{}\"; allowed: {}", k, FLASH_KEYS.join(", ")));
            }
        }
        if let Some(words) = flash_block.get("words") {
            if !words.is_null() {
                let flash_n = if flash_count == 0.0 || flash_count.is_nan() { 0.0 } else { flash_count };
                if !words.is_array() {
                    err(&mut issues, "E_FLASH_WORDS", "flash.words", format!("words must be an array of strings, got {}", js_typeof(words)));
                } else {
                    let arr = words.as_array().unwrap();
                    if arr.len() as f64 > MAX_FLASH_COUNT as f64 {
                        err(&mut issues, "E_FLASH_WORDS", "flash.words", format!("words must have at most {} entries, got {}", MAX_FLASH_COUNT, arr.len()));
                    }
                    let mut n_words = 0i64;
                    for (i, w) in arr.iter().enumerate() {
                        if !matches!(w, Value::String(_)) {
                            err(&mut issues, "E_FLASH_WORDS", &format!("flash.words[{}]", i), format!("each word must be a string, got {}", js_typeof(w)));
                        } else {
                            let s = w.as_str().unwrap();
                            let t = trim_js(s);
                            if t.is_empty() {
                                err(&mut issues, "E_FLASH_WORDS", &format!("flash.words[{}]", i), "each word must contain non-whitespace text; empty strings are dropped by the plan query and the page falls back to built-in copy".to_string());
                            } else {
                                n_words += 1;
                                let c = t.chars().count();
                                if c > FLASH_WORD_MAX_CODEPOINTS {
                                    let preview: String = t.chars().take(12).collect();
                                    err(&mut issues, "E_FLASH_WORDS", &format!("flash.words[{}]", i), format!("word \"{}…\" is {} code points (max {}, matches big-card slice(0,8))", preview, c, FLASH_WORD_MAX_CODEPOINTS));
                                }
                            }
                        }
                    }
                    let nf = n_words as f64;
                    if flash_n > 0.0 && nf > 0.0 && nf < flash_n {
                        warn(&mut issues, "W_FLASH_WORDS_REUSE", "flash.words", format!("{} word(s) across {} flash segments: words are reused modulo (i % len); add more words or reduce structure.flash.count", n_words, js_string(Some(&flash_count_val))));
                    }
                    if flash_n > 0.0 && nf > flash_n {
                        warn(&mut issues, "W_FLASH_WORDS_UNUSED", "flash.words", format!("{} word(s) unused: {} words but structure.flash.count={}; raise count or drop words", n_words - flash_n as i64, n_words, js_string(Some(&flash_count_val))));
                    }
                    if flash_n == 0.0 && nf > 0.0 {
                        warn(&mut issues, "W_FLASH_DEAD", "flash.words", format!("structure.flash.count=0 but {} word(s) provided — nothing consumes flash.words; set count>0 or remove words", n_words));
                    }
                }
            }
        }
    }
    for k in ["opening", "round", "card", "ending", "moreCard"] {
        if js_num(get(&st, k)) > MAX_SEGMENT_SECONDS {
            err(&mut issues, "E_STRUCTURE_MAX", &format!("structure.{}", k), format!("{} must be <= {}s, got {}", k, MAX_SEGMENT_SECONDS as i64, js_string(get(&st, k))));
        }
    }
    let blur_mult = match get_path(spec, &["render", "motionBlur"]).and_then(|v| v.as_str()) {
        Some("weak") => 2.0,
        Some("normal") => 3.0,
        Some("strong") => 5.0,
        _ => 1.0,
    };
    let dur_num = js_num(Some(&duration));
    if !dur_num.is_finite() {
        err(&mut issues, "E_DURATION", "format.duration", format!("duration must be a finite number, got {}", js_string(Some(&duration))));
    } else if dur_num * fps * blur_mult > MAX_TOTAL_FRAMES {
        let base_seconds = crate::numfmt::js_round(MAX_TOTAL_FRAMES / (fps * blur_mult));
        let mb = get_path(spec, &["render", "motionBlur"]).map(|v| js_string(Some(v))).unwrap_or_default();
        let msg = if blur_mult > 1.0 {
            format!("duration {}s @ {}fps ×{} motion-blur({}) exceeds the {}-frame limit (~{}s at this blur tier)", js_string(Some(&duration)), js_number_str(fps), blur_mult as i64, mb, MAX_TOTAL_FRAMES as i64, js_number_str(base_seconds))
        } else {
            format!("duration {}s @ {}fps exceeds the {}-frame limit (~{}s)", js_string(Some(&duration)), js_number_str(fps), MAX_TOTAL_FRAMES as i64, js_number_str(base_seconds))
        };
        err(&mut issues, "E_DURATION_MAX", "format.duration", msg);
    }

    let mut ids: std::collections::HashSet<String> = std::collections::HashSet::new();
    for (i, r) in rounds.iter().enumerate() {
        let at = format!("rounds[{}]", i);
        validate_duration_override(&mut issues, get(r, "card"), &format!("{}.card", at), fps);
        validate_duration_override(&mut issues, get(r, "style"), &format!("{}.style", at), fps);
        validate_transition_out(&mut issues, get_path(r, &["card", "transitionOut"]), &format!("{}.card", at), false);
        validate_transition_out(&mut issues, get_path(r, &["style", "transitionOut"]), &format!("{}.style", at), false);
        let rid = get(r, "id");
        if !truthy_opt(rid) {
            err(&mut issues, "E_ROUND_ID", &at, "round.id is required".to_string());
        } else {
            let rid_s = js_string(rid);
            if ids.contains(&rid_s) {
                err(&mut issues, "E_ROUND_ID", &format!("{}.id", at), format!("duplicate round id \"{}\"", rid_s));
            } else if !safe_id(&rid_s) {
                err(&mut issues, "E_ROUND_ID", &format!("{}.id", at), "round.id must match /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/ (letters, digits, dash, underscore; <= 64 chars) — it becomes a segment filename".to_string());
            } else {
                ids.insert(rid_s);
            }
        }
        let style = get(r, "style");
        if !truthy_opt(get_opt(style, "page")) && !truthy_opt(get_opt(style, "recipe")) {
            err(&mut issues, "E_STYLE_PAGE", &format!("{}.style", at), "style.page or style.recipe is required".to_string());
        }
        if let Some(sp) = get_opt(style, "speed") {
            if !(js_num(Some(sp)) > 0.0) {
                err(&mut issues, "E_SPEED", &format!("{}.style.speed", at), "speed must be > 0".to_string());
            }
        }
        if let Some(t0) = get_opt(style, "t0") {
            if !js_num(Some(t0)).is_finite() {
                err(&mut issues, "E_SPEED", &format!("{}.style.t0", at), "t0 must be a finite number (scene offset)".to_string());
            }
        }
        if let Some(Value::Object(sm)) = style {
            for k in sm.keys() {
                if !STYLE_KEYS.contains(&k.as_str()) {
                    err(&mut issues, "E_UNKNOWN_FIELD", &format!("{}.style.{}", at, k), format!("unknown style field \"{}\"; allowed: {}", k, STYLE_KEYS.join(", ")));
                }
            }
        }
        if let Some(m) = get_opt(style, "motion") {
            if !m.is_null() && !matches!(m, Value::String(s) if MOTION_LEVELS.contains(&s.as_str())) {
                err(&mut issues, "E_MOTION", &format!("{}.style.motion", at), format!("motion must be one of {}, got {}", MOTION_LEVELS.join("|"), js_string(Some(m))));
            }
        }
        if let Some(copy) = get_opt(style, "copy") {
            if !copy.is_null() {
                if !copy.is_object() {
                    err(&mut issues, "E_COPY", &format!("{}.style.copy", at), "copy must be an object {title, subtitle, caption}".to_string());
                } else {
                    let cm = copy.as_object().unwrap();
                    for k in cm.keys() {
                        if !["title", "subtitle", "caption"].contains(&k.as_str()) {
                            err(&mut issues, "E_UNKNOWN_FIELD", &format!("{}.style.copy.{}", at, k), format!("unknown copy field \"{}\"; allowed: title, subtitle, caption", k));
                        } else if !matches!(cm.get(k), Some(Value::String(_))) {
                            err(&mut issues, "E_COPY", &format!("{}.style.copy.{}", at, k), format!("{} must be a string", k));
                        }
                    }
                    if let Some(Value::String(cap)) = cm.get("caption") {
                        if !trim_js(cap).is_empty() {
                            warn(&mut issues, "W_COPY_CAPTION_UNCONSUMED", &format!("{}.style.copy.caption", at), "style.copy.caption is not rendered by any page (no page consumes ?caption=); use opening.capsule or style.copy.subtitle instead".to_string());
                        }
                    }
                }
            }
        }
        let card = get(r, "card");
        if let Some(color) = get_opt(card, "color") {
            if truthy(color) {
                let ok = color.as_str().map(is_hex_str).unwrap_or(false);
                if !ok {
                    warn(&mut issues, "W_CARD_COLOR", &format!("{}.card.color", at), format!("\"{}\" is not #rgb/#rrggbb", js_string(Some(color))));
                }
            }
        }
        let first_v = get_opt(card, "first");
        let kw_v = get_opt(card, "keyword");
        if first_v.and_then(|v| v.as_str()) == Some(CARD_COPY_DEFAULT_FIRST)
            && kw_v.and_then(|v| v.as_str()) == Some(CARD_COPY_DEFAULT_KEYWORD)
        {
            warn(&mut issues, "W_COPY_DEFAULT", &format!("{}.card", at), format!("card copy is the built-in default (\"{} / {}\"), not user content; supply beats[].copy[] (ignore if intentional)", CARD_COPY_DEFAULT_FIRST, CARD_COPY_DEFAULT_KEYWORD));
        }
        if cjk_length(first_v) > 8 {
            warn(&mut issues, "W_COPY_LEN", &format!("{}.card.first", at), format!("first copy is {} chars (recommended <= 8)", cjk_length(first_v)));
        }
        if cjk_length(kw_v) > 12 {
            warn(&mut issues, "W_COPY_LEN", &format!("{}.card.keyword", at), format!("keyword is {} chars (recommended <= 12)", cjk_length(kw_v)));
        }
    }

    let computed = spec_duration(spec);
    if !computed.is_finite() {
        err(&mut issues, "E_STRUCTURE", "structure", format!("structure total is not finite (overflow): {}", js_number_str(computed)));
    } else if js_num(Some(&duration)).is_finite() && (js_num(Some(&duration)) - computed).abs() > 0.5 / fps {
        err(&mut issues, "E_DURATION", "format.duration", format!("duration {}s != structure total {}s (opening + N×round + more + flashes + ending)", js_string(Some(&duration)), js_number_str(computed)));
    }

    let allow_remote = matches!(get_path(spec, &["render", "allowRemotePages"]), Some(Value::Bool(true)));
    if allow_remote {
        warn(&mut issues, "W_PAGE_REMOTE", "render.allowRemotePages", "remote pages are enabled; the renderer will navigate any public URL (loopback/private ranges stay hard-blocked)".to_string());
    }
    let mut page_entries: Vec<(String, Option<Value>)> = Vec::new();
    page_entries.push(("opening.page".to_string(), get_path(spec, &["opening", "page"]).cloned()));
    for (i, r) in rounds.iter().enumerate() {
        page_entries.push((format!("rounds[{}].card.page", i), get_path(r, &["card", "page"]).cloned()));
        page_entries.push((format!("rounds[{}].style.page", i), get_path(r, &["style", "page"]).cloned()));
    }
    page_entries.push(("moreCard.page".to_string(), get_path(spec, &["moreCard", "page"]).cloned()));
    page_entries.push(("flash.page".to_string(), get_path(spec, &["flash", "page"]).cloned()));
    page_entries.push(("ending.page".to_string(), get_path(spec, &["ending", "page"]).cloned()));
    for (label, page) in page_entries {
        let page = match page {
            Some(v) if truthy(&v) => v,
            _ => continue,
        };
        let raw = js_string(Some(&page));
        if is_absolute_url(&raw) {
            if !allow_remote {
                err(&mut issues, "E_PAGE_REMOTE", &label, format!("remote page \"{}\" is not allowed; set render.allowRemotePages=true to opt in", raw));
            }
            continue;
        }
        let mut bare = raw.split('?').next().unwrap_or("").split('#').next().unwrap_or("").to_string();
        if let Some(dec) = decode_uri_component(&bare) {
            bare = dec;
        }
        if is_abs_path(&bare) || bare.starts_with('\\') {
            err(&mut issues, "E_PAGE_ABS", &label, format!("absolute page path \"{}\" escapes the project root; use a path relative to the project root", bare));
            continue;
        }
        let segs = split_segments(&bare);
        if segs.contains(&"..") {
            err(&mut issues, "E_PAGE_TRAVERSAL", &label, format!("page path \"{}\" contains \"..\" segments and escapes the project root; use a path relative to the project root", bare));
            continue;
        }
        let last = segs.last().copied().unwrap_or("");
        if !(last.to_lowercase().ends_with(".html") || last.to_lowercase().ends_with(".htm")) {
            err(&mut issues, "E_PAGE_EXT", &label, format!("page \"{}\" is not an .html/.htm file; the renderer cannot open it (pages must be HTML documents inside the project)", bare));
        }
    }

    let assets: Vec<Value> = match get(spec, "assets") {
        Some(Value::Array(a)) => a.clone(),
        _ => Vec::new(),
    };
    for (i, a) in assets.iter().enumerate() {
        let at = format!("assets[{}]", i);
        if !a.is_object() {
            err(&mut issues, "E_ASSET", &at, "asset must be an object".to_string());
            continue;
        }
        let path_v = get(a, "path");
        if path_v.is_none() || path_v.map(|v| v.is_null()).unwrap_or(false) {
            if get(a, "kind").and_then(|v| v.as_str()) == Some("video") {
                err(&mut issues, "E_ASSET_PATH", &format!("{}.path", at), "video assets require a non-empty project-relative path".to_string());
            }
            continue;
        }
        let path_s = match path_v.and_then(|v| v.as_str()) {
            Some(s) if !trim_js(s).is_empty() => s,
            _ => {
                err(&mut issues, "E_ASSET_PATH", &format!("{}.path", at), "asset path must be a non-empty string".to_string());
                continue;
            }
        };
        let bare = path_s.split('?').next().unwrap_or("").split('#').next().unwrap_or("");
        let segments = split_segments(bare);
        if is_absolute_url(bare) {
            err(&mut issues, "E_ASSET_PATH", &format!("{}.path", at), format!("remote asset \"{}\" is not allowed; assets must live inside the project", bare));
        } else if is_abs_path(bare) || bare.starts_with('\\') || segments.contains(&"..") {
            err(&mut issues, "E_ASSET_PATH", &format!("{}.path", at), format!("asset path \"{}\" escapes the project root; use a relative path without \"..\"", bare));
        }
    }

    for (i, r) in rounds.iter().enumerate() {
        let v = match get_path(r, &["style", "video"]) {
            Some(x) if !x.is_null() => x,
            _ => continue,
        };
        if !v.is_object() {
            err(&mut issues, "E_VIDEO_CONFIG", &format!("rounds[{}].style.video", i), "video must be an object".to_string());
            continue;
        }
        let asset_id = match get(v, "assetId").and_then(|x| x.as_str()) {
            Some(s) if !trim_js(s).is_empty() => s.to_string(),
            _ => {
                err(&mut issues, "E_VIDEO_CONFIG", &format!("rounds[{}].style.video.assetId", i), "assetId is required".to_string());
                continue;
            }
        };
        let asset = assets.iter().find(|a| get(a, "id").and_then(|x| x.as_str()) == Some(asset_id.as_str()));
        match asset {
            None => err(&mut issues, "E_VIDEO_ASSET", &format!("rounds[{}].style.video.assetId", i), format!("unknown video asset \"{}\"", asset_id)),
            Some(a) => {
                if get(a, "kind").and_then(|x| x.as_str()) != Some("video") {
                    err(&mut issues, "E_VIDEO_ASSET", &format!("rounds[{}].style.video.assetId", i), format!("asset \"{}\" must have kind \"video\"", asset_id));
                } else {
                    let p_ok = get(a, "path").and_then(|x| x.as_str()).map(|s| !trim_js(s).is_empty()).unwrap_or(false);
                    if !p_ok {
                        err(&mut issues, "E_VIDEO_ASSET", &format!("rounds[{}].style.video.assetId", i), format!("video asset \"{}\" must have a non-empty path", asset_id));
                    }
                }
            }
        }
        if let Some(x) = get(v, "start") {
            if !x.is_null() {
                let n = js_num(Some(x));
                if !(n.is_finite() && n >= 0.0) {
                    err(&mut issues, "E_VIDEO_CONFIG", &format!("rounds[{}].style.video.start", i), "start must be finite >= 0".to_string());
                }
            }
        }
        if let Some(x) = get(v, "speed") {
            if !x.is_null() {
                let n = js_num(Some(x));
                if !(n.is_finite() && n > 0.0) {
                    err(&mut issues, "E_VIDEO_CONFIG", &format!("rounds[{}].style.video.speed", i), "speed must be finite > 0".to_string());
                }
            }
        }
        if let Some(x) = get(v, "opacity") {
            if !x.is_null() {
                let n = js_num(Some(x));
                if !(n.is_finite() && (0.0..=1.0).contains(&n)) {
                    err(&mut issues, "E_VIDEO_CONFIG", &format!("rounds[{}].style.video.opacity", i), "opacity must be in [0,1]".to_string());
                }
            }
        }
        if let Some(fit) = get(v, "fit") {
            if !fit.is_null() && !matches!(fit.as_str(), Some("cover" | "contain" | "stretch")) {
                err(&mut issues, "E_VIDEO_CONFIG", &format!("rounds[{}].style.video.fit", i), "fit must be cover|contain|stretch".to_string());
            }
        }
        if let Some(blend) = get(v, "blend") {
            if !blend.is_null() && !matches!(blend.as_str(), Some("normal" | "multiply" | "screen" | "overlay" | "soft-light")) {
                err(&mut issues, "E_VIDEO_CONFIG", &format!("rounds[{}].style.video.blend", i), "blend must be normal|multiply|screen|overlay|soft-light".to_string());
            }
        }
    }

    let theme = get_path(spec, &["look", "theme"]);
    if !truthy_opt(theme) {
        err(&mut issues, "E_THEME", "look.theme", "theme id is required".to_string());
    } else {
        let t = js_string(theme);
        if !THEME_IDS.contains(&t.as_str()) {
            err(&mut issues, "E_THEME_UNKNOWN", "look.theme", format!("unknown theme \"{}\"; known: {}", t, THEME_IDS.join(", ")));
        }
    }
    if let Some(m) = get_path(spec, &["look", "motion"]) {
        if !m.is_null() && !matches!(m, Value::String(s) if MOTION_LEVELS.contains(&s.as_str())) {
            err(&mut issues, "E_MOTION", "look.motion", format!("motion must be one of {}, got {}", MOTION_LEVELS.join("|"), js_string(Some(m))));
        }
    }
    if let Some(a) = get_path(spec, &["look", "accentOverride"]) {
        if !a.is_null() {
            let bad = if let Some(s) = a.as_str() {
                !is_hex_str(s)
            } else {
                !["accent", "accentInk", "accentSoft"].iter().any(|k| is_hex_value(get(a, k)))
            };
            if bad {
                err(&mut issues, "E_ACCENT", "look.accentOverride", "accentOverride must be #hex or {accent,accentInk,accentSoft}".to_string());
            }
        }
    }
    if let Some(filters) = get_path(spec, &["look", "filters"]) {
        if !filters.is_null() {
            let fs_copy = filters.clone();
            for issue in validate_filter_stack(Some(&fs_copy)) {
                err(&mut issues, &issue.code, issue.path.as_deref().unwrap_or("look.filters"), issue.message);
            }
            let normalized = normalize_filter_stack(Some(&fs_copy));
            if let Some(look) = spec.as_object_mut().and_then(|m| m.get_mut("look")).and_then(|l| l.as_object_mut()) {
                look.insert("filters".to_string(), Value::Array(normalized));
            }
        }
    }
    if !(js_num(get_path(spec, &["audio", "bpm"])) > 0.0) {
        err(&mut issues, "E_BPM", "audio.bpm", "bpm must be > 0".to_string());
    }
    if let Some(mood) = get_path(spec, &["audio", "mood"]) {
        if truthy(mood) {
            let m = js_string(Some(mood));
            if !MOODS.contains(&m.as_str()) {
                err(&mut issues, "E_MOOD", "audio.mood", format!("mood must be one of {}", MOODS.join("|")));
            }
        }
    }
    if let Some(vo) = get_path(spec, &["audio", "vo"]) {
        if !vo.is_null() {
            if !vo.is_array() {
                err(&mut issues, "E_VO_TYPE", "audio.vo", "must be an array of {text,start,duration}".to_string());
            } else {
                let arr = vo.as_array().unwrap();
                for (i, v) in arr.iter().enumerate() {
                    if !v.is_object() {
                        err(&mut issues, "E_VO_ENTRY", &format!("audio.vo[{}]", i), "entry must be an object".to_string());
                        continue;
                    }
                    let text_ok = get(v, "text").and_then(|t| t.as_str()).map(|s| !trim_js(s).is_empty()).unwrap_or(false);
                    if !text_ok {
                        err(&mut issues, "E_VO_ENTRY", &format!("audio.vo[{}].text", i), "needs a non-empty text".to_string());
                    }
                    let st = js_num(get(v, "start"));
                    let du = js_num(get(v, "duration"));
                    if !st.is_finite() || st < 0.0 {
                        err(&mut issues, "E_VO_ENTRY", &format!("audio.vo[{}].start", i), format!("start must be finite >= 0, got {}", js_string(get(v, "start"))));
                    }
                    if let Some(d) = get(v, "duration") {
                        if !d.is_null() && !(du.is_finite() && du > 0.0) {
                            err(&mut issues, "E_VO_ENTRY", &format!("audio.vo[{}].duration", i), format!("duration must be finite > 0, got {}", js_string(Some(d))));
                        }
                    }
                    if let Some(words) = get(v, "words") {
                        if !words.is_null() {
                            if !words.is_array() {
                                err(&mut issues, "E_VO_WORDS", &format!("audio.vo[{}].words", i), "must be an array of {w,t0,t1}".to_string());
                            } else {
                                let warr = words.as_array().unwrap();
                                for (j, wd) in warr.iter().enumerate() {
                                    let ok = get(wd, "w").and_then(|x| x.as_str()).is_some()
                                        && js_num(get(wd, "t0")).is_finite()
                                        && js_num(get(wd, "t1")).is_finite()
                                        && js_num(get(wd, "t1")) >= js_num(get(wd, "t0"));
                                    if !ok {
                                        err(&mut issues, "E_VO_WORDS", &format!("audio.vo[{}].words[{}]", i, j), "each word needs {w:string, t0<=t1 finite}".to_string());
                                    }
                                }
                                if !warr.is_empty() && get(v, "duration").map(|d| !d.is_null()).unwrap_or(false) {
                                    let span = js_num(get(warr.last().unwrap(), "t1")) - js_num(get(&warr[0], "t0"));
                                    if (span - du).abs() > 0.6 {
                                        warn(&mut issues, "W_VO_WORDS_DRIFT", &format!("audio.vo[{}].words", i), format!("词跨度 {}s 与行时长 {}s 偏差 >0.6s——字幕可能读不完或拖尾", to_fixed(span, 2), js_string(get(v, "duration"))));
                                    }
                                }
                            }
                        }
                    }
                    if st > 600.0 {
                        warn(&mut issues, "W_VO_LONG", &format!("audio.vo[{}].start", i), format!("start={}s 超出常规片长（{}s）——确认是刻意的", js_string(get(v, "start")), js_number_str(spec_duration(spec))));
                    }
                }
            }
        }
    }

    if let Some(audio_cfg) = get(spec, "audio") {
        if let Some(bgm) = get(audio_cfg, "bgm") {
            if !bgm.is_null() {
                if !bgm.is_object() {
                    err(&mut issues, "E_SPEC", "audio.bgm", "must be an object".to_string());
                } else {
                    if !truthy_opt(get(bgm, "assetId")) && !truthy_opt(get(bgm, "path")) {
                        err(&mut issues, "E_SPEC", "audio.bgm", "assetId or path is required".to_string());
                    }
                    if let Some(aid) = get(bgm, "assetId") {
                        if truthy(aid) {
                            let aid_s = js_string(Some(aid));
                            let asset = assets.iter().find(|a| get(a, "id").map(|x| js_string(Some(x))) == Some(aid_s.clone()));
                            match asset {
                                None => err(&mut issues, "E_SPEC", "audio.bgm.assetId", format!("unknown audio asset \"{}\"", aid_s)),
                                Some(a) => {
                                    if get(a, "kind").and_then(|x| x.as_str()) != Some("audio") {
                                        err(&mut issues, "E_SPEC", "audio.bgm.assetId", format!("asset \"{}\" must have kind \"audio\"", aid_s));
                                    }
                                }
                            }
                        }
                    }
                    if let Some(p) = get(bgm, "path") {
                        if truthy(p) {
                            let ok = p.as_str().map(|s| !is_abs_path(s) && !is_absolute_url(s)).unwrap_or(false);
                            if !ok {
                                err(&mut issues, "E_SPEC", "audio.bgm.path", "must be a project-relative path".to_string());
                            }
                        }
                    }
                    if let Some(g) = get(bgm, "gain") {
                        if !g.is_null() {
                            let n = js_num(Some(g));
                            if !(n.is_finite() && (0.0..=2.0).contains(&n)) {
                                err(&mut issues, "E_SPEC", "audio.bgm.gain", "must be finite in [0,2]".to_string());
                            }
                        }
                    }
                    if let Some(o) = get(bgm, "offset") {
                        if !o.is_null() {
                            let n = js_num(Some(o));
                            if !(n.is_finite() && n >= 0.0) {
                                err(&mut issues, "E_SPEC", "audio.bgm.offset", "must be finite >= 0".to_string());
                            }
                        }
                    }
                    if let Some(l) = get(bgm, "loop") {
                        if !l.is_null() && !matches!(l, Value::Bool(_)) {
                            err(&mut issues, "E_SPEC", "audio.bgm.loop", "must be boolean".to_string());
                        }
                    }
                }
            }
        }
        if let Some(beats) = get(audio_cfg, "beats") {
            if !beats.is_null() {
                if !beats.is_object() {
                    err(&mut issues, "E_SPEC", "audio.beats", "must be an object".to_string());
                } else {
                    let bpm = js_num(get(beats, "bpm"));
                    if !(bpm.is_finite() && bpm > 0.0) {
                        err(&mut issues, "E_SPEC", "audio.beats.bpm", "must be finite > 0".to_string());
                    }
                    if !js_num(get(beats, "offset")).is_finite() {
                        err(&mut issues, "E_SPEC", "audio.beats.offset", "must be finite".to_string());
                    }
                    let subdiv = js_num(get(beats, "subdiv"));
                    if !is_integer_num(subdiv) || ![1.0, 2.0, 4.0, 8.0].contains(&subdiv) {
                        err(&mut issues, "E_SPEC", "audio.beats.subdiv", "must be one of 1|2|4|8".to_string());
                    }
                    let conf = js_num(get(beats, "confidence"));
                    if !(conf.is_finite() && (0.0..=1.0).contains(&conf)) {
                        err(&mut issues, "E_SPEC", "audio.beats.confidence", "must be finite in [0,1]".to_string());
                    }
                    let av_ok = get(beats, "analyzerVersion").and_then(|v| v.as_str()).map(|s| !trim_js(s).is_empty()).unwrap_or(false);
                    if !av_ok {
                        err(&mut issues, "E_SPEC", "audio.beats.analyzerVersion", "must be a non-empty string".to_string());
                    }
                    if let Some(ss) = get(beats, "sourceSha256") {
                        if !ss.is_null() {
                            let s = js_string(Some(ss));
                            let ok = s.len() == 64 && s.chars().all(|c| c.is_ascii_digit() || ('a'..='f').contains(&c));
                            if !ok {
                                err(&mut issues, "E_SPEC", "audio.beats.sourceSha256", "must be a lowercase sha256".to_string());
                            }
                        }
                    }
                    if let Some(bs) = get(beats, "beats") {
                        if !bs.is_null() {
                            let ok = bs.as_array().map(|a| a.iter().all(|t| js_num(Some(t)).is_finite() && js_num(Some(t)) >= 0.0)).unwrap_or(false);
                            if !ok {
                                err(&mut issues, "E_SPEC", "audio.beats.beats", "must be an array of finite times >= 0".to_string());
                            }
                        }
                    }
                }
            }
        }
        if let Some(master) = get(audio_cfg, "master") {
            if !master.is_null() {
                if !master.is_object() {
                    err(&mut issues, "E_SPEC", "audio.master", "must be an object".to_string());
                } else {
                    let checks: [(&str, fn(f64) -> bool, &str); 3] = [
                        ("targetLufs", |n| (-24.0..=-8.0).contains(&n), "must be finite in [-24,-8]"),
                        ("truePeakCeiling", |n| (-6.0..=-0.1).contains(&n), "must be finite in [-6,-0.1]"),
                        ("lra", |n| n > 0.0 && n <= 20.0, "must be finite in (0,20]"),
                    ];
                    for (key, pred, msg) in checks {
                        if let Some(x) = get(master, key) {
                            if !x.is_null() {
                                let n = js_num(Some(x));
                                if !(n.is_finite() && pred(n)) {
                                    err(&mut issues, "E_SPEC", &format!("audio.master.{}", key), msg.to_string());
                                }
                            }
                        }
                    }
                    if let Some(prof) = get(master, "profile") {
                        if !prof.is_null() && !matches!(prof.as_str(), Some("cvs" | "youtube" | "douyin" | "bilibili" | "podcast" | "custom")) {
                            err(&mut issues, "E_SPEC", "audio.master.profile", "unknown master profile".to_string());
                        }
                    }
                }
            }
        }
        if let Some(duck) = get(audio_cfg, "duck") {
            if !duck.is_null() {
                if !duck.is_object() {
                    err(&mut issues, "E_SPEC", "audio.duck", "must be an object".to_string());
                } else {
                    let checks: [(&str, fn(f64) -> bool, &str); 3] = [
                        ("depth", |n| (0.0..=12.0).contains(&n), "must be finite in [0,12]"),
                        ("attack", |n| (0.005..=0.1).contains(&n), "must be finite in [0.005,0.1]"),
                        ("release", |n| (0.05..=1.0).contains(&n), "must be finite in [0.05,1]"),
                    ];
                    for (key, pred, msg) in checks {
                        if let Some(x) = get(duck, key) {
                            if !x.is_null() {
                                let n = js_num(Some(x));
                                if !(n.is_finite() && pred(n)) {
                                    err(&mut issues, "E_SPEC", &format!("audio.duck.{}", key), msg.to_string());
                                }
                            }
                        }
                    }
                    let src_ok = matches!(get(duck, "source").and_then(|v| v.as_str()), Some("vo" | "words"));
                    if !src_ok {
                        err(&mut issues, "E_SPEC", "audio.duck.source", "must be vo|words".to_string());
                    }
                }
            }
        }
    }

    if let Some(prof) = get_path(spec, &["render", "profile"]) {
        if !prof.is_null() && !matches!(prof, Value::String(s) if s == "legacy" || s == "premium") {
            err(&mut issues, "E_PROFILE", "render.profile", format!("profile must be one of legacy|premium, got {}", crate::jsjson::stringify(prof)));
        }
    }
    if render_profile(spec) == "premium" {
        let mut all_blocks: Vec<(String, Option<Value>)> = vec![
            ("opening.params.premium".to_string(), get_path(spec, &["opening", "params", "premium"]).cloned()),
            ("moreCard.params.premium".to_string(), get_path(spec, &["moreCard", "params", "premium"]).cloned()),
            ("ending.params.premium".to_string(), get_path(spec, &["ending", "params", "premium"]).cloned()),
            ("flash.params.premium".to_string(), get_path(spec, &["flash", "params", "premium"]).cloned()),
        ];
        for (i, r) in rounds.iter().enumerate() {
            all_blocks.push((format!("rounds[{}].card.params.premium", i), get_path(r, &["card", "params", "premium"]).cloned()));
            all_blocks.push((format!("rounds[{}].style.params.premium", i), get_path(r, &["style", "params", "premium"]).cloned()));
        }
        for (at, config) in all_blocks {
            if let Some(cfg) = config {
                issues.extend(crate::premium::validate_premium_config(&cfg, &at));
            }
        }
    }

    if let Some(preset) = get_path(spec, &["render", "preset"]) {
        if truthy(preset) {
            let p = js_string(Some(preset));
            if !PRESETS.contains(&p.as_str()) {
                err(&mut issues, "E_PRESET", "render.preset", format!("preset must be one of {}", PRESETS.join("|")));
            }
        }
    }
    if let Some(conc) = get_path(spec, &["render", "concurrency"]) {
        if !conc.is_null() {
            let n = js_num(Some(conc));
            if !(is_integer_num(n) && (1.0..=16.0).contains(&n)) {
                err(&mut issues, "E_CONCURRENCY", "render.concurrency", "concurrency must be an integer 1..16".to_string());
            }
        }
    }
    if let Some(t) = get_path(spec, &["render", "transition"]) {
        if !is_transition_off(Some(t)) && !is_transition(Some(t)) {
            err(&mut issues, "E_TRANSITION", "render.transition", format!("unknown transition \"{}\"; see templates/transitions.mjs TRANSITIONS", js_string(Some(t))));
        }
    }
    if let Some(td) = get_path(spec, &["render", "transitionDuration"]) {
        if !td.is_null() {
            let n = js_num(Some(td));
            if !n.is_finite() || n <= 0.0 || n > 2.0 {
                err(&mut issues, "E_TRANSITION_DURATION", "render.transitionDuration", "transitionDuration must be in (0, 2] seconds".to_string());
            }
        }
    }
    if let Some(mb) = get_path(spec, &["render", "motionBlur"]) {
        if !mb.is_null() && !is_motion_blur_off(Some(mb)) && !matches!(mb.as_str(), Some("weak" | "normal" | "strong")) {
            err(&mut issues, "E_MOTION_BLUR", "render.motionBlur", format!("motionBlur must be weak|normal|strong|off|false, got {}", crate::jsjson::stringify(mb)));
        }
    }
    if let Some(out_dir) = get_path(spec, &["render", "outDir"]) {
        if !out_dir.is_null() {
            let raw_out = js_string(Some(out_dir));
            let segments = split_segments(&raw_out);
            let drive_relative = raw_out.starts_with('\\');
            let control = has_control(&raw_out);
            if is_abs_path(&raw_out) || drive_relative || segments.contains(&"..") || control {
                err(&mut issues, "E_OUTDIR", "render.outDir", format!("outDir \"{}\" escapes the project root or is invalid; use a relative path without \"..\", a leading separator, or control characters", raw_out));
            }
        }
    }

    validate_script_checks(spec, authored_by, &mut issues);

    let brand_raw = get_path(spec, &["meta", "brand"]);
    let brand = trim_js(&match brand_raw {
        None | Some(Value::Null) => String::new(),
        Some(v) => js_string(Some(v)),
    })
    .to_string();
    let title_raw = {
        let t = get_path(spec, &["meta", "title"]);
        if truthy_opt(t) {
            t.cloned().unwrap_or(Value::Null)
        } else {
            let ot = get_path(spec, &["opening", "title"]);
            if truthy_opt(ot) {
                ot.cloned().unwrap_or(Value::Null)
            } else {
                get_path(spec, &["meta", "name"]).cloned().unwrap_or(Value::Null)
            }
        }
    };
    let title = trim_js(&match &title_raw {
        Value::Null => String::new(),
        v => js_string(Some(v)),
    })
    .to_string();
    let meta_name = trim_js(&js_string(get_path(spec, &["meta", "name"]))).to_string();
    if brand.is_empty() {
        err(&mut issues, "E_BRAND_MISSING", "meta.brand", "meta.brand is empty; set the brand name or run `cvs brand apply <kit>`".to_string());
    } else if brand == "{{BRAND}}" {
        err(&mut issues, "E_BRAND_PLACEHOLDER", "meta.brand", "brand is still the {{BRAND}} placeholder; set meta.brand (or meta.name) before building".to_string());
    } else if brand == title || brand == meta_name {
        warn(&mut issues, "W_BRAND_FALLBACK", "meta.brand", format!("brand \"{}\" equals the project title/name — this is the cvs-new fallback, not a real brand; edit meta.brand (or run `cvs brand apply`) before delivery", brand));
    }
    if title.is_empty() || title == "untitled" || title == "segment" {
        err(&mut issues, "E_TITLE_MISSING", "meta.title", "film has no title; set meta.title (or a real meta.name) — the opening/ending pages render it".to_string());
    } else if title.chars().count() > 24 {
        warn(&mut issues, "W_TITLE_LEN", "meta.title", format!("title is {} chars (recommended <= 24)", title.chars().count()));
    }
    if let Some(d) = get_path(spec, &["meta", "description"]) {
        if !d.is_null() && !matches!(d, Value::String(_)) {
            err(&mut issues, "E_DESCRIPTION", "meta.description", "description must be a string".to_string());
        }
    }
    if meta_name.is_empty() {
        warn(&mut issues, "W_NAME", "meta.name", "meta.name is empty".to_string());
    }
    issues
}

fn safe_id(s: &str) -> bool {
    let b = s.as_bytes();
    if b.is_empty() || b.len() > 64 {
        return false;
    }
    if !b[0].is_ascii_alphanumeric() {
        return false;
    }
    b.iter().all(|c| c.is_ascii_alphanumeric() || *c == b'_' || *c == b'-')
}

fn js_typeof(v: &Value) -> &'static str {
    match v {
        Value::Null => "object",
        Value::Bool(_) => "boolean",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        Value::Array(_) | Value::Object(_) => "object",
    }
}

pub fn validate_script_checks(spec: &Value, authored_by: &str, issues: &mut Vec<Issue>) {
    if authored_by != "script" {
        return;
    }
    let script = match get(spec, "script") {
        Some(Value::Array(a)) => a.clone(),
        _ => return,
    };
    let mut blocks = script.clone();
    blocks.sort_by(|a, b| {
        let ta = get_path(a, &["t"]).and_then(|t| t.as_array()).and_then(|t| t.first()).map(|v| js_num(Some(v))).unwrap_or(0.0);
        let tb = get_path(b, &["t"]).and_then(|t| t.as_array()).and_then(|t| t.first()).map(|v| js_num(Some(v))).unwrap_or(0.0);
        ta.partial_cmp(&tb).unwrap_or(std::cmp::Ordering::Equal)
    });
    let fps = js_num(get_path(spec, &["format", "fps"]));
    let computed = spec_duration(spec);
    let mut cursor = 0.0f64;
    for (i, b) in blocks.iter().enumerate() {
        let t = get(b, "t").and_then(|v| v.as_array());
        if t.map(|a| a.len() == 2).unwrap_or(false) == false {
            err(issues, "E_SCRIPT_T", &format!("script[{}].t", i), "t must be [start,end]".to_string());
            continue;
        }
        let a = t.unwrap();
        let s = js_num(Some(&a[0]));
        let e = js_num(Some(&a[1]));
        if !(e > s) {
            err(issues, "E_SCRIPT_T", &format!("script[{}].t", i), format!("end must be > start ({}..{})", js_number_str(s), js_number_str(e)));
        }
        if (s - cursor).abs() > 1e-6 {
            err(issues, "E_SCRIPT_GAP", &format!("script[{}].t", i), format!("gap/overlap at {}s, expected {}s", js_number_str(s), js_number_str(cursor)));
        }
        cursor = e;
    }
    if (cursor - computed).abs() > 0.5 / fps {
        err(issues, "E_SCRIPT_COVER", "script", format!("script ends at {}s but structure totals {}s", js_number_str(cursor), js_number_str(computed)));
    }
    if let Some(o) = get_path(spec, &["meta", "orphanCards"]) {
        if truthy(o) {
            warn(issues, "W_ORPHAN_CARD", "script", format!("{} card block(s) not followed by a scene; ignored", js_string(Some(o))));
        }
    }
}

fn is_motion_level_val(v: &Value) -> bool {
    match v {
        Value::String(s) => MOTION_LEVELS.contains(&s.as_str()),
        _ => false,
    }
}

pub fn spec_to_timeline(spec: &Value, root: Option<&str>, out_dir: Option<&str>) -> Value {
    let motion = match get_path(spec, &["look", "motion"]) {
        Some(v) if is_motion_level_val(v) => js_string(Some(v)),
        _ => derive_motion_profile(get_path(spec, &["look", "style"]), get_path(spec, &["meta", "kind"])),
    };
    let accent = normalize_accent_override(get_path(spec, &["look", "accentOverride"]));
    let out_dir_val = if let Some(od) = out_dir {
        od.to_string()
    } else {
        match get_path(spec, &["render", "outDir"]) {
            Some(v) if truthy(v) => js_string(Some(v)),
            _ => "out".to_string(),
        }
    };
    let pick_truthy = |a: Option<&Value>, b: Option<&Value>, c: Option<&Value>| -> String {
        if truthy_opt(a) {
            js_string(a)
        } else if truthy_opt(b) {
            js_string(b)
        } else if truthy_opt(c) {
            js_string(c)
        } else {
            String::new()
        }
    };
    let copy_title = trim_js(&pick_truthy(
        get_path(spec, &["meta", "title"]),
        get_path(spec, &["opening", "title"]),
        get_path(spec, &["meta", "name"]),
    ))
    .to_string();
    let copy_sub = trim_js(&pick_truthy(get_path(spec, &["opening", "sub"]), get_path(spec, &["meta", "description"]), None)).to_string();
    let copy_cta = trim_js(&match get_path(spec, &["meta", "cta"]) {
        Some(v) if truthy(v) => js_string(Some(v)),
        _ => String::new(),
    })
    .to_string();
    let description = trim_js(&match get_path(spec, &["meta", "description"]) {
        Some(v) if truthy(v) => js_string(Some(v)),
        _ => String::new(),
    })
    .to_string();

    let mut meta = Map::new();
    meta.insert("title".to_string(), get_path(spec, &["meta", "name"]).cloned().unwrap_or(Value::Null));
    meta.insert("brand".to_string(), get_path(spec, &["meta", "brand"]).cloned().unwrap_or(Value::Null));
    meta.insert("theme".to_string(), get_path(spec, &["look", "theme"]).cloned().unwrap_or(Value::Null));
    meta.insert("accent".to_string(), accent);
    meta.insert("motion".to_string(), str_value(motion));
    meta.insert("bpm".to_string(), get_path(spec, &["audio", "bpm"]).cloned().unwrap_or(Value::Null));
    meta.insert("fps".to_string(), get_path(spec, &["format", "fps"]).cloned().unwrap_or(Value::Null));
    meta.insert("width".to_string(), get_path(spec, &["format", "width"]).cloned().unwrap_or(Value::Null));
    meta.insert("height".to_string(), get_path(spec, &["format", "height"]).cloned().unwrap_or(Value::Null));
    meta.insert("outDir".to_string(), str_value(out_dir_val));
    meta.insert("specMode".to_string(), Value::Bool(true));
    meta.insert("copyTitle".to_string(), str_value(copy_title));
    meta.insert("copySub".to_string(), str_value(copy_sub));
    meta.insert("copyCta".to_string(), str_value(copy_cta));
    meta.insert("description".to_string(), str_value(description));
    if let Some(v) = get_path(spec, &["meta", "brandKit", "logo", "path"]) {
        if truthy(v) {
            meta.insert("logo".to_string(), v.clone());
        }
    }
    if let Some(v) = get_path(spec, &["meta", "brandKit", "fonts", "heading"]) {
        if truthy(v) {
            meta.insert("brandFont".to_string(), v.clone());
        }
    }
    if let Some(t) = get_path(spec, &["render", "transition"]) {
        if is_transition(Some(t)) {
            if let Ok(Some(nt)) = normalize_transition(Some(t), get_path(spec, &["render", "transitionDuration"])) {
                meta.insert("transition".to_string(), nt);
            }
        }
    }
    if let Some(r) = root {
        meta.insert("root".to_string(), str_value(r));
    }

    let rounds: Vec<Value> = match get(spec, "rounds") {
        Some(Value::Array(a)) => a
            .iter()
            .map(|r| {
                let id = get(r, "id").cloned().unwrap_or(Value::Null);
                let name = get(r, "name").cloned().unwrap_or(Value::Null);
                let card = get(r, "card").cloned().unwrap_or_else(|| obj(vec![]));
                let style_in = get(r, "style").cloned().unwrap_or_else(|| obj(vec![]));
                let mut style = style_in.as_object().cloned().unwrap_or_default();
                let page = get(r, "style").and_then(|s| get(s, "page")).cloned().unwrap_or(Value::Null);
                let recipe = get(r, "style").and_then(|s| get(s, "recipe")).cloned().unwrap_or(Value::Null);
                let params = if truthy(&recipe) {
                    obj(vec![("recipe", recipe)])
                } else {
                    obj(vec![])
                };
                let page_q = timeline_query(&js_string(Some(&page)), &params);
                style.insert("page".to_string(), str_value(page_q));
                obj(vec![("id", id), ("name", name), ("card", card), ("style", Value::Object(style))])
            })
            .collect(),
        _ => Vec::new(),
    };

    obj(vec![
        ("version", num_value(1.0)),
        ("meta", Value::Object(meta)),
        ("audio", get(spec, "audio").cloned().unwrap_or(Value::Null)),
        ("structure", get(spec, "structure").cloned().unwrap_or(Value::Null)),
        ("opening", get(spec, "opening").cloned().unwrap_or(Value::Null)),
        ("rounds", Value::Array(rounds)),
        ("moreCard", get(spec, "moreCard").cloned().unwrap_or(Value::Null)),
        ("flash", get(spec, "flash").cloned().unwrap_or(Value::Null)),
        ("ending", get(spec, "ending").cloned().unwrap_or(Value::Null)),
    ])
}

/// timeline-core.mjs query(page, params)
pub fn timeline_query(page: &str, params: &Value) -> String {
    let parts: Vec<&str> = page.split('?').collect();
    let p = parts.first().copied().unwrap_or("");
    let q = parts.get(1).copied().unwrap_or("");
    let mut sp = UrlSearchParams::parse(q);
    if let Some(m) = params.as_object() {
        for (k, v) in m {
            if v.is_null() {
                continue;
            }
            if let Value::String(s) = v {
                if s.is_empty() {
                    continue;
                }
            }
            sp.set(k, &js_string(Some(v)));
        }
    }
    let s = sp.to_string();
    if s.is_empty() {
        p.to_string()
    } else {
        format!("{}?{}", p, s)
    }
}
