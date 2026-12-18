//! Premium-motion helpers: post plan/budget, URL rewriting, page support,
//! and validatePremiumConfig (params.premium).

use crate::jsval::{js_num, js_string, num_value, obj, str_value, trim_js, truthy};
use crate::spec::is_absolute_url;
use crate::transitions::{is_motion_level, TRANSITION_NAMES};
use crate::urlparams::UrlSearchParams;
use crate::Issue;
use serde_json::{Map, Value};

// ── path/url helpers ────────────────────────────────────────────────────────

pub fn append_premium_page(page: &str, config: &Value) -> String {
    let q = page.find('?');
    let pathname = match q {
        Some(idx) => &page[..idx],
        None => page,
    };
    let query = match q {
        Some(idx) => &page[idx + 1..],
        None => "",
    };
    let mut params = UrlSearchParams::parse(query);
    params.delete("profile");
    params.delete("pm");
    params.set("profile", "premium");
    let has_keys = config.as_object().map(|m| !m.is_empty()).unwrap_or(false);
    if has_keys {
        params.set("pm", &crate::jsjson::stringify(config));
    }
    format!("{}?{}", pathname, params.to_string())
}

pub fn strip_legacy_profile_params(page: &str) -> String {
    let q = match page.find('?') {
        None => return page.to_string(),
        Some(idx) => idx,
    };
    let pathname = &page[..q];
    let mut params = UrlSearchParams::parse(&page[q + 1..]);
    params.delete("profile");
    params.delete("pm");
    let query = params.to_string();
    if query.is_empty() {
        pathname.to_string()
    } else {
        format!("{}?{}", pathname, query)
    }
}

pub fn premium_page_supported(root: &str, page: &str) -> bool {
    let bare = page.split('?').next().unwrap_or("").split('#').next().unwrap_or("");
    if bare.is_empty() || is_absolute_url(bare) {
        return false;
    }
    let abs = crate::pathutil::resolve_from(root, bare);
    if !crate::pathutil::exists(&abs) || !crate::pathutil::is_file(&abs) {
        return false;
    }
    let src = match std::fs::read_to_string(&abs) {
        Ok(s) => s,
        Err(_) => return false,
    };
    let is_card_like = bare == "big-card.html"
        || bare.ends_with("/big-card.html")
        || bare == "segment.html"
        || bare.ends_with("/segment.html");
    if is_card_like {
        src.contains("isPremiumProfile") && src.contains("applyPremiumPost")
    } else {
        src.contains("installPremiumHook") && src.contains("PREMIUM_MOTION_START")
    }
}

// ── premiumPostPlan / premiumFrameBudget ────────────────────────────────────

#[derive(Debug, Clone)]
pub struct PremiumPostPlan {
    pub w: f64,
    pub h: f64,
    pub bloom: f64,
    pub chromatic: f64,
    pub vignette: f64,
    pub grain: f64,
    pub grain_tile: f64,
    pub seed: f64,
    pub radius: f64,
}

pub struct PostParamError(pub String);

fn bounded(name: &str, value: f64, min: f64, max: f64, integer: bool) -> Result<f64, PostParamError> {
    if !value.is_finite() || value < min || value > max {
        return Err(PostParamError(format!("{} must be finite and in [{},{}], got {}", name, crate::jsjson::format_f64(min), crate::jsjson::format_f64(max), crate::jsjson::format_f64(value))));
    }
    Ok(if integer { crate::numfmt::js_round(value) } else { value })
}

fn pick_num(opts: &Map<String, Value>, key: &str, default: f64) -> f64 {
    match opts.get(key) {
        Some(v) => js_num(Some(v)),
        None => default,
    }
}

pub fn premium_post_plan(opts: &Map<String, Value>) -> Result<PremiumPostPlan, PostParamError> {
    let w = bounded("W", pick_num(opts, "W", 1920.0), 2.0, 8192.0, true)?;
    let h = bounded("H", pick_num(opts, "H", 1080.0), 2.0, 8192.0, true)?;
    let bloom = bounded("bloom", pick_num(opts, "bloom", 0.22), 0.0, 1.0, false)?;
    let chromatic = bounded("chromatic", pick_num(opts, "chromatic", 3.0), 0.0, 64.0, false)?;
    let vignette = bounded("vignette", pick_num(opts, "vignette", 0.22), 0.0, 1.0, false)?;
    let grain = bounded("grain", pick_num(opts, "grain", 0.045), 0.0, 1.0, false)?;
    let grain_tile = bounded("grainTile", pick_num(opts, "grainTile", 1024.0), 64.0, 4096.0, true)?;
    let seed = bounded("seed", pick_num(opts, "seed", 7.0), -2147483648.0, 2147483647.0, true)?;
    let radius = bounded("radius", pick_num(opts, "radius", 10.0), 1.0, 64.0, false)?;
    Ok(PremiumPostPlan { w, h, bloom, chromatic, vignette, grain, grain_tile, seed, radius })
}

