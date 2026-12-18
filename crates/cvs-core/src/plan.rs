//! plan.mjs orchestrator: buildPlanFromSpec (normalize → validate → assertPages →
//! asset hashes → timeline/plan → premium rewrite → hashes/warnings).

use crate::hashing::{
    brand_logo_hash, font_set_identity, page_content_hash, resolve_asset_hashes, segment_hash,
    toolchain_fingerprint, vo_to_caption_doc, CacheKind, HashContext, SegmentHashOpts,
};
use crate::jsval::{
    get, get_path, js_num, js_string, num_value, obj, str_value, to_fixed, truthy, truthy_opt,
};
use crate::pathutil::{exists, resolve_cwd, resolve_from};
use crate::premium::{
    append_premium_page, premium_frame_budget, premium_page_supported, strip_legacy_profile_params,
};
use crate::spec::{
    is_absolute_url, normalize_spec, render_profile, spec_duration, spec_to_timeline, validate_spec_with_authored,
};
use crate::timeline::{build_plan, PlanError};
use crate::transitions::{
    build_seam_ledger, is_motion_level, motion_profile_transition, seam_continuity_issues,
    transition_initial_xy,
};
use crate::Issue;
use serde_json::{Map, Value};
use std::collections::HashMap;

pub const PLAN_VERSION: i64 = 2;

pub struct BuiltPlan {
    pub plan: Value,
    pub spec: Value,
    pub issues: Vec<Issue>,
}

fn assert_pages(spec: &Value, root: &str, ctx: &HashContext) -> Vec<Issue> {
    let mut missing: Vec<Issue> = Vec::new();
    let fonts_css = crate::pathutil::join_path(&crate::pathutil::join_path(root, "shared"), "fonts.css");
    if exists(&fonts_css) {
        let fonts = font_set_identity(ctx);
        if !fonts.ok {
            missing.push(Issue {
                code: "E_FONT_SET_MISMATCH".to_string(),
                path: "shared/fonts".to_string(),
                level: "error".to_string(),
                message: format!(
                    "font bytes do not match fonts.lock.json (expected {}, actual {}, missing {}); run node scripts/build-fonts.mjs or restore the locked bundle",
                    fonts.expected.clone().unwrap_or_else(|| "-".to_string()),
                    if fonts.actual.is_empty() { "-".to_string() } else { fonts.actual.clone() },
                    fonts.missing.len()
                ),
            });
        }
    }
    let mut pages: Vec<(String, Option<Value>)> = Vec::new();
    pages.push(("opening.page".to_string(), get_path(spec, &["opening", "page"]).cloned()));
    if let Some(Value::Array(rounds)) = get(spec, "rounds") {
        for (i, r) in rounds.iter().enumerate() {
            pages.push((format!("rounds[{}].card.page", i), get_path(r, &["card", "page"]).cloned()));
            pages.push((format!("rounds[{}].style.page", i), get_path(r, &["style", "page"]).cloned()));
        }
    }
    pages.push(("moreCard.page".to_string(), get_path(spec, &["moreCard", "page"]).cloned()));
    pages.push(("flash.page".to_string(), get_path(spec, &["flash", "page"]).cloned()));
    pages.push(("ending.page".to_string(), get_path(spec, &["ending", "page"]).cloned()));
    for (label, page) in &pages {
        let page = match page {
            Some(v) if truthy(v) => v,
            _ => continue,
        };
        if is_absolute_url(&js_string(Some(page))) {
            continue;
        }
        let p = js_string(Some(page)).split('?').next().unwrap_or("").to_string();
        if !exists(&resolve_from(root, &p)) {
            missing.push(Issue {
                code: "E_PAGE_MISSING".to_string(),
                path: label.clone(),
                level: "error".to_string(),
                message: format!(
                    "page not found: {} (resolved from --root \"{}\"; run from the project root or pass --root <dir> containing {})",
                    p, root, p
                ),
            });
        }
    }
    if let Some(Value::Array(assets)) = get(spec, "assets") {
        for (i, a) in assets.iter().enumerate() {
            let p = match get(a, "path").and_then(|v| v.as_str()) {
                Some(s) => s.split('?').next().unwrap_or("").split('#').next().unwrap_or("").to_string(),
                None => String::new(),
            };
            if p.is_empty() || is_absolute_url(&p) {
                continue;
            }
            if !exists(&resolve_from(root, &p)) {
                missing.push(Issue {
                    code: "E_ASSET_MISSING".to_string(),
                    path: format!("assets[{}].path", i),
                    level: "error".to_string(),
                    message: format!("asset not found: {}", p),
                });
            }
        }
    }
    let mut scanned: std::collections::HashSet<String> = std::collections::HashSet::new();
    for (_, page) in &pages {
        let page = match page {
            Some(v) if truthy(v) => v,
            _ => continue,
        };
        if is_absolute_url(&js_string(Some(page))) {
            continue;
        }
        let p = js_string(Some(page)).split('?').next().unwrap_or("").to_string();
        if scanned.contains(&p) || !exists(&resolve_from(root, &p)) {
            continue;
        }
        scanned.insert(p.clone());
        let mut seen: Vec<String> = Vec::new();
        let mut bare = Some(Vec::new());
        let _ = page_content_hash(ctx, &p, &mut seen, 0, &mut bare, CacheKind::Legacy, None);
        if let Some(b) = bare {
            for item in b {
                missing.push(Issue {
                    code: "E_PAGE_BARE".to_string(),
                    path: format!("page {}", p),
                    level: "error".to_string(),
                    message: format!("bare module import escapes segmentHash (zero-dep invariant violated): {}", item),
                });
            }
        }
    }
    missing
}

