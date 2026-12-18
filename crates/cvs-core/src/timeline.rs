//! timeline-core.mjs equivalent: validateComposition, buildPlan, shiftSegments,
//! resolveBeatGrid, query helpers.

use crate::jsval::{
    cmp_js_strings, get, get_opt, get_path, js_num, js_string, num_value, obj, round_i64, spread_into,
    str_value, trim_js, truthy, truthy_opt,
};
use crate::pathutil::join_posix;
use crate::spec::{
    default_page, flash_durations, has_duration_overrides, has_per_segment_contract,
    merge_timeline_structure, resolve_flash_each, timeline_query, timeline_default_structure,
    SPEC_VERSION,
};
use crate::transitions::{normalize_transition_out, TransitionError};
use serde_json::{Map, Value};

#[derive(Debug, Clone)]
pub struct PlanError {
    pub code: Option<String>,
    pub message: String,
    pub issues: Vec<crate::Issue>,
}

impl PlanError {
    pub fn msg(message: impl Into<String>) -> Self {
        Self { code: None, message: message.into(), issues: Vec::new() }
    }
    pub fn with_code(code: &str, message: impl Into<String>) -> Self {
        Self { code: Some(code.to_string()), message: message.into(), issues: Vec::new() }
    }
}

impl From<TransitionError> for PlanError {
    fn from(e: TransitionError) -> Self {
        Self::with_code(e.code, e.message)
    }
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

fn is_url_like(s: &str) -> bool {
    // /^[a-z][a-z0-9+.\-]*:\/\//i
    let b = s.as_bytes();
    if b.is_empty() || !b[0].is_ascii_alphabetic() {
        return false;
    }
    let mut i = 1usize;
    while i < b.len() && (b[i].is_ascii_alphanumeric() || b[i] == b'+' || b[i] == b'.' || b[i] == b'-') {
        i += 1;
    }
    s[i..].starts_with("://")
}

fn assert_local_page(errors: &mut Vec<String>, raw: &Value, label: &str) {
    let raw_s = js_string(Some(raw));
    let mut forms = vec![raw_s.clone()];
    if let Some(dec) = decode_uri_component(&raw_s) {
        forms.push(dec);
    }
    for f in forms {
        let bare = f.split('?').next().unwrap_or("").split('#').next().unwrap_or("");
        if bare.is_empty() {
            errors.push(format!("{} missing page", label));
            return;
        }
        if is_url_like(&f) {
            errors.push(format!("{} must be a local page, not a URL: {}", label, f));
            return;
        }
        let b = bare.as_bytes();
        let starts_sep = b.first() == Some(&b'/') || b.first() == Some(&b'\\');
        let drive = b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && (b[2] == b'/' || b[2] == b'\\');
        if starts_sep || drive {
            errors.push(format!("{} must be relative to project root: {}", label, bare));
            return;
        }
        if split_segments(bare).iter().any(|s| *s == "..") {
            errors.push(format!("{} must not contain \"..\": {}", label, bare));
            return;
        }
        let lower = bare.to_lowercase();
        if !(lower.ends_with(".html") || lower.ends_with(".htm")) {
            errors.push(format!("{} must be an .html page: {}", label, bare));
            return;
        }
    }
}

fn safe_id(s: &str) -> bool {
    let b = s.as_bytes();
    if b.is_empty() || b.len() > 64 || !b[0].is_ascii_alphanumeric() {
        return false;
    }
    b.iter().all(|c| c.is_ascii_alphanumeric() || *c == b'_' || *c == b'-')
}

fn validate_duration_override(errors: &mut Vec<String>, block: &Value, label: &str) {
    if !matches!(block, Value::Object(m) if m.contains_key("duration")) {
        return;
    }
    let duration = js_num(get(block, "duration"));
    if !duration.is_finite() || duration <= 0.0 || duration > 600.0 {
        errors.push(format!("[E_SEGMENT_DURATION] {}.duration must be finite in (0, 600] seconds, got {}", label, js_string(get(block, "duration"))));
    }
}

fn validate_transition_out(errors: &mut Vec<String>, raw: Option<&Value>, label: &str, ending: bool) {
    let raw = match raw {
        None => return,
        Some(v) => v,
    };
    if ending {
        errors.push(format!("[E_TRANSITION_OUT] {}.transitionOut is not allowed on the ending segment", label));
        return;
    }
    if !raw.is_object() {
        errors.push(format!("[E_TRANSITION_OUT] {}.transitionOut must be an object {{name,duration}}", label));
        return;
    }
    let m = raw.as_object().unwrap();
    for key in m.keys() {
        if key != "name" && key != "duration" {
            errors.push(format!("[E_TRANSITION_OUT] {}.transitionOut has unknown field \"{}\"", label, key));
        }
    }
    if !crate::transitions::is_transition(m.get("name")) {
        errors.push(format!("[E_TRANSITION] {}.transitionOut.name \"{}\" is not a registered transition", label, js_string(m.get("name"))));
    }
    let duration = js_num(m.get("duration"));
    if !duration.is_finite() || duration <= 0.0 || duration > 2.0 {
        errors.push(format!("[E_TRANSITION_DURATION] {}.transitionOut.duration must be in (0, 2] seconds, got {}", label, js_string(m.get("duration"))));
    }
}

#[derive(Debug, Clone)]
pub struct BeatGrid {
    pub bpm: f64,
    pub offset: f64,
    pub subdiv: f64,
    pub beats: Vec<f64>,
    pub source: &'static str,
    pub confidence: f64,
    pub analyzer_version: String,
    pub source_sha256: String,
}

pub fn resolve_beat_grid(input: &Value, expected_source_sha256: Option<&str>) -> Result<BeatGrid, String> {
    let audio = match get(input, "audio") {
        Some(v) if v.is_object() => v.clone(),
        _ => get_path(input, &["meta", "audio"]).cloned().unwrap_or_else(|| obj(vec![])),
    };
    let raw_opt = match get(&audio, "beats") {
        Some(v) if !v.is_null() => Some(v),
        _ => match get_path(input, &["meta", "beats"]) {
            Some(v) if !v.is_null() => Some(v),
            _ => None,
        },
    };
    let fallback_bpm = match get(&audio, "bpm") {
        Some(v) if !v.is_null() => js_num(Some(v)),
        _ => match get_path(input, &["meta", "bpm"]) {
            Some(v) if !v.is_null() => js_num(Some(v)),
            _ => 120.0,
        },
    };
    let raw = match raw_opt {
        None => {
            return Ok(BeatGrid {
                bpm: fallback_bpm,
                offset: 0.0,
                subdiv: 2.0,
                beats: Vec::new(),
                source: "legacy",
                confidence: 0.0,
                analyzer_version: String::new(),
                source_sha256: String::new(),
            })
        }
        Some(v) => v,
    };
    let fail = |field: &str, msg: &str| -> String { format!("audio.beats.{} {}", field, msg) };
    if !raw.is_object() {
        return Err(fail("", "must be an object"));
    }
    let m = raw.as_object().unwrap();
    let bpm = js_num(m.get("bpm"));
    if !bpm.is_finite() || bpm < 30.0 || bpm > 300.0 {
        return Err(fail("bpm", "must be in 30..300"));
    }
    let offset = js_num(m.get("offset"));
    if !offset.is_finite() || offset < 0.0 {
        return Err(fail("offset", "must be a finite non-negative number"));
    }
    let subdiv = js_num(m.get("subdiv"));
    if !matches!(subdiv, x if x == 1.0 || x == 2.0 || x == 4.0 || x == 8.0) {
        return Err(fail("subdiv", "must be one of 1,2,4,8"));
    }
    let confidence = js_num(m.get("confidence"));
    if !confidence.is_finite() || confidence < 0.0 || confidence > 1.0 {
        return Err(fail("confidence", "must be in 0..1"));
    }
    if confidence < 0.12 {
        return Err(fail("confidence", "is below the usable floor 0.12"));
    }
    let av_ok = m.get("analyzerVersion").and_then(|v| v.as_str()).map(|s| !trim_js(s).is_empty()).unwrap_or(false);
    if !av_ok {
        return Err(fail("analyzerVersion", "is required"));
    }
    let sha = match m.get("sourceSha256").and_then(|v| v.as_str()) {
        Some(s) if s.len() == 64 && s.chars().all(|c| c.is_ascii_digit() || ('a'..='f').contains(&c)) => s.to_string(),
        _ => return Err(fail("sourceSha256", "must be a lowercase 64-character digest")),
    };
    if let Some(exp) = expected_source_sha256 {
        if !exp.is_empty() && exp != sha {
            return Err(fail("sourceSha256", "does not match the analyzed source bytes"));
        }
    }
    let beats_raw = match m.get("beats") {
        Some(v) if !v.is_null() => match v.as_array() {
            Some(a) => a.clone(),
            None => return Err(fail("beats", "must be an array when present")),
        },
        _ => Vec::new(),
    };
    let mut beats: Vec<f64> = Vec::new();
    for (index, value) in beats_raw.iter().enumerate() {
        let time = js_num(Some(value));
        if !time.is_finite() || time < 0.0 {
            return Err(fail(&format!("beats[{}]", index), "must be a finite non-negative number"));
        }
        if index > 0 && time <= beats[index - 1] {
            return Err(fail("beats", "must be strictly increasing"));
        }
        let step = 60.0 / bpm;
        let phase = (time - offset) / step;
        if (phase - crate::numfmt::js_round(phase)).abs() * step > 0.03_f64.max(step * 0.1) {
            return Err(fail(&format!("beats[{}]", index), "is not on the declared bpm/offset grid"));
        }
        beats.push(time);
    }
    Ok(BeatGrid {
        bpm,
        offset,
        subdiv,
        beats,
        source: "audio.beats",
        confidence,
        analyzer_version: m.get("analyzerVersion").and_then(|v| v.as_str()).unwrap_or("").to_string(),
        source_sha256: sha,
    })
}

pub fn validate_composition(spec: &Value) -> Vec<String> {
    let mut errors: Vec<String> = Vec::new();
    if !spec.is_object() {
        return vec!["timeline must be a JSON object".to_string()];
    }
    let meta = get(spec, "meta").cloned().unwrap_or_else(|| obj(vec![]));
    let out_dir_raw = match get(&meta, "outDir") {
        Some(v) if !v.is_null() => js_string(Some(v)),
        _ => String::new(),
    };
    if split_segments(&out_dir_raw).iter().any(|s| *s == "..") || out_dir_raw.chars().any(|c| (c as u32) < 0x20) {
        errors.push(format!("meta.outDir must stay inside project root: {}", js_string(get(&meta, "outDir"))));
    }
    let fps = match get(&meta, "fps") {
        Some(v) if !v.is_null() => js_num(Some(v)),
        _ => 30.0,
    };
    if !fps.is_finite() || fps <= 0.0 || fps > 120.0 {
        errors.push(format!("meta.fps must be 1..120, got {}", js_string(get(&meta, "fps"))));
    }
    let bpm = match get(&meta, "bpm") {
        Some(v) if !v.is_null() => js_num(Some(v)),
        _ => 120.0,
    };
    if !bpm.is_finite() || bpm <= 0.0 {
        errors.push(format!("meta.bpm must be > 0, got {}", js_string(get(&meta, "bpm"))));
    }
    if get_path(spec, &["audio", "beats"]).map(|v| !v.is_null()).unwrap_or(false)
        || get_path(spec, &["meta", "beats"]).map(|v| !v.is_null()).unwrap_or(false)
    {
        let exp = get_path(spec, &["meta", "expectedBeatSourceSha256"]).and_then(|v| v.as_str()).map(|s| s.to_string());
        if let Err(e) = resolve_beat_grid(spec, exp.as_deref()) {
            errors.push(e);
        }
    }
    let rounds: Vec<Value> = match get(spec, "rounds") {
        Some(Value::Array(a)) => a.clone(),
        _ => Vec::new(),
    };
    if !matches!(get(spec, "rounds"), Some(Value::Array(_))) || rounds.is_empty() {
        errors.push("rounds[] must be a non-empty array".to_string());
    } else {
        for (i, r) in rounds.iter().enumerate() {
            let id = match get(r, "id") {
                Some(v) if truthy(v) => js_string(Some(v)),
                _ => format!("r{:02}", i + 1),
            };
            if let Some(rid_v) = get(r, "id") {
                if !rid_v.is_null() && !safe_id(&js_string(Some(rid_v))) {
                    errors.push(format!("rounds[{}].id \"{}\" must be a safe filename (letters/digits/dash/underscore, <=64 chars)", i, js_string(Some(rid_v))));
                }
            }
            let style = get(r, "style");
            let style_page = get_opt(style, "page");
            if !truthy_opt(style_page) {
                errors.push(format!("rounds[{}] ({}) missing style.page", i, id));
            } else {
                assert_local_page(&mut errors, style_page.unwrap(), &format!("rounds[{}] ({}).style.page", i, id));
            }
            let card = get(r, "card");
            if card.map(|c| !truthy(c)).unwrap_or(true) {
                // warn only
            }
            if let Some(p) = get_opt(card, "page") {
                if !p.is_null() {
                    assert_local_page(&mut errors, p, &format!("rounds[{}] ({}).card.page", i, id));
                }
            }
            if let Some(sp) = get_opt(style, "speed") {
                if !sp.is_null() && !(js_num(Some(sp)) > 0.0) {
                    errors.push(format!("rounds[{}].style.speed must be > 0", i));
                }
            }
            validate_duration_override(&mut errors, &card.cloned().unwrap_or_else(|| obj(vec![])), &format!("rounds[{}].card", i));
            validate_duration_override(&mut errors, &style.cloned().unwrap_or_else(|| obj(vec![])), &format!("rounds[{}].style", i));
            validate_transition_out(&mut errors, get_path(r, &["card", "transitionOut"]), &format!("rounds[{}].card", i), false);
            validate_transition_out(&mut errors, get_path(r, &["style", "transitionOut"]), &format!("rounds[{}].style", i), false);
        }
        let mut ids: Vec<String> = rounds
            .iter()
            .enumerate()
            .map(|(i, r)| match get(r, "id") {
                Some(v) if truthy(v) => js_string(Some(v)),
                _ => format!("r{:02}", i + 1),
            })
            .collect();
        let before = ids.len();
        ids.sort_by(|a, b| cmp_js_strings(a, b));
        ids.dedup();
        if ids.len() != before {
            errors.push("round ids must be unique".to_string());
        }
        if let Some(styles) = get_path(spec, &["structure", "styles"]) {
            if !styles.is_null() && js_num(Some(styles)) != rounds.len() as f64 {
                errors.push(format!("structure.styles={} but rounds.length={}", js_string(Some(styles)), rounds.len()));
            }
        }
    }
    let st = merge_timeline_structure(spec);
    for k in ["opening", "round", "card", "ending", "moreCard"] {
        if !(js_num(get(&st, k)) > 0.0) {
            errors.push(format!("structure.{} must be > 0, got {}", k, js_string(get(&st, k))));
        }
    }
    if !(js_num(get_path(&st, &["flash", "count"])) >= 0.0) {
        errors.push("structure.flash.count must be >= 0".to_string());
    }
    if !(js_num(get_path(&st, &["flash", "each"])) > 0.0) {
        errors.push("structure.flash.each must be > 0".to_string());
    }
    if js_num(get(&st, "card")) >= js_num(get(&st, "round")) {
        errors.push("structure.card must be smaller than structure.round".to_string());
    }
    for (key, label) in [("opening", "opening"), ("moreCard", "moreCard"), ("flash", "flash"), ("ending", "ending")] {
        if let Some(p) = get_path(spec, &[key, "page"]) {
            if !p.is_null() {
                assert_local_page(&mut errors, p, label);
            }
        }
    }
    validate_duration_override(&mut errors, &get(spec, "opening").cloned().unwrap_or_else(|| obj(vec![])), "opening");
    validate_duration_override(&mut errors, &get(spec, "moreCard").cloned().unwrap_or_else(|| obj(vec![])), "moreCard");
    validate_duration_override(&mut errors, &get(spec, "ending").cloned().unwrap_or_else(|| obj(vec![])), "ending");
    validate_transition_out(&mut errors, get_path(spec, &["opening", "transitionOut"]), "opening", false);
    validate_transition_out(&mut errors, get_path(spec, &["moreCard", "transitionOut"]), "moreCard", false);
    validate_transition_out(&mut errors, get_path(spec, &["flash", "transitionOut"]), "flash", false);
    validate_transition_out(&mut errors, get_path(spec, &["ending", "transitionOut"]), "ending", true);
    if let Some(durs) = get_path(spec, &["flash", "durations"]) {
        let count = js_num(get_path(&st, &["flash", "count"]));
        if !durs.is_array() {
            errors.push("[E_FLASH_DURATIONS] flash.durations must be an array aligned with structure.flash.count".to_string());
        } else {
            let arr = durs.as_array().unwrap();
            if arr.len() as f64 != count {
                errors.push(format!("[E_FLASH_DURATIONS] flash.durations has {} entries but structure.flash.count={}", arr.len(), js_string(get_path(&st, &["flash", "count"]))));
            } else {
                for (index, duration) in arr.iter().enumerate() {
                    let value = js_num(Some(duration));
                    if !value.is_finite() || value <= 0.0 || value > 600.0 {
                        errors.push(format!("[E_FLASH_DURATIONS] flash.durations[{}] must be finite in (0, 600] seconds, got {}", index, js_string(Some(duration))));
                    }
                }
            }
        }
    }
    errors
}

fn duration_of(block: &Value, fallback: f64) -> f64 {
    match get(block, "duration") {
        Some(v) => js_num(Some(v)),
        None => fallback,
    }
}

fn spread_opt_map(dst: &mut Map<String, Value>, src: Option<&Value>) {
    if let Some(Value::Object(m)) = src {
        spread_into(dst, m);
    }
}

fn truthy_or_null(v: Option<&Value>, default: &str) -> Value {
    match v {
        Some(x) if truthy(x) => x.clone(),
        _ => str_value(default),
    }
}

pub fn shift_segments(segments: Vec<Value>, fps: f64, transition: Option<&Value>) -> Vec<Value> {
    if segments.is_empty() {
        return segments;
    }
    let per_segment = segments.iter().any(|s| s.as_object().map(|m| m.contains_key("transitionOut")).unwrap_or(false));
    let has_transition = transition.map(truthy).unwrap_or(false);
    if !has_transition && !per_segment {
        return segments;
    }
    let mut consumed = 0i64;
    let mut changed = false;
    let mut shifted: Vec<Value> = Vec::with_capacity(segments.len());
    for s in &segments {
        let m = s.as_object().unwrap().clone();
        let outgoing = if m.contains_key("transitionOut") { m.get("transitionOut") } else { transition };
        let tf = match outgoing {
            Some(o) if truthy(o) => round_i64(js_num(get(o, "duration")) * fps),
            _ => 0,
        };
        let start_frame_old = m.get("startFrame").map(|v| js_num(Some(v)) as i64).unwrap_or(0);
        let start_frame = start_frame_old - consumed;
        consumed += tf;
        if start_frame != start_frame_old {
            changed = true;
        }
        let frames = m.get("frames").map(|v| js_num(Some(v)) as i64).unwrap_or(0);
        let end_frame = start_frame + frames;
        let mut out = m;
        out.insert("startFrame".to_string(), Value::Number(serde_json::Number::from(start_frame)));
        out.insert("endFrame".to_string(), Value::Number(serde_json::Number::from(end_frame)));
        out.insert("start".to_string(), num_value(start_frame as f64 / fps));
        out.insert("end".to_string(), num_value(end_frame as f64 / fps));
        shifted.push(Value::Object(out));
    }
    if changed {
        shifted
    } else {
        segments
    }
}

fn default_meta() -> Map<String, Value> {
    let mut m = Map::new();
    m.insert("title".to_string(), str_value("untitled"));
    m.insert("brand".to_string(), str_value("{{BRAND}}"));
    m.insert("theme".to_string(), str_value(""));
    m.insert("bpm".to_string(), num_value(120.0));
    m.insert("fps".to_string(), num_value(30.0));
    m.insert("width".to_string(), num_value(1920.0));
    m.insert("height".to_string(), num_value(1080.0));
    m.insert("outDir".to_string(), str_value("out"));
    m
}

pub fn build_plan(spec: &Value, root: &str, out_dir: Option<&str>) -> Result<Value, PlanError> {
    let errors = validate_composition(spec);
    if !errors.is_empty() {
        return Err(PlanError::msg(format!("invalid timeline:\n  - {}", errors.join("\n  - "))));
    }
    let mut meta = default_meta();
    if let Some(Value::Object(m)) = get(spec, "meta") {
        spread_into(&mut meta, m);
    }
    if let Some(od) = out_dir {
        meta.insert("outDir".to_string(), str_value(od));
    }
    let fps = js_num(meta.get("fps"));
    let expected_beat = get_path(spec, &["meta", "expectedBeatSourceSha256"]).and_then(|v| v.as_str()).map(|s| s.to_string());
    let beat_grid = resolve_beat_grid(spec, expected_beat.as_deref()).map_err(PlanError::msg)?;
    let has_frozen = beat_grid.source == "audio.beats";
    let bpm = if has_frozen { beat_grid.bpm } else { js_num(meta.get("bpm")) };
    let st = merge_timeline_structure(spec);
    let rounds: Vec<Value> = match get(spec, "rounds") {
        Some(Value::Array(a)) => a.clone(),
        _ => Vec::new(),
    };
    let per_segment = has_per_segment_contract(spec);
    let mut theme_params = Map::new();
    if meta.get("theme").map(truthy).unwrap_or(false) {
        theme_params.insert("theme".to_string(), meta.get("theme").unwrap().clone());
    }
    let mut motion_params = Map::new();
    if meta.get("motion").map(truthy).unwrap_or(false) {
        motion_params.insert("mp".to_string(), meta.get("motion").unwrap().clone());
    }
    let mut accent_params = Map::new();
    if let Some(Value::Object(ac)) = meta.get("accent") {
        if ac.get("accent").map(truthy).unwrap_or(false) {
            accent_params.insert("accent".to_string(), ac.get("accent").unwrap().clone());
        }
        if ac.get("accentInk").map(truthy).unwrap_or(false) {
            accent_params.insert("accentInk".to_string(), ac.get("accentInk").unwrap().clone());
        }
        if ac.get("accentSoft").map(truthy).unwrap_or(false) {
            accent_params.insert("accentSoft".to_string(), ac.get("accentSoft").unwrap().clone());
        }
    }
    let spec_mode = meta.get("specMode").map(truthy).unwrap_or(false);
    let mut copy_params = Map::new();
    if spec_mode && meta.get("copyTitle").map(truthy).unwrap_or(false) {
        copy_params.insert("title".to_string(), meta.get("copyTitle").unwrap().clone());
    }
    let mut brand_params = Map::new();
    if spec_mode && meta.get("brand").map(truthy).unwrap_or(false) {
        brand_params.insert("brand".to_string(), meta.get("brand").unwrap().clone());
        if meta.get("logo").map(truthy).unwrap_or(false) {
            brand_params.insert("logo".to_string(), meta.get("logo").unwrap().clone());
        }
        if meta.get("brandFont").map(truthy).unwrap_or(false) {
            brand_params.insert("brandFont".to_string(), meta.get("brandFont").unwrap().clone());
        }
    }
    let bpm_param = if bpm.is_finite() && bpm > 0.0 { bpm } else { 120.0 };
    let mut card_chrome = Map::new();
    if meta.get("logo").map(truthy).unwrap_or(false) {
        card_chrome.insert("logo".to_string(), meta.get("logo").unwrap().clone());
    }
    if meta.get("brandFont").map(truthy).unwrap_or(false) {
        card_chrome.insert("brandFont".to_string(), meta.get("brandFont").unwrap().clone());
    }
    let transition: Option<Value> = match meta.get("transition") {
        Some(v) if truthy(v) => Some(v.clone()),
        _ => None,
    };

    let mut nominal: Vec<Value> = Vec::new();

    // 00-opening
    {
        let opening = get(spec, "opening").cloned().unwrap_or_else(|| obj(vec![]));
        let mut params = Map::new();
        spread_into(&mut params, &theme_params);
        spread_into(&mut params, &motion_params);
        spread_into(&mut params, &accent_params);
        spread_into(&mut params, &copy_params);
        spread_into(&mut params, &brand_params);
        if spec_mode && meta.get("copySub").map(truthy).unwrap_or(false) {
            params.insert("sub".to_string(), meta.get("copySub").unwrap().clone());
        }
        if let Some(cap) = get(&opening, "capsule") {
            if truthy(cap) {
                params.insert("capsule".to_string(), cap.clone());
            }
        }
        let page = match get(&opening, "page") {
            Some(v) if truthy(v) => js_string(Some(v)),
            _ => default_page("opening").to_string(),
        };
        let page_q = timeline_query(&page, &Value::Object(params));
        let mut m = Map::new();
        m.insert("id".to_string(), str_value("00-opening"));
        m.insert("kind".to_string(), str_value("opening"));
        m.insert("index".to_string(), num_value(0.0));
        m.insert("label".to_string(), truthy_or_null(get(&opening, "name"), "opening"));
        m.insert("page".to_string(), str_value(page_q));
        m.insert("duration".to_string(), num_value(duration_of(&opening, js_num(get(&st, "opening")))));
        if per_segment {
            let to = normalize_transition_out(get(&opening, "transitionOut"), transition.clone())?;
            m.insert("transitionOut".to_string(), to.unwrap_or(Value::Null));
        }
        nominal.push(Value::Object(m));
    }

    // rounds
    let total_rounds = rounds.len();
    for (i, r) in rounds.iter().enumerate() {
        let idx = i + 1;
        let rid = match get(r, "id") {
            Some(v) if truthy(v) => js_string(Some(v)),
            _ => format!("r{:02}", idx),
        };
        let card = get(r, "card").cloned().unwrap_or_else(|| obj(vec![]));
        let mut card_params = Map::new();
        spread_into(&mut card_params, &theme_params);
        spread_into(&mut card_params, &motion_params);
        spread_into(&mut card_params, &accent_params);
        let layout = match get(&card, "layout") {
            Some(v) if !v.is_null() => v.clone(),
            _ => num_value((i % 4) as f64),
        };
        card_params.insert("layout".to_string(), layout);
        let index = match get(&card, "index") {
            Some(v) if !v.is_null() => v.clone(),
            _ => num_value(idx as f64),
        };
        card_params.insert("index".to_string(), index);
        let total = match get(&card, "total") {
            Some(v) if !v.is_null() => v.clone(),
            _ => num_value(total_rounds as f64),
        };
        card_params.insert("total".to_string(), total);
        let first = match get(&card, "first") {
            Some(v) if !v.is_null() => v.clone(),
            _ => str_value(crate::spec::CARD_COPY_DEFAULT_FIRST),
        };
        card_params.insert("first".to_string(), first);
        let keyword = match get(&card, "keyword") {
            Some(v) if !v.is_null() => v.clone(),
            _ => match get(r, "name") {
                Some(v) if !v.is_null() => v.clone(),
                _ => str_value("风格？"),
            },
        };
        card_params.insert("keyword".to_string(), keyword);
        if get(&card, "color").map(truthy).unwrap_or(false) {
            card_params.insert("color".to_string(), get(&card, "color").unwrap().clone());
        }
        card_params.insert("brand".to_string(), meta.get("brand").cloned().unwrap_or(Value::Null));
        card_params.insert("seconds".to_string(), num_value(duration_of(&card, js_num(get(&st, "card")))));
        spread_into(&mut card_params, &card_chrome);
        spread_opt_map(&mut card_params, get(&card, "params"));
        let card_page = match get(&card, "page") {
            Some(v) if truthy(v) => js_string(Some(v)),
            _ => default_page("card").to_string(),
        };
        let card_page_q = timeline_query(&card_page, &Value::Object(card_params.clone()));
        let mut cm = Map::new();
        cm.insert("id".to_string(), str_value(format!("{}-card", rid)));
        cm.insert("kind".to_string(), str_value("card"));
        cm.insert("index".to_string(), num_value(idx as f64));
        let r_name = get(r, "name").cloned().unwrap_or(Value::Null);
        let r_name_s = js_string(Some(&r_name));
        cm.insert("label".to_string(), str_value(format!("{} · card", if truthy(&r_name) { r_name_s.clone() } else { rid.clone() })));
        cm.insert("page".to_string(), str_value(card_page_q));
        cm.insert("duration".to_string(), num_value(duration_of(&card, js_num(get(&st, "card")))));
        if per_segment {
            let to = normalize_transition_out(get(&card, "transitionOut"), transition.clone())?;
            cm.insert("transitionOut".to_string(), to.unwrap_or(Value::Null));
        }
        cm.insert("card".to_string(), Value::Object(card_params.clone()));
        nominal.push(Value::Object(cm));

        // style
        let style = get(r, "style").cloned().unwrap_or_else(|| obj(vec![]));
        let style_copy = get(&style, "copy").cloned().unwrap_or_else(|| obj(vec![]));
        let style_title_raw = {
            let a = get(&style_copy, "title");
            if truthy_opt(a) {
                js_string(a)
            } else {
                let b = get(&style, "name");
                if truthy_opt(b) {
                    js_string(b)
                } else if truthy(&r_name) {
                    r_name_s.clone()
                } else {
                    String::new()
                }
            }
        };
        let style_title = trim_js(&style_title_raw).to_string();
        let style_sub = trim_js(&match get(&style_copy, "subtitle") {
            Some(v) if truthy(v) => js_string(Some(v)),
            _ => String::new(),
        })
        .to_string();
        let mut sp = Map::new();
        spread_into(&mut sp, &theme_params);
        spread_into(&mut sp, &motion_params);
        spread_into(&mut sp, &accent_params);
        spread_into(&mut sp, &brand_params);
        if get(&style, "motion").map(truthy).unwrap_or(false) {
            sp.insert("mp".to_string(), get(&style, "motion").unwrap().clone());
        }
        if spec_mode {
            sp.insert("bpm".to_string(), num_value(bpm_param));
        }
        if spec_mode && !style_title.is_empty() {
            sp.insert("title".to_string(), str_value(style_title));
        }
        if spec_mode && !style_sub.is_empty() {
            sp.insert("sub".to_string(), str_value(style_sub));
        }
        let style_page = get(&style, "page").map(|v| js_string(Some(v))).unwrap_or_default();
        let style_page_q = timeline_query(&style_page, &Value::Object(sp));
        let mut sm = Map::new();
        sm.insert("id".to_string(), str_value(format!("{}-style", rid)));
        sm.insert("kind".to_string(), str_value("style"));
        sm.insert("index".to_string(), num_value(idx as f64));
        sm.insert("label".to_string(), {
            let a = get(&style, "name");
            if truthy_opt(a) {
                a.cloned().unwrap()
            } else if truthy(&r_name) {
                r_name.clone()
            } else {
                str_value(rid.clone())
            }
        });
        sm.insert("page".to_string(), str_value(style_page_q));
        let style_default = js_num(get(&st, "round")) - js_num(get(&st, "card"));
        sm.insert("duration".to_string(), num_value(duration_of(&style, style_default)));
        if per_segment {
            let to = normalize_transition_out(get(&style, "transitionOut"), transition.clone())?;
            sm.insert("transitionOut".to_string(), to.unwrap_or(Value::Null));
        }
        sm.insert(
            "t0".to_string(),
            num_value(match get(&style, "t0") {
                Some(v) if !v.is_null() => js_num(Some(v)),
                _ => 0.0,
            }),
        );
        sm.insert(
            "speed".to_string(),
            num_value(match get(&style, "speed") {
                Some(v) if !v.is_null() => js_num(Some(v)),
                _ => 1.0,
            }),
        );
        let motion_val = if get(&style, "motion").map(truthy).unwrap_or(false) {
            get(&style, "motion").unwrap().clone()
        } else if meta.get("motion").map(truthy).unwrap_or(false) {
            meta.get("motion").unwrap().clone()
        } else {
            Value::Null
        };
        sm.insert("motion".to_string(), motion_val);
        sm.insert("copy".to_string(), style_copy);
        nominal.push(Value::Object(sm));
    }

    // 99-more
    {
        let more = get(spec, "moreCard").cloned().unwrap_or_else(|| obj(vec![]));
        let mut params = Map::new();
        spread_into(&mut params, &theme_params);
        spread_into(&mut params, &motion_params);
        spread_into(&mut params, &accent_params);
        let layout = match get(&more, "layout") {
            Some(v) if !v.is_null() => v.clone(),
            _ => num_value(((total_rounds + 1) % 4) as f64),
        };
        params.insert("layout".to_string(), layout);
        params.insert("index".to_string(), num_value((total_rounds + 1) as f64));
        params.insert("total".to_string(), num_value((total_rounds + 1) as f64));
        params.insert("first".to_string(), match get(&more, "first") { Some(v) if !v.is_null() => v.clone(), _ => str_value("还有") });
        params.insert("keyword".to_string(), match get(&more, "keyword") { Some(v) if !v.is_null() => v.clone(), _ => str_value("更多？") });
        if get(&more, "color").map(truthy).unwrap_or(false) {
            params.insert("color".to_string(), get(&more, "color").unwrap().clone());
        }
        params.insert("brand".to_string(), meta.get("brand").cloned().unwrap_or(Value::Null));
        params.insert("seconds".to_string(), num_value(duration_of(&more, js_num(get(&st, "moreCard")))));
        spread_into(&mut params, &card_chrome);
        let more_page = match get(&more, "page") {
            Some(v) if truthy(v) => js_string(Some(v)),
            _ => default_page("more").to_string(),
        };
        let more_page_q = timeline_query(&more_page, &Value::Object(params));
        let mut mm = Map::new();
        mm.insert("id".to_string(), str_value("99-more"));
        mm.insert("kind".to_string(), str_value("more"));
        mm.insert("index".to_string(), num_value((total_rounds + 1) as f64));
        mm.insert("label".to_string(), truthy_or_null(get(&more, "name"), "还有更多?"));
        mm.insert("page".to_string(), str_value(more_page_q));
        mm.insert("duration".to_string(), num_value(duration_of(&more, js_num(get(&st, "moreCard")))));
        if per_segment {
            let to = normalize_transition_out(get(&more, "transitionOut"), transition.clone())?;
            mm.insert("transitionOut".to_string(), to.unwrap_or(Value::Null));
        }
        nominal.push(Value::Object(mm));
    }

    // flash
    let flash_count = js_num(get_path(&st, &["flash", "count"]));
    if flash_count > 0.0 {
        let flash = get(spec, "flash").cloned().unwrap_or_else(|| obj(vec![]));
        let durations = flash_durations(spec, &st);
        let mut flash_total = 0.0f64;
        for d in &durations {
            flash_total += *d;
        }
        let flash_words: Vec<String> = match get(&flash, "words") {
            Some(Value::Array(arr)) => arr
                .iter()
                .map(|w| trim_js(&match w { Value::Null => String::new(), _ => js_string(Some(w)) }).to_string())
                .filter(|s| !s.is_empty())
                .collect(),
            _ => Vec::new(),
        };
        let flash_first = trim_js(&match get(&flash, "first") {
            Some(v) if !v.is_null() => js_string(Some(v)),
            _ => String::new(),
        })
        .to_string();
        let flash_keyword = trim_js(&match get(&flash, "keyword") {
            Some(v) if !v.is_null() => js_string(Some(v)),
            _ => String::new(),
        })
        .to_string();
        let mut i = 0usize;
        while (i as f64) < flash_count {
            let word: String = if flash_words.is_empty() {
                String::new()
            } else {
                flash_words[i % flash_words.len()].clone()
            };
            let flash_duration = durations.get(i).copied().unwrap_or(f64::NAN);
            let mut content = Map::new();
            let layout_v = match get(&flash, "layout") {
                Some(v) if !v.is_null() => v.clone(),
                _ => num_value((i % 4) as f64),
            };
            content.insert("layout".to_string(), layout_v);
            content.insert("index".to_string(), num_value((i + 1) as f64));
            content.insert("total".to_string(), num_value(flash_count));
            content.insert("seconds".to_string(), num_value(flash_duration));
            if !word.is_empty() || !flash_first.is_empty() {
                content.insert("first".to_string(), str_value(if !word.is_empty() { word.clone() } else { flash_first.clone() }));
            }
            if !word.is_empty() || !flash_keyword.is_empty() {
                content.insert("keyword".to_string(), str_value(if !word.is_empty() { word.clone() } else { flash_keyword.clone() }));
            }
            if get(&flash, "color").map(truthy).unwrap_or(false) {
                content.insert("color".to_string(), get(&flash, "color").unwrap().clone());
            }
            let mut params = Map::new();
            spread_into(&mut params, &theme_params);
            spread_into(&mut params, &motion_params);
            spread_into(&mut params, &accent_params);
            spread_into(&mut params, &brand_params);
            spread_into(&mut params, &content);
            spread_opt_map(&mut params, get(&flash, "params"));
            let flash_page = match get(&flash, "page") {
                Some(v) if truthy(v) => js_string(Some(v)),
                _ => default_page("flash").to_string(),
            };
            let flash_page_q = timeline_query(&flash_page, &Value::Object(params));
            let mut fm = Map::new();
            fm.insert("id".to_string(), str_value(format!("f{:02}", i + 1)));
            fm.insert("kind".to_string(), str_value("flash"));
            fm.insert("index".to_string(), num_value(i as f64));
            fm.insert("label".to_string(), str_value(format!("flash {}/{}", i + 1, crate::jsjson::format_f64(flash_count))));
            fm.insert("page".to_string(), str_value(flash_page_q));
            fm.insert("duration".to_string(), num_value(flash_duration));
            if per_segment {
                let to = normalize_transition_out(get(&flash, "transitionOut"), transition.clone())?;
                fm.insert("transitionOut".to_string(), to.unwrap_or(Value::Null));
            }
            fm.insert("flashTotal".to_string(), num_value(flash_total));
            nominal.push(Value::Object(fm));
            i += 1;
        }
    }

    // 99-ending
    {
        let ending = get(spec, "ending").cloned().unwrap_or_else(|| obj(vec![]));
        let mut params = Map::new();
        spread_into(&mut params, &theme_params);
        spread_into(&mut params, &motion_params);
        spread_into(&mut params, &accent_params);
        spread_into(&mut params, &copy_params);
        spread_into(&mut params, &brand_params);
        if spec_mode && (meta.get("copyCta").map(truthy).unwrap_or(false) || meta.get("copySub").map(truthy).unwrap_or(false)) {
            let sub = if meta.get("copyCta").map(truthy).unwrap_or(false) {
                meta.get("copyCta").unwrap().clone()
            } else {
                meta.get("copySub").unwrap().clone()
            };
            params.insert("sub".to_string(), sub);
        }
        if let Some(cap) = get(&ending, "capsule") {
            if truthy(cap) {
                params.insert("capsule".to_string(), cap.clone());
            }
        }
        let ending_page = match get(&ending, "page") {
            Some(v) if truthy(v) => js_string(Some(v)),
            _ => default_page("ending").to_string(),
        };
        let ending_page_q = timeline_query(&ending_page, &Value::Object(params));
        let mut em = Map::new();
        em.insert("id".to_string(), str_value("99-ending"));
        em.insert("kind".to_string(), str_value("ending"));
        em.insert("index".to_string(), num_value(nominal.len() as f64));
        em.insert("label".to_string(), truthy_or_null(get(&ending, "name"), "ending"));
        em.insert("page".to_string(), str_value(ending_page_q));
        em.insert("duration".to_string(), num_value(duration_of(&ending, js_num(get(&st, "ending")))));
        if per_segment {
            em.insert("transitionOut".to_string(), Value::Null);
        }
        nominal.push(Value::Object(em));
    }

    // 2) snap to integer frame boundaries
    let mut nominal_total = 0.0f64;
    for s in &nominal {
        nominal_total += js_num(get(s, "duration"));
    }
    let base_total_frames = round_i64(nominal_total * fps);
    let mut cursor = 0.0f64;
    let n_nominal = nominal.len();
    let mut segments: Vec<Value> = Vec::with_capacity(n_nominal);
    for (i, s) in nominal.iter().enumerate() {
        let start_frame = round_i64(cursor * fps);
        cursor += js_num(get(s, "duration"));
        let end_frame = if i == n_nominal - 1 { base_total_frames } else { round_i64(cursor * fps) };
        let frames = end_frame - start_frame;
        let mut m = s.as_object().unwrap().clone();
        m.insert("startFrame".to_string(), Value::Number(serde_json::Number::from(start_frame)));
        m.insert("endFrame".to_string(), Value::Number(serde_json::Number::from(end_frame)));
        m.insert("frames".to_string(), Value::Number(serde_json::Number::from(frames)));
        m.insert("start".to_string(), num_value(start_frame as f64 / fps));
        m.insert("end".to_string(), num_value(end_frame as f64 / fps));
        m.insert("duration".to_string(), num_value(frames as f64 / fps));
        let out_dir_s = js_string(meta.get("outDir"));
        let id_s = js_string(m.get("id"));
        m.insert("out".to_string(), str_value(join_posix(&out_dir_s, &format!("{}.mp4", id_s))));
        segments.push(Value::Object(m));
    }

    // 2.5) transitions
    if per_segment {
        for s in &segments {
            let frames = js_num(get(s, "frames"));
            if frames < 1.0 {
                let id = js_string(get(s, "id"));
                let duration = js_string(get(s, "duration"));
                return Err(PlanError::with_code(
                    "E_SEGMENT_DURATION",
                    format!("[E_SEGMENT_DURATION] {}: duration {}s rounds to 0 frames at {}fps; use at least {}s (1 frame)", id, duration, crate::jsjson::format_f64(fps), crate::jsval::to_fixed(1.0 / fps, 4)),
                ));
            }
        }
        for i in 0..segments.len().saturating_sub(1) {
            let outgoing = get(&segments[i], "transitionOut").cloned().unwrap_or(Value::Null);
            if !truthy(&outgoing) {
                continue;
            }
            let tf = round_i64(js_num(get(&outgoing, "duration")) * fps);
            let adjacent = js_num(get(&segments[i], "frames")).min(js_num(get(&segments[i + 1], "frames")));
            if tf < 1 {
                let id = js_string(get(&segments[i], "id"));
                let d = js_string(get(&outgoing, "duration"));
                return Err(PlanError::with_code(
                    "E_TRANSITION_DURATION",
                    format!("[E_TRANSITION_DURATION] {}.transitionOut: transition {}s rounds to 0 frames at {}fps; use at least {}s (1 frame)", id, d, crate::jsjson::format_f64(fps), crate::jsval::to_fixed(1.0 / fps, 4)),
                ));
            }
            if (tf as f64) >= adjacent {
                let id = js_string(get(&segments[i], "id"));
                let d = js_string(get(&outgoing, "duration"));
                return Err(PlanError::with_code(
                    "E_TRANSITION_DURATION",
                    format!("[E_TRANSITION_DURATION] {}.transitionOut: transition {}s ({}f) must be shorter than both adjacent segments (shortest {}f = {}s); reduce transitionOut.duration or lengthen segments", id, d, tf, adjacent, crate::jsval::to_fixed(adjacent / fps, 3)),
                ));
            }
        }
    } else if let Some(tr) = &transition {
        if segments.len() >= 2 {
            let tf = round_i64(js_num(get(tr, "duration")) * fps);
            let mut shortest = f64::INFINITY;
            for s in &segments {
                shortest = shortest.min(js_num(get(s, "frames")));
            }
            if tf < 1 {
                let d = js_string(get(tr, "duration"));
                return Err(PlanError::with_code(
                    "E_TRANSITION_DURATION",
                    format!("[E_TRANSITION_DURATION] render.transition: transition {}s rounds to 0 frames at {}fps; use at least {}s (1 frame)", d, crate::jsjson::format_f64(fps), crate::jsval::to_fixed(1.0 / fps, 4)),
                ));
            }
            if (tf as f64) >= shortest {
                let d = js_string(get(tr, "duration"));
                return Err(PlanError::with_code(
                    "E_TRANSITION_DURATION",
                    format!("[E_TRANSITION_DURATION] render.transition: transition {}s ({}f) must be shorter than the shortest segment ({}f = {}s); reduce transitionDuration or lengthen segments", d, tf, shortest, crate::jsval::to_fixed(shortest / fps, 3)),
                ));
            }
        }
    }
    segments = shift_segments(segments, fps, transition.as_ref());
    if per_segment {
        let mut prev_transition_out: Option<Value> = None;
        for (i, s) in segments.iter_mut().enumerate() {
            let frames = js_num(get(s, "frames"));
            let start_frame = js_num(get(s, "startFrame"));
            let end_frame = js_num(get(s, "endFrame"));
            let start = js_num(get(s, "start"));
            let end = js_num(get(s, "end"));
            let m = s.as_object_mut().unwrap();
            m.insert("effectiveDuration".to_string(), num_value(frames / fps));
            m.insert("effectiveStartFrame".to_string(), Value::Number(serde_json::Number::from(start_frame as i64)));
            m.insert("effectiveEndFrame".to_string(), Value::Number(serde_json::Number::from(end_frame as i64)));
            m.insert("effectiveStart".to_string(), num_value(start));
            m.insert("effectiveEnd".to_string(), num_value(end));
            let tin = if i > 0 { prev_transition_out.clone().unwrap_or(Value::Null) } else { Value::Null };
            m.insert("transitionIn".to_string(), tin);
            prev_transition_out = get(s, "transitionOut").cloned();
        }
    }
    let total_frames = segments.last().and_then(|s| get(s, "endFrame")).map(|v| js_num(Some(v)) as i64).unwrap_or(base_total_frames);
    let actual_duration = total_frames as f64 / fps;

    // 3) render CLI args
    for s in segments.iter_mut() {
        let page = js_string(get(s, "page"));
        let out = js_string(get(s, "out"));
        let duration = js_string(get(s, "duration"));
        let mut a: Vec<String> = vec![
            "--page".into(), page,
            "--out".into(), out,
            "--duration".into(), duration,
            "--fps".into(), js_string(meta.get("fps")),
            "--width".into(), js_string(meta.get("width")),
            "--height".into(), js_string(meta.get("height")),
        ];
        if get(s, "kind").and_then(|v| v.as_str()) == Some("style") {
            a.push("--t0".into());
            a.push(js_string(get(s, "t0")));
            a.push("--speed".into());
            a.push(js_string(get(s, "speed")));
        }
        let m = s.as_object_mut().unwrap();
        m.insert("renderArgs".to_string(), Value::Array(a.into_iter().map(str_value).collect()));
    }

    // 4) cues
    let beat = 60.0 / bpm;
    let offset = if has_frozen { beat_grid.offset } else { 0.0 };
    let next_beat_time = |start: f64| -> f64 {
        if !has_frozen {
            return start + beat;
        }
        if let Some(found) = beat_grid.beats.iter().find(|t| **t > start + 1e-9) {
            return *found;
        }
        let step = 60.0 / bpm;
        let mut time = beat_grid.offset + ((start - beat_grid.offset) / step).ceil() * step;
        if time <= start + 1e-9 {
            time += step;
        }
        time
    };
    let mut cues: Vec<Value> = Vec::new();
    for s in &segments {
        let start = js_num(get(s, "start"));
        let start_frame = js_num(get(s, "startFrame")) as i64;
        let kind = get(s, "kind").and_then(|v| v.as_str()).unwrap_or("");
        let id = js_string(get(s, "id"));
        cues.push(obj(vec![
            ("t", num_value(start)),
            ("frame", Value::Number(serde_json::Number::from(start_frame))),
            ("beat", num_value((start - offset) / beat)),
            ("kind", str_value(kind)),
            ("id", str_value(id.clone())),
            ("label", str_value(format!("start:{}", id))),
        ]));
        if kind == "card" || kind == "style" {
            let t = next_beat_time(start);
            let frame = round_i64(t * fps);
            let cue_kind = if kind == "card" { "card-keyword" } else { "style-beat2" };
            let label_prefix = if kind == "card" { "keyword" } else { "beat2" };
            cues.push(obj(vec![
                ("t", num_value(t)),
                ("frame", Value::Number(serde_json::Number::from(frame))),
                ("beat", num_value((t - offset) / beat)),
                ("kind", str_value(cue_kind)),
                ("id", str_value(id.clone())),
                ("label", str_value(format!("{}:{}", label_prefix, id))),
            ]));
        }
    }
    let mut audio_plan = Map::new();
    audio_plan.insert("bpm".to_string(), num_value(bpm));
    audio_plan.insert("beat".to_string(), num_value(beat));
    audio_plan.insert("bar".to_string(), num_value(4.0 * beat));
    audio_plan.insert("subdiv".to_string(), num_value(if has_frozen { beat_grid.subdiv } else { 2.0 }));
    audio_plan.insert("cues".to_string(), Value::Array(cues));
    if has_frozen {
        audio_plan.insert("offset".to_string(), num_value(beat_grid.offset));
        audio_plan.insert("confidence".to_string(), num_value(beat_grid.confidence));
        audio_plan.insert("analyzerVersion".to_string(), str_value(beat_grid.analyzer_version.clone()));
        audio_plan.insert("sourceSha256".to_string(), str_value(beat_grid.source_sha256.clone()));
        audio_plan.insert("beats".to_string(), Value::Array(beat_grid.beats.iter().map(|b| num_value(*b)).collect()));
    }

    let mut structure = st.as_object().cloned().unwrap_or_default();
    structure.insert("styles".to_string(), num_value(rounds.len() as f64));

    let mut stats = Map::new();
    stats.insert("nominalDuration".to_string(), num_value(nominal_total));
    stats.insert("duration".to_string(), num_value(actual_duration));
    stats.insert("frames".to_string(), Value::Number(serde_json::Number::from(total_frames)));
    stats.insert("fps".to_string(), num_value(fps));
    stats.insert("segments".to_string(), num_value(segments.len() as f64));
    stats.insert("beats".to_string(), num_value(actual_duration / beat));
    stats.insert("bars".to_string(), num_value(actual_duration / (4.0 * beat)));

    let mut meta_out = meta;
    meta_out.insert("root".to_string(), str_value(root));

    Ok(obj(vec![
        ("version", num_value(1.0)),
        ("generatedBy", str_value("templates/timeline.mjs")),
        ("meta", Value::Object(meta_out)),
        ("structure", Value::Object(structure)),
        ("stats", Value::Object(stats)),
        ("audio", Value::Object(audio_plan)),
        ("segments", Value::Array(segments)),
    ]))
}

pub fn _unused() {
    let _ = (has_duration_overrides, has_per_segment_contract, resolve_flash_each, timeline_default_structure, SPEC_VERSION, js_typeof);
}