pub struct PremiumBudget {
    pub legacy_ops: f64,
    pub premium_ops: f64,
    pub ratio: f64,
    pub warn: bool,
}

impl PremiumBudget {
    pub fn to_value(&self) -> Value {
        obj(vec![
            ("legacyOps", num_value(self.legacy_ops)),
            ("premiumOps", num_value(self.premium_ops)),
            ("ratio", num_value(self.ratio)),
            ("threshold", num_value(1.25)),
            ("warn", Value::Bool(self.warn)),
            ("withinBudget", Value::Bool(!self.warn)),
            (
                "message",
                str_value(if self.warn {
                    format!("premium frame budget ratio {} exceeds 1.25", crate::numfmt::fixed3(self.ratio))
                } else {
                    String::new()
                }),
            ),
        ])
    }
}

/// premiumFrameBudget({width=1920,height=1080,...post})
pub fn premium_frame_budget(width: Option<&Value>, height: Option<&Value>, post: &Map<String, Value>) -> Result<PremiumBudget, PostParamError> {
    // {width, height, ...post} then destructure {width=1920,height=1080,...opts}
    let mut input = Map::new();
    input.insert("width".to_string(), width.cloned().unwrap_or_else(|| num_value(1920.0)));
    input.insert("height".to_string(), height.cloned().unwrap_or_else(|| num_value(1080.0)));
    for (k, v) in post {
        input.insert(k.clone(), v.clone());
    }
    let w_in = pick_num(&input, "width", 1920.0);
    let h_in = pick_num(&input, "height", 1080.0);
    let mut opts = Map::new();
    for (k, v) in &input {
        if k != "width" && k != "height" {
            opts.insert(k.clone(), v.clone());
        }
    }
    // premiumPostPlan({W: width, H: height, ...opts})
    let mut plan_opts = Map::new();
    plan_opts.insert("W".to_string(), num_value(w_in));
    plan_opts.insert("H".to_string(), num_value(h_in));
    for (k, v) in &opts {
        plan_opts.insert(k.clone(), v.clone());
    }
    let p = premium_post_plan(&plan_opts)?;
    let pixels = p.w * p.h;
    let quarter = (p.w / 8.0).ceil() * (p.h / 8.0).ceil();
    let bloom_taps = if p.bloom > 0.0 { 3.0 } else { 0.0 };
    let chromatic_passes = if p.chromatic > 0.0 { 2.0 } else { 0.0 };
    let grain_tiles = if p.grain > 0.0 { (p.w / p.grain_tile).ceil() * (p.h / p.grain_tile).ceil() } else { 0.0 };
    let legacy_ops = pixels;
    let static_amortized = if p.grain > 0.0 { (p.grain_tile * p.grain_tile + pixels * 2.0) / 300.0 } else { 0.0 };
    let premium_ops = pixels
        + quarter * (bloom_taps * p.bloom + chromatic_passes * (p.chromatic / 8.0).min(1.0))
        + pixels * (0.015 * p.vignette + 0.02 * p.grain)
        + grain_tiles * 4096.0
        + static_amortized;
    let ratio = premium_ops / legacy_ops.max(1.0);
    let warn = ratio > 1.25;
    Ok(PremiumBudget { legacy_ops, premium_ops, ratio, warn })
}

// ── validatePremiumConfig (params.premium) ──────────────────────────────────

fn issue(path: &str, message: String) -> Issue {
    Issue { code: "E_PREMIUM_CONFIG".to_string(), path: path.to_string(), message, level: "error".to_string() }
}

fn finite(v: Option<&Value>) -> bool {
    js_num(v).is_finite()
}

fn plain_object(v: &Value) -> bool {
    v.is_object()
}