fn seam_direction_issues(plan: &Value) -> Vec<Issue> {
    let mut issues = Vec::new();
    let segments: Vec<Value> = match get(plan, "segments") {
        Some(Value::Array(a)) => a.clone(),
        _ => Vec::new(),
    };
    let meta = get(plan, "meta").cloned().unwrap_or(Value::Null);
    let meta_motion = get(&meta, "motion");
    let fallback = if is_motion_level(meta_motion) {
        js_string(meta_motion)
    } else {
        "standard".to_string()
    };
    let entry = |seg: &Value| -> (String, String, f64, f64) {
        let level = if is_motion_level(get(seg, "motion")) {
            js_string(get(seg, "motion"))
        } else {
            fallback.clone()
        };
        let transition = motion_profile_transition(&level).to_string();
        let (x, y) = transition_initial_xy(&transition);
        (level, transition, x, y)
    };
    for i in 0..segments.len().saturating_sub(1) {
        let a = entry(&segments[i]);
        let b = entry(&segments[i + 1]);
        if a.2 == b.2 && a.3 == b.3 {
            continue;
        }
        let fmt = |v: &(String, String, f64, f64)| {
            format!("{}/{}({},{})", v.0, v.1, to_fixed(v.2, 2), to_fixed(v.3, 2))
        };
        let id_a = js_string(get(&segments[i], "id"));
        let id_b = js_string(get(&segments[i + 1], "id"));
        issues.push(Issue {
            code: "W_SEAM_DIRECTION".to_string(),
            path: format!("{}→{}", id_a, id_b),
            level: "warn".to_string(),
            message: format!(
                "seam motion vector mismatch: {} next to {} — unify look.motion or the per-segment style.motion (or accept the cut); --strict blocks this seam",
                fmt(&a),
                fmt(&b)
            ),
        });
    }
    issues
}

fn modify_plan_meta(plan: &mut Value, key: &str, value: Value) {
    if let Some(m) = plan.as_object_mut().and_then(|m| m.get_mut("meta")).and_then(|m| m.as_object_mut()) {
        m.insert(key.to_string(), value);
    }
}

fn modify_plan_spec(plan: &mut Value, key: &str, value: Value) {
    if let Some(m) = plan.as_object_mut().and_then(|m| m.get_mut("spec")).and_then(|m| m.as_object_mut()) {
        m.insert(key.to_string(), value);
    }
}