fn check_keys(value: &Map<String, Value>, allowed: &[&str], path: &str, issues: &mut Vec<Issue>) {
    for key in value.keys() {
        if !allowed.contains(&key.as_str()) {
            issues.push(issue(&format!("{}.{}", path, key), format!("unknown premium field \"{}\"", key)));
        }
    }
}

fn check_number(value: Option<&Value>, path: &str, min: f64, max: f64, issues: &mut Vec<Issue>) {
    let n = js_num(value);
    if !finite(value) || n < min || n > max {
        let raw = match value {
            Some(v) => crate::jsjson::stringify(v),
            None => "undefined".to_string(),
        };
        issues.push(issue(path, format!("must be a finite number in [{},{}], got {}", crate::jsjson::format_f64(min), crate::jsjson::format_f64(max), raw)));
    }
}

fn ease_names() -> &'static [&'static str] {
    &[
        "linear", "inQuad", "outQuad", "inOutQuad", "inCubic", "outCubic", "inOutCubic", "inQuint",
        "outQuint", "inOutQuint", "inExpo", "outExpo", "inOutExpo", "inBack", "outBack", "inOutBack",
        "outElastic", "inOutElastic", "outBounce", "smooth", "smoother", "rushFrom", "rushInto",
        "thereAndBack", "steps",
    ]
}

fn check_ease(value: Option<&Value>, path: &str, issues: &mut Vec<Issue>) {
    let v = match value {
        Some(v) => v,
        None => return,
    };
    if v.is_array() {
        let arr = v.as_array().unwrap();
        if !(arr.len() == 2 || arr.len() == 4) || !arr.iter().all(|x| js_num(Some(x)).is_finite()) {
            issues.push(issue(path, format!("ease bezier array must contain 2 or 4 finite numbers, got {}", crate::jsjson::stringify(v))));
        }
        return;
    }
    if v.is_object() {
        let m = v.as_object().unwrap();
        let ok = ["x1", "y1", "x2", "y2"].iter().all(|k| js_num(m.get(*k)).is_finite());
        if !ok {
            issues.push(issue(path, format!("ease bezier object must contain finite x1/y1/x2/y2, got {}", crate::jsjson::stringify(v))));
        } else {
            let x1 = js_num(m.get("x1"));
            let x2 = js_num(m.get("x2"));
            if x1 < 0.0 || x1 > 1.0 || x2 < 0.0 || x2 > 1.0 {
                issues.push(issue(path, "cubic-bezier requires four finite controls; x1/x2 must be in [0,1]".to_string()));
            }
        }
        return;
    }
    if let Some(s) = v.as_str() {
        if !ease_names().contains(&s) {
            // motion.js rateFunc aliases: outCubic/inOutCubic... plus 'steps'; unknown name throws
            // "unknown ease" style error.
            issues.push(issue(path, format!("unknown ease \"{}\"", s)));
        }
        return;
    }
    if matches!(v, Value::Number(_)) || matches!(v, Value::Bool(_)) {
        issues.push(issue(path, format!("ease must be a name, function, bezier array or bezier object, got {}", js_string(Some(v)))));
        return;
    }
    if v.is_null() {
        issues.push(issue(path, "ease must be a name, function, bezier array or bezier object, got null".to_string()));
    }
}

fn check_spring(value: &Value, path: &str, issues: &mut Vec<Issue>) {
    if !plain_object(value) {
        issues.push(issue(path, "spring must be an object".to_string()));
        return;
    }
    let m = value.as_object().unwrap();
    check_keys(m, &["duration", "bounce", "velocity", "from", "to"], path, issues);
    if m.contains_key("duration") {
        check_number(m.get("duration"), &format!("{}.duration", path), 0.001, 32.0, issues);
    }
    if m.contains_key("bounce") {
        check_number(m.get("bounce"), &format!("{}.bounce", path), -1.0, 1.0, issues);
    }
    if m.contains_key("velocity") {
        check_number(m.get("velocity"), &format!("{}.velocity", path), -1000.0, 1000.0, issues);
    }
    if m.contains_key("from") {
        check_number(m.get("from"), &format!("{}.from", path), -1000000.0, 1000000.0, issues);
    }
    if m.contains_key("to") {
        check_number(m.get("to"), &format!("{}.to", path), -1000000.0, 1000000.0, issues);
    }
}

fn check_value(value: &Value, path: &str, issues: &mut Vec<Issue>) {
    if let Some(arr) = value.as_array() {
        for (i, v) in arr.iter().enumerate() {
            check_value(v, &format!("{}[{}]", path, i), issues);
        }
        return;
    }
    if let Some(m) = value.as_object() {
        for (k, v) in m {
            check_value(v, &format!("{}.{}", path, k), issues);
        }
        return;
    }
    if !matches!(value, Value::Number(_) | Value::String(_) | Value::Bool(_) | Value::Null) {
        issues.push(issue(path, "track values must be finite scalars, arrays or plain objects".to_string()));
    }
}

fn check_track(value: &Value, path: &str, issues: &mut Vec<Issue>) {
    let arr = match value.as_array() {
        Some(a) if !a.is_empty() => a,
        _ => {
            issues.push(issue(path, "track must be a non-empty keyframe array".to_string()));
            return;
        }
    };
    for (i, point) in arr.iter().enumerate() {
        let p = format!("{}[{}]", path, i);
        if let Some(tup) = point.as_array() {
            if !(tup.len() == 2 || tup.len() == 3) || !js_num(tup.first()).is_finite() {
                issues.push(issue(&p, "track tuple must be [t, value] or [t, value, ease]".to_string()));
                continue;
            }
            if tup.len() == 3 {
                check_ease(tup.get(2), &format!("{}[2]", p), issues);
            }
            check_value(&tup[1], &format!("{}[1]", p), issues);
            continue;
        }
        let ok = point.is_object() && point.get("t").is_some() && point.get("v").is_some() && js_num(point.get("t")).is_finite();
        if !ok {
            issues.push(issue(&p, "track object must contain finite t and v".to_string()));
            continue;
        }
        if let Some(e) = point.get("ease") {
            check_ease(Some(e), &format!("{}.ease", p), issues);
        }
        if let Some(v) = point.get("v") {
            check_value(v, &format!("{}.v", p), issues);
        }
    }
}

fn check_scalar_track(value: &Value, path: &str, issues: &mut Vec<Issue>) {
    check_track(value, path, issues);
    if let Some(arr) = value.as_array() {
        for (i, point) in arr.iter().enumerate() {
            let v = if let Some(t) = point.as_array() { t.get(1) } else { point.get("v") };
            let ok = v.map(|x| matches!(x, Value::Number(_)) && js_num(Some(x)).is_finite()).unwrap_or(false);
            if !ok {
                issues.push(issue(&format!("{}[{}]", path, i), "motion track value must be a finite number".to_string()));
            }
        }
    }
}

fn check_motion(value: &Value, path: &str, issues: &mut Vec<Issue>) {
    if !plain_object(value) {
        issues.push(issue(path, "must be an object".to_string()));
        return;
    }
    let m = value.as_object().unwrap();
    check_keys(m, &["ease", "spring", "track", "transition", "transitionDur", "transitionAmp", "from", "to", "color"], path, issues);
    if m.contains_key("ease") {
        check_ease(m.get("ease"), &format!("{}.ease", path), issues);
    }
    if let Some(sp) = m.get("spring") {
        check_spring(sp, &format!("{}.spring", path), issues);
    }
    if let Some(tr) = m.get("track") {
        check_scalar_track(tr, &format!("{}.track", path), issues);
    }
    if let Some(t) = m.get("transition") {
        if !matches!(t.as_str(), Some("none" | "slam" | "whip" | "glitch" | "fade")) {
            issues.push(issue(&format!("{}.transition", path), "must be one of none|slam|whip|glitch|fade".to_string()));
        }
    }
    if m.contains_key("transitionDur") {
        check_number(m.get("transitionDur"), &format!("{}.transitionDur", path), 0.001, 32.0, issues);
    }
    if m.contains_key("transitionAmp") {
        check_number(m.get("transitionAmp"), &format!("{}.transitionAmp", path), 0.0, 16.0, issues);
    }
    if m.contains_key("from") {
        check_number(m.get("from"), &format!("{}.from", path), -1000000.0, 1000000.0, issues);
    }
    if m.contains_key("to") {
        check_number(m.get("to"), &format!("{}.to", path), -1000000.0, 1000000.0, issues);
    }
    if let Some(c) = m.get("color") {
        if !matches!(c, Value::String(s) if s.chars().count() <= 64) {
            issues.push(issue(&format!("{}.color", path), "must be a CSS color string <=64 chars".to_string()));
        }
    }
}