pub fn build_plan_from_spec(input: &Value, root: &str, out_dir: Option<&str>, check_pages: bool) -> Result<BuiltPlan, PlanError> {
    let norm = normalize_spec(input).map_err(PlanError::msg)?;
    let mut spec = norm.value;
    let authored_by = norm.authored_by;
    let root_abs = resolve_cwd(root);
    let ctx = HashContext::new(&root_abs);

    let mut issues = validate_spec_with_authored(&mut spec, &authored_by);
    if check_pages {
        issues.extend(assert_pages(&spec, &root_abs, &ctx));
    }
    let asset_res = resolve_asset_hashes(&spec, &root_abs);
    issues.extend(asset_res.issues.clone());

    let errors: Vec<&Issue> = issues.iter().filter(|i| i.level == "error").collect();
    let warnings: Vec<Issue> = issues.iter().filter(|i| i.level == "warn").cloned().collect();
    if !errors.is_empty() {
        let msg = format!(
            "invalid spec:\n  - {}",
            errors.iter().map(|x| format!("[{}] {}: {}", x.code, x.path, x.message)).collect::<Vec<_>>().join("\n  - ")
        );
        return Err(PlanError { code: Some("SPEC_INVALID".to_string()), message: msg, issues });
    }

    let mut timeline = spec_to_timeline(&spec, Some(&root_abs), out_dir);
    // V3: beat source binding (only when audio.beats present)
    if truthy_opt(get_path(&spec, &["audio", "beats"])) {
        let beat_bgm = get_path(&spec, &["audio", "bgm"]).cloned();
        let beat_bgm_asset = beat_bgm.as_ref().and_then(|bgm| {
            let aid = get(bgm, "assetId").filter(|v| truthy(v))?;
            let aid_s = js_string(Some(aid));
            get(&spec, "assets")
                .and_then(|a| a.as_array())
                .and_then(|arr| arr.iter().find(|a| get(a, "id").map(|v| js_string(Some(v))) == Some(aid_s.clone())).cloned())
        });
        let beat_source_path = beat_bgm_asset
            .as_ref()
            .and_then(|a| get(a, "path").filter(|v| truthy(v)).map(|v| js_string(Some(v))))
            .or_else(|| beat_bgm.as_ref().and_then(|b| get(b, "path").filter(|v| truthy(v)).map(|v| js_string(Some(v)))));
        if let Some(p) = beat_source_path {
            if let Some(h) = asset_res.hashes.get(&p) {
                if let Some(meta) = timeline.as_object_mut().and_then(|m| m.get_mut("meta")).and_then(|m| m.as_object_mut()) {
                    meta.insert("expectedBeatSourceSha256".to_string(), str_value(h.clone()));
                }
            }
        }
    }
    let mut plan = build_plan(&timeline, &root_abs, out_dir)?;
    let profile = render_profile(&spec);

    if profile == "legacy" {
        if let Some(Value::Array(segments)) = plan.as_object_mut().and_then(|m| m.get_mut("segments")) {
            for s in segments.iter_mut() {
                if let Some(page) = s.get("page").map(|v| js_string(Some(v))) {
                    let stripped = strip_legacy_profile_params(&page);
                    if let Some(m) = s.as_object_mut() {
                        m.insert("page".to_string(), str_value(stripped));
                    }
                }
            }
        }
    } else {
        let unsupported: Vec<Value> = match get(&plan, "segments") {
            Some(Value::Array(a)) => a
                .iter()
                .filter(|s| {
                    let page = get(s, "page").map(|v| js_string(Some(v))).unwrap_or_default();
                    !premium_page_supported(&root_abs, &page)
                })
                .cloned()
                .collect(),
            _ => Vec::new(),
        };
        if !unsupported.is_empty() {
            let prem_issues: Vec<Issue> = unsupported
                .iter()
                .map(|s| {
                    let page = js_string(get(s, "page"));
                    Issue {
                        code: "E_PREMIUM_PAGE".to_string(),
                        path: format!("segment {}", js_string(get(s, "id"))),
                        level: "error".to_string(),
                        message: format!(
                            "premium profile cannot render unsupported page \"{}\"; add the shared premium hook or use legacy",
                            page
                        ),
                    }
                })
                .collect();
            let msg = format!(
                "invalid spec:\n  - {}",
                prem_issues.iter().map(|x| format!("[{}] {}: {}", x.code, x.path, x.message)).collect::<Vec<_>>().join("\n  - ")
            );
            return Err(PlanError { code: Some("SPEC_INVALID".to_string()), message: msg, issues: prem_issues });
        }
    }

    if let Some(m) = plan.as_object_mut() {
        m.insert("version".to_string(), num_value(PLAN_VERSION as f64));
        m.insert("generatedBy".to_string(), str_value("templates/plan.mjs"));
    }
    let toolchain = toolchain_fingerprint(&ctx, profile);
    modify_plan_meta(&mut plan, "toolchain", str_value(toolchain));

    // plan.spec
    let meta = get(&plan, "meta").cloned().unwrap_or(Value::Null);
    let plan_meta_motion = match get(&meta, "motion") {
        Some(v) if truthy(v) => v.clone(),
        _ => Value::Null,
    };
    let plan_meta_accent = match get(&meta, "accent") {
        Some(v) if truthy(v) => v.clone(),
        _ => Value::Null,
    };
    let copy = obj(vec![
        ("title", match get(&meta, "copyTitle") { Some(v) if truthy(v) => v.clone(), _ => Value::Null }),
        ("sub", match get(&meta, "copySub") { Some(v) if truthy(v) => v.clone(), _ => Value::Null }),
        ("cta", match get(&meta, "copyCta") { Some(v) if truthy(v) => v.clone(), _ => Value::Null }),
    ]);
    let assets_list: Vec<Value> = match get(&spec, "assets") {
        Some(Value::Array(a)) => a.clone(),
        _ => Vec::new(),
    };
    let mut spec_assets: Vec<Value> = Vec::new();
    for a in &assets_list {
        let path_s = js_string(get(a, "path"));
        let actual: Option<Value> = asset_res.hashes.get(&path_s).filter(|s| !s.is_empty()).map(|s| str_value(s.clone()));
        let hash_val = if let Some(v) = actual {
            v
        } else if let Some(v) = get(a, "hash").filter(|v| truthy(v)) {
            v.clone()
        } else if let Some(v) = get(a, "sha256").filter(|v| truthy(v)) {
            v.clone()
        } else {
            Value::Null
        };
        if get(a, "kind").and_then(|v| v.as_str()) == Some("audio") {
            let mut m = a.as_object().cloned().unwrap_or_default();
            m.insert("hash".to_string(), hash_val);
            spec_assets.push(Value::Object(m));
        } else {
            let mut m = Map::new();
            if let Some(id) = get(a, "id") {
                m.insert("id".to_string(), id.clone());
            }
            m.insert("hash".to_string(), hash_val);
            m.insert(
                "kind".to_string(),
                match get(a, "kind") {
                    Some(v) if truthy(v) => v.clone(),
                    _ => Value::Null,
                },
            );
            m.insert(
                "path".to_string(),
                match get(a, "path") {
                    Some(v) if truthy(v) => v.clone(),
                    _ => Value::Null,
                },
            );
            spec_assets.push(Value::Object(m));
        }
    }
    let patches_val = match get(&spec, "patches") {
        Some(v) if truthy(v) => v.clone(),
        _ => Value::Array(vec![]),
    };
    let plan_spec = obj(vec![
        ("version", num_value(crate::spec::SPEC_VERSION as f64)),
        ("engine", num_value(crate::spec::ENGINE_VERSION as f64)),
        ("authoredBy", str_value(authored_by.clone())),
        ("duration", num_value(spec_duration(&spec))),
        ("look", get(&spec, "look").cloned().unwrap_or(Value::Null)),
        ("format", get(&spec, "format").cloned().unwrap_or(Value::Null)),
        ("audio", get(&spec, "audio").cloned().unwrap_or(Value::Null)),
        ("motion", plan_meta_motion),
        ("accent", plan_meta_accent),
        ("copy", copy),
        ("assets", Value::Array(spec_assets)),
        ("patches", patches_val),
    ]);
    if let Some(m) = plan.as_object_mut() {
        m.insert("spec".to_string(), plan_spec);
    }

    if profile == "premium" {
        modify_plan_meta(&mut plan, "profile", str_value("premium"));
        modify_plan_spec(&mut plan, "profile", str_value("premium"));
        // fresh premium page cache (already separate; clear to be safe)
        ctx.premium_page_cache.borrow_mut().clear();
        let mut premium_by_id: HashMap<String, Value> = HashMap::new();
        let empty_obj = || obj(vec![]);
        let prem_or_empty = |path: &[&str]| -> Value {
            match get_path(&spec, path) {
                Some(v) if truthy(v) => v.clone(),
                _ => empty_obj(),
            }
        };
        premium_by_id.insert("00-opening".to_string(), prem_or_empty(&["opening", "params", "premium"]));
        premium_by_id.insert("99-more".to_string(), prem_or_empty(&["moreCard", "params", "premium"]));
        premium_by_id.insert("99-ending".to_string(), prem_or_empty(&["ending", "params", "premium"]));
        if let Some(Value::Array(rounds)) = get(&spec, "rounds") {
            for r in rounds {
                let rid = js_string(get(r, "id"));
                let card_cfg = match get_path(r, &["card", "params", "premium"]) {
                    Some(v) if truthy(v) => v.clone(),
                    _ => empty_obj(),
                };
                let style_cfg = match get_path(r, &["style", "params", "premium"]) {
                    Some(v) if truthy(v) => v.clone(),
                    _ => empty_obj(),
                };
                premium_by_id.insert(format!("{}-card", rid.clone()), card_cfg);
                premium_by_id.insert(format!("{}-style", rid), style_cfg);
            }
        }
        let flash_cfg = prem_or_empty(&["flash", "params", "premium"]);
        let flash_count = js_num(get_path(&spec, &["structure", "flash", "count"]));
        let mut i = 0usize;
        while (i as f64) < flash_count {
            premium_by_id.insert(format!("f{:02}", i + 1), flash_cfg.clone());
            i += 1;
        }
        let mut new_segments: Vec<Value> = Vec::new();
        if let Some(Value::Array(segments)) = get(&plan, "segments") {
            for s in segments {
                let id = js_string(get(s, "id"));
                let config = premium_by_id.get(&id).cloned().unwrap_or_else(|| obj(vec![]));
                let mut m = s.as_object().cloned().unwrap_or_default();
                let page = append_premium_page(&js_string(get(s, "page")), &config);
                m.insert("page".to_string(), str_value(page.clone()));
                if let Some(Value::Array(args)) = m.get_mut("renderArgs") {
                    if let Some(pos) = args.iter().position(|v| v.as_str() == Some("--page")) {
                        if pos + 1 < args.len() {
                            args[pos + 1] = str_value(page.clone());
                        }
                    }
                }
                m.insert("premium".to_string(), config.clone());
                if let Some(seam) = get(&config, "seam") {
                    if truthy(seam) {
                        m.insert("seam".to_string(), seam.clone());
                    }
                }
                new_segments.push(Value::Object(m));
            }
        }
        if let Some(m) = plan.as_object_mut() {
            m.insert("segments".to_string(), Value::Array(new_segments));
        }
    }

    // plan.warnings = validateSpec warnings (code, path, message)
    let mut plan_warnings: Vec<Value> = warnings
        .iter()
        .map(|w| obj(vec![("code", str_value(w.code.clone())), ("path", str_value(w.path.clone())), ("message", str_value(w.message.clone()))]))
        .collect();
    // seamDirectionIssues
    let seam_issues = seam_direction_issues(&plan);
    for s in &seam_issues {
        issues.push(s.clone());
        plan_warnings.push(obj(vec![
            ("code", str_value(s.code.clone())),
            ("path", str_value(s.path.clone())),
            ("message", str_value(s.message.clone())),
        ]));
    }
    if let Some(m) = plan.as_object_mut() {
        m.insert("warnings".to_string(), Value::Array(plan_warnings.clone()));
    }
    if profile == "premium" {
        let segments: Vec<Value> = match get(&plan, "segments") {
            Some(Value::Array(a)) => a.clone(),
            _ => Vec::new(),
        };
        let ledger = build_seam_ledger(&segments);
        let premium_seam = seam_continuity_issues(&ledger);
        let mut seam_values: Vec<Value> = Vec::new();
        for s in &premium_seam {
            let v = obj(vec![
                ("code", str_value(s.code)),
                ("path", str_value(s.path.clone())),
                ("level", str_value(s.level)),
                ("message", str_value(s.message.clone())),
            ]);
            seam_values.push(v);
            issues.push(Issue {
                code: s.code.to_string(),
                path: s.path.clone(),
                message: s.message.clone(),
                level: s.level.to_string(),
            });
            plan_warnings.push(obj(vec![
                ("code", str_value(s.code)),
                ("path", str_value(s.path.clone())),
                ("message", str_value(s.message.clone())),
                ("level", str_value(s.level)),
            ]));
        }
        if let Some(m) = plan.as_object_mut() {
            m.insert("seamLedger".to_string(), Value::Array(ledger.clone()));
            m.insert("seamIssues".to_string(), Value::Array(seam_values));
        }
        // premiumBudget
        let fmt_w = get_path(&spec, &["format", "width"]).cloned();
        let fmt_h = get_path(&spec, &["format", "height"]).cloned();
        let mut budgets: Vec<(f64, Value)> = Vec::new();
        for s in &segments {
            let post: Map<String, Value> = match get_path(s, &["premium", "post"]) {
                Some(Value::Object(m)) => m.clone(),
                _ => Map::new(),
            };
            let b = premium_frame_budget(fmt_w.as_ref(), fmt_h.as_ref(), &post)
                .map_err(|e| PlanError { code: Some("E_POST_PARAM".to_string()), message: e.0, issues: Vec::new() })?;
            budgets.push((b.ratio, b.to_value()));
        }
        if !budgets.is_empty() {
            let mut best_idx = 0usize;
            for i in 1..budgets.len() {
                if budgets[i].0 > budgets[best_idx].0 {
                    best_idx = i;
                }
            }
            let best = budgets[best_idx].1.clone();
            let warn = get(&best, "warn").map(truthy).unwrap_or(false);
            let ratio = js_num(get(&best, "ratio"));
            if let Some(m) = plan.as_object_mut() {
                m.insert("premiumBudget".to_string(), best);
            }
            if warn {
                let w = Issue {
                    code: "W_PREMIUM_BUDGET".to_string(),
                    path: "render.profile".to_string(),
                    message: format!("premium frame budget ratio {} exceeds 1.25; reduce post intensity", crate::numfmt::fixed3(ratio)),
                    level: "warn".to_string(),
                };
                issues.push(w.clone());
                plan_warnings.push(obj(vec![
                    ("code", str_value(w.code)),
                    ("path", str_value(w.path)),
                    ("message", str_value(w.message)),
                ]));
            }
        }
    }
    if let Some(m) = plan.as_object_mut() {
        m.insert("warnings".to_string(), Value::Array(plan_warnings));
    }

    // blur / filters
    let blur = match get_path(&spec, &["render", "motionBlur"]) {
        Some(Value::String(s)) => match s.as_str() {
            "weak" => "1 1",
            "normal" => "1 2 1",
            "strong" => "1 2 3 2 1",
            _ => "",
        },
        _ => "",
    };
    modify_plan_meta(&mut plan, "blur", str_value(blur));
    let filters_val = match get_path(&spec, &["look", "filters"]) {
        Some(v) if truthy(v) => v.clone(),
        _ => Value::Array(vec![]),
    };
    modify_plan_meta(&mut plan, "filters", filters_val.clone());

    let logo_hash = brand_logo_hash(&spec, &root_abs);
    let mut asset_by_id: HashMap<String, Value> = HashMap::new();
    if let Some(Value::Array(assets)) = get(&spec, "assets") {
        for a in assets {
            if let Some(id) = get(a, "id").and_then(|v| v.as_str()) {
                asset_by_id.insert(id.to_string(), a.clone());
            }
        }
    }
    let mut round_by_style_id: HashMap<String, Value> = HashMap::new();
    if let Some(Value::Array(rounds)) = get(&spec, "rounds") {
        for r in rounds {
            if let Some(Value::String(id)) = get(r, "id") {
                round_by_style_id.insert(format!("{}-style", id), r.clone());
            }
        }
    }
    let caption_doc: Option<Value> = if matches!(get_path(&spec, &["render", "captions", "enabled"]), Some(Value::Bool(true)))
        && matches!(get_path(&spec, &["audio", "vo"]), Some(Value::Array(a)) if !a.is_empty())
    {
        Some(vo_to_caption_doc(&spec).map_err(PlanError::msg)?)
    } else {
        None
    };
    let asset_hashes_for_hash: Vec<Value> = assets_list
        .iter()
        .map(|a| {
            let path_s = js_string(get(a, "path"));
            if let Some(h) = asset_res.hashes.get(&path_s).filter(|s| !s.is_empty()) {
                return str_value(h.clone());
            }
            if let Some(v) = get(a, "hash").filter(|v| truthy(v)) {
                return v.clone();
            }
            if let Some(v) = get(a, "sha256").filter(|v| truthy(v)) {
                return v.clone();
            }
            Value::Null
        })
        .collect();
    let cache_kind = if profile == "premium" { CacheKind::Premium } else { CacheKind::Legacy };

    let meta_snapshot = get(&plan, "meta").cloned().unwrap_or(Value::Null);
    let mut segments: Vec<Value> = match get(&plan, "segments") {
        Some(Value::Array(a)) => a.clone(),
        _ => Vec::new(),
    };
    for s in segments.iter_mut() {
        let mut m = s.as_object().cloned().unwrap_or_default();
        if !blur.is_empty() {
            if let Some(Value::Array(args)) = m.get_mut("renderArgs") {
                args.push(str_value("--motion-blur"));
                args.push(str_value(blur));
            }
        }
        let filters_len = filters_val.as_array().map(|a| a.len()).unwrap_or(0);
        if filters_len > 0 {
            let json = crate::jsjson::stringify(&filters_val);
            if let Some(Value::Array(args)) = m.get_mut("renderArgs") {
                args.push(str_value("--filters"));
                args.push(str_value(json));
            }
        }
        let sid = js_string(m.get("id"));
        if let Some(round) = round_by_style_id.get(&sid) {
            if let Some(video) = get_path(round, &["style", "video"]) {
                if truthy(video) {
                    let aid = get(video, "assetId").cloned().unwrap_or(Value::Null);
                    let asset = aid.as_str().and_then(|id| asset_by_id.get(id));
                    let asset_path = match asset.and_then(|a| get(a, "path")).filter(|v| truthy(v)) {
                        Some(v) => js_string(Some(v)).split('?').next().unwrap_or("").split('#').next().unwrap_or("").to_string(),
                        None => String::new(),
                    };
                    let asset_hash = if let Some(h) = asset_res.hashes.get(&asset_path).filter(|s| !s.is_empty()) {
                        str_value(h.clone())
                    } else if let Some(v) = asset.and_then(|a| get(a, "hash")).filter(|v| truthy(v)) {
                        v.clone()
                    } else if let Some(v) = asset.and_then(|a| get(a, "sha256")).filter(|v| truthy(v)) {
                        v.clone()
                    } else {
                        Value::Null
                    };
                    let start_n = js_num(get(video, "start"));
                    let start = if start_n == 0.0 || start_n.is_nan() { 0.0 } else { start_n };
                    let speed_n = js_num(get(video, "speed"));
                    let speed = if speed_n == 0.0 || speed_n.is_nan() { 1.0 } else { speed_n };
                    let fit = match get(video, "fit").filter(|v| truthy(v)) {
                        Some(v) => v.clone(),
                        None => str_value("cover"),
                    };
                    let opacity_n = js_num(get(video, "opacity"));
                    let opacity = if opacity_n.is_finite() { opacity_n } else { 1.0 };
                    let blend = match get(video, "blend").filter(|v| truthy(v)) {
                        Some(v) => v.clone(),
                        None => str_value("normal"),
                    };
                    let video_val = obj(vec![
                        ("assetId", aid.clone()),
                        ("assetPath", str_value(asset_path.clone())),
                        ("assetHash", asset_hash),
                        ("start", num_value(start)),
                        ("speed", num_value(speed)),
                        ("fit", fit),
                        ("opacity", num_value(opacity)),
                        ("blend", blend),
                    ]);
                    m.insert("video".to_string(), video_val.clone());
                    let vjson = crate::jsjson::stringify(&video_val);
                    if let Some(Value::Array(args)) = m.get_mut("renderArgs") {
                        args.push(str_value("--video-asset"));
                        args.push(str_value(asset_path));
                        args.push(str_value("--video-config"));
                        args.push(str_value(vjson));
                    }
                }
            }
        }
        if let Some(doc) = &caption_doc {
            let start = match js_num(get(s, "start")) {
                x if x == 0.0 || x.is_nan() => 0.0,
                x => x,
            };
            let duration = match js_num(get(s, "duration")) {
                x if x == 0.0 || x.is_nan() => {
                    let fps = js_num(get(&meta_snapshot, "fps"));
                    let fps = if fps == 0.0 || fps.is_nan() { 30.0 } else { fps };
                    js_num(get(s, "frames")) / fps
                }
                x => x,
            };
            let end = start + duration;
            let cues: Vec<Value> = doc
                .get("segments")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter(|cue| {
                            let ce = js_num(get(cue, "end"));
                            let cs = js_num(get(cue, "start"));
                            ce > start && cs < end
                        })
                        .cloned()
                        .collect()
                })
                .unwrap_or_default();
            if !cues.is_empty() {
                let mut options_map = match get_path(&spec, &["render", "captions"]) {
                    Some(Value::Object(o)) => o.clone(),
                    _ => Map::new(),
                };
                options_map.insert("enabled".to_string(), Value::Bool(true));
                let config = obj(vec![
                    ("enabled", Value::Bool(true)),
                    ("offset", num_value(start)),
                    ("cues", Value::Array(cues)),
                    ("options", Value::Object(options_map)),
                ]);
                let cjson = crate::jsjson::stringify(&config);
                if let Some(Value::Array(args)) = m.get_mut("renderArgs") {
                    args.push(str_value("--caption-config"));
                    args.push(str_value(cjson));
                }
            }
        }
        *s = Value::Object(m);
        // pageHash
        let page = js_string(get(s, "page"));
        let mut seen: Vec<String> = Vec::new();
        let mut bare: Option<Vec<String>> = None;
        let page_hash = page_content_hash(&ctx, &page, &mut seen, 0, &mut bare, cache_kind, Some(profile))?;
        if let Some(mm) = s.as_object_mut() {
            mm.insert("pageHash".to_string(), str_value(page_hash));
        }
        let hash_opts = SegmentHashOpts {
            ctx: &ctx,
            root: Some(&root_abs),
            logo_hash: if logo_hash.is_empty() { None } else { Some(&logo_hash) },
            cache_kind,
            asset_hashes: Some(&asset_hashes_for_hash),
            render_hash: false,
        };
        let h = segment_hash(s, &meta_snapshot, &spec, &hash_opts)?;
        if let Some(mm) = s.as_object_mut() {
            mm.insert("hash".to_string(), str_value(h));
        }
        if get(s, "effectiveDuration").is_some() {
            let hash_opts_rh = SegmentHashOpts {
                ctx: &ctx,
                root: Some(&root_abs),
                logo_hash: if logo_hash.is_empty() { None } else { Some(&logo_hash) },
                cache_kind,
                asset_hashes: Some(&asset_hashes_for_hash),
                render_hash: true,
            };
            let rh = segment_hash(s, &meta_snapshot, &spec, &hash_opts_rh)?;
            if let Some(mm) = s.as_object_mut() {
                mm.insert("renderHash".to_string(), str_value(rh));
            }
        }
    }
    if let Some(m) = plan.as_object_mut() {
        m.insert("segments".to_string(), Value::Array(segments.clone()));
        if let Some(stats) = m.get_mut("stats").and_then(|s| s.as_object_mut()) {
            stats.insert("hashed".to_string(), num_value(segments.len() as f64));
        }
    }

    let _ = font_set_identity;
    Ok(BuiltPlan { plan, spec, issues })
}

pub fn compile(input: &Value, root: &str, out_dir: Option<&str>) -> Result<Value, PlanError> {
    Ok(build_plan_from_spec(input, root, out_dir, true)?.plan)
}