fn check_grid(g: &Value, path: &str, issues: &mut Vec<Issue>) {
    if let Some(arr) = g.as_array() {
        let ok = arr.len() == 2 && arr.iter().all(|n| {
            let x = js_num(Some(n));
            x.is_finite() && x.fract() == 0.0 && x > 0.0
        });
        if !ok {
            issues.push(issue(path, "must be [rows,cols] positive integers".to_string()));
        }
    } else if let Some(m) = g.as_object() {
        let ok = |k: &str| {
            let x = js_num(m.get(k));
            x.is_finite() && x.fract() == 0.0 && x > 0.0
        };
        if !ok("rows") || !ok("cols") {
            issues.push(issue(path, "must be an object with positive integer rows/cols".to_string()));
        }
    } else {
        issues.push(issue(path, "must be an object with positive integer rows/cols".to_string()));
    }
}

fn check_stagger(s: &Value, path: &str, issues: &mut Vec<Issue>) {
    if !plain_object(s) {
        issues.push(issue(path, "stagger must be an object".to_string()));
        return;
    }
    let m = s.as_object().unwrap();
    check_keys(m, &["from", "lagRatio", "total", "ease", "grid", "seed"], path, issues);
    if let Some(f) = m.get("from") {
        if !matches!(f.as_str(), Some("start" | "center" | "edges" | "random")) {
            issues.push(issue(&format!("{}.from", path), "must be start|center|edges|random".to_string()));
        }
    }
    if m.contains_key("lagRatio") {
        check_number(m.get("lagRatio"), &format!("{}.lagRatio", path), 0.0, 1.0, issues);
    }
    if m.contains_key("total") {
        check_number(m.get("total"), &format!("{}.total", path), 0.001, 1024.0, issues);
    }
    if m.contains_key("ease") {
        check_ease(m.get("ease"), &format!("{}.ease", path), issues);
    }
    if m.contains_key("seed") {
        check_number(m.get("seed"), &format!("{}.seed", path), -2147483648.0, 2147483647.0, issues);
    }
    if let Some(g) = m.get("grid") {
        check_grid(g, &format!("{}.grid", path), issues);
    }
}

pub fn validate_premium_config(config: &Value, path: &str) -> Vec<Issue> {
    let mut issues = Vec::new();
    if config.is_null() {
        return issues;
    }
    if !config.is_object() {
        return vec![issue(path, "premium config must be an object".to_string())];
    }
    let m = config.as_object().unwrap();
    check_keys(
        m,
        &["text", "stagger", "post", "seam", "carrier", "card", "exitStart", "spring", "track", "transition", "transitionDur", "transitionAmp", "color"],
        path,
        &mut issues,
    );
    if let Some(text) = m.get("text") {
        let p = format!("{}.text", path);
        if !plain_object(text) {
            issues.push(issue(&p, "text config must be an object".to_string()));
        } else {
            let tm = text.as_object().unwrap();
            check_keys(tm, &["unit", "ease", "tracking", "scaleFrom", "skewFrom", "duration", "spring", "track", "stagger"], &p, &mut issues);
            if let Some(u) = tm.get("unit") {
                if !matches!(u.as_str(), Some("line" | "word" | "char")) {
                    issues.push(issue(&format!("{}.unit", p), "must be line|word|char".to_string()));
                }
            }
            if tm.contains_key("ease") {
                check_ease(tm.get("ease"), &format!("{}.ease", p), &mut issues);
            }
            if let Some(tracking) = tm.get("tracking") {
                if let Some(arr) = tracking.as_array() {
                    if arr.len() != 2 || !arr.iter().all(|x| js_num(Some(x)).is_finite()) {
                        issues.push(issue(&format!("{}.tracking", p), "must be a number or [from,to] finite pair".to_string()));
                    }
                } else {
                    check_number(Some(tracking), &format!("{}.tracking", p), -2.0, 2.0, &mut issues);
                }
            }
            if tm.contains_key("scaleFrom") {
                check_number(tm.get("scaleFrom"), &format!("{}.scaleFrom", p), 0.0, 4.0, &mut issues);
            }
            if tm.contains_key("skewFrom") {
                check_number(tm.get("skewFrom"), &format!("{}.skewFrom", p), -4.0, 4.0, &mut issues);
            }
            if tm.contains_key("duration") {
                check_number(tm.get("duration"), &format!("{}.duration", p), 0.001, 32.0, &mut issues);
            }
            if let Some(sp) = tm.get("spring") {
                check_spring(sp, &format!("{}.spring", p), &mut issues);
            }
            if let Some(tr) = tm.get("track") {
                check_scalar_track(tr, &format!("{}.track", p), &mut issues);
            }
            if let Some(st) = tm.get("stagger") {
                check_stagger(st, &format!("{}.stagger", p), &mut issues);
            }
        }
    }
    if let Some(st) = m.get("stagger") {
        check_stagger(st, &format!("{}.stagger", path), &mut issues);
    }
    if let Some(post) = m.get("post") {
        let p = format!("{}.post", path);
        if !plain_object(post) {
            issues.push(issue(&p, "post config must be an object".to_string()));
        } else {
            let pm = post.as_object().unwrap();
            check_keys(pm, &["W", "H", "bloom", "chromatic", "vignette", "grain", "grainTile", "seed", "radius"], &p, &mut issues);
            let mut opts = Map::new();
            opts.insert("W".to_string(), num_value(1920.0));
            opts.insert("H".to_string(), num_value(1080.0));
            for (k, v) in pm {
                opts.insert(k.clone(), v.clone());
            }
            if let Err(e) = premium_post_plan(&opts) {
                issues.push(issue(&p, e.0));
            }
        }
    }
    if let Some(seam) = m.get("seam") {
        let p = format!("{}.seam", path);
        if !plain_object(seam) {
            issues.push(issue(&p, "seam must be an object".to_string()));
        } else {
            let sm = seam.as_object().unwrap();
            check_keys(sm, &["entry", "exit"], &p, &mut issues);
            for side in ["entry", "exit"] {
                let v = match sm.get(side) {
                    Some(v) => v,
                    None => continue,
                };
                let vp = format!("{}.{}", p, side);
                if !plain_object(v) {
                    issues.push(issue(&vp, "seam side must be an object".to_string()));
                    continue;
                }
                let vm = v.as_object().unwrap();
                check_keys(vm, &["direction", "speed", "carrier"], &vp, &mut issues);
                if let Some(d) = vm.get("direction") {
                    if !matches!(d.as_str(), Some("left" | "right" | "up" | "down")) {
                        issues.push(issue(&format!("{}.direction", vp), "must be left|right|up|down".to_string()));
                    }
                }
                if vm.contains_key("speed") {
                    check_number(vm.get("speed"), &format!("{}.speed", vp), 0.001, 32.0, &mut issues);
                }
                if let Some(c) = vm.get("carrier") {
                    let ok = matches!(c, Value::String(s) if !trim_js(s).is_empty() && s.chars().count() <= 64);
                    if !ok {
                        issues.push(issue(&format!("{}.carrier", vp), "must be a non-empty string <=64 chars".to_string()));
                    }
                }
            }
        }
    }
    for key in ["carrier", "card"] {
        if let Some(v) = m.get(key) {
            check_motion(v, &format!("{}.{}", path, key), &mut issues);
        }
    }
    if m.contains_key("exitStart") {
        check_number(m.get("exitStart"), &format!("{}.exitStart", path), 0.0, 1.0, &mut issues);
    }
    if let Some(sp) = m.get("spring") {
        check_spring(sp, &format!("{}.spring", path), &mut issues);
    }
    if let Some(tr) = m.get("track") {
        check_track(tr, &format!("{}.track", path), &mut issues);
    }
    if let Some(t) = m.get("transition") {
        if !matches!(t.as_str(), Some("none" | "slam" | "whip" | "glitch" | "fade")) {
            issues.push(issue(&format!("{}.transition", path), "must be one of none|slam|whip|glitch|fade".to_string()));
        }
    }
    if m.contains_key("transitionDur") {
        check_number(m.get("transitionDur"), &format!("{}.transitionDur", path), 0.001, 32.0, &mut issues);
    }
    if m.contains_key("transitionAmp") {
        check_number(m.get("transitionAmp"), &format!("{}.transitionAmp", path), 0.0, 16.0, &mut issues);
    }
    if let Some(c) = m.get("color") {
        if !matches!(c, Value::String(s) if s.chars().count() <= 64) {
            issues.push(issue(&format!("{}.color", path), "must be a CSS color string <=64 chars".to_string()));
        }
    }
    let _ = (is_motion_level, TRANSITION_NAMES, truthy);
    issues
}
