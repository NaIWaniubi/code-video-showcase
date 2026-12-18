//! plan.mjs hashing & identity layer: pageContentHash, fontSetIdentity,
//! rendererIdentity, toolchainFingerprint, renderIdentity, segmentHash,
//! resolveAssetHashes, brandLogoHash, voToCaptionDoc.

use crate::filters::{filter_stack_identity, normalize_filter_stack};
use crate::jsval::{
    cmp_js_strings, get, get_path, js_num, js_string, num_value, obj, str_value, to_fixed, trim_js,
    truthy, truthy_opt,
};
use crate::pathutil::{
    basename, dirname, exists, is_file, join_path, relative, resolve_cwd, resolve_from, sep_str,
};
use crate::premium::validate_premium_config;
use crate::spec::{is_absolute_url, resolve_flash_each};
use crate::timeline::PlanError;
use crate::transitions::{is_motion_level, motion_profile_transition, transition_initial_xy};
use crate::urlparams::UrlSearchParams;
use crate::Issue;
use regex::Regex;
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use std::cell::RefCell;
use std::collections::HashMap;
use std::path::Path;
use std::sync::OnceLock;

pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(bytes);
    let digest = h.finalize();
    let mut s = String::with_capacity(64);
    for b in digest {
        s.push_str(&format!("{:02x}", b));
    }
    s
}

pub fn sha16(s: &str) -> String {
    let h = sha256_hex(s.as_bytes());
    h[..16].to_string()
}

pub fn sha16_bytes(bytes: &[u8]) -> String {
    let h = sha256_hex(bytes);
    h[..16].to_string()
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum CacheKind {
    Legacy,
    Premium,
}

pub struct HashContext {
    pub root: String,
    pub cwd: String,
    pub page_cache: RefCell<HashMap<String, String>>,
    pub premium_page_cache: RefCell<HashMap<String, String>>,
    pub font_memo: RefCell<HashMap<String, FontIdentity>>,
    pub toolchain_cache: RefCell<HashMap<String, String>>,
    pub allow_system_fonts: bool,
}

impl HashContext {
    pub fn new(root: &str) -> Self {
        let cwd = crate::pathutil::cwd_string();
        let allow_system_fonts = std::env::var("CVS_ALLOW_SYSTEM_FONTS").map(|v| v == "1").unwrap_or(false);
        Self {
            root: root.to_string(),
            cwd,
            page_cache: RefCell::new(HashMap::new()),
            premium_page_cache: RefCell::new(HashMap::new()),
            font_memo: RefCell::new(HashMap::new()),
            toolchain_cache: RefCell::new(HashMap::new()),
            allow_system_fonts,
        }
    }
}

fn cache_ref<'a>(ctx: &'a HashContext, kind: CacheKind) -> &'a RefCell<HashMap<String, String>> {
    match kind {
        CacheKind::Legacy => &ctx.page_cache,
        CacheKind::Premium => &ctx.premium_page_cache,
    }
}

fn text_source_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)\.(?:js|mjs|html|css|json)$").unwrap())
}

pub fn is_text_source(abs: &str) -> bool {
    text_source_re().is_match(abs)
}

fn font_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)\.(woff2?|ttf|otf)$").unwrap())
}

/// stripPremiumMarkers(bytes)
pub fn strip_premium_markers(bytes: &[u8]) -> Vec<u8> {
    let text = String::from_utf8_lossy(bytes);
    let lines: Vec<&str> = text.split('\n').collect();
    let mut out: Vec<&str> = Vec::new();
    let mut i = 0usize;
    while i < lines.len() {
        let marker = trim_js(lines[i]);
        if marker == "/* PREMIUM_MOTION_REPLACE" {
            let mut original: Vec<&str> = Vec::new();
            i += 1;
            while i < lines.len() && trim_js(lines[i]) != "*/" {
                original.push(lines[i]);
                i += 1;
            }
            i += 1;
            while i < lines.len() && trim_js(lines[i]) != "/* PREMIUM_MOTION_REPLACE_END */" {
                i += 1;
            }
            out.extend(original);
            i += 1;
            continue;
        }
        if marker == "/* PREMIUM_MOTION_START */" {
            while i < lines.len() && trim_js(lines[i]) != "/* PREMIUM_MOTION_END */" {
                i += 1;
            }
            i += 1;
            continue;
        }
        out.push(lines[i]);
        i += 1;
    }
    out.join("\n").into_bytes()
}

// ── localRefs ───────────────────────────────────────────────────────────────

struct RefRegexes {
    imports: Vec<Regex>,
    resources: Vec<Regex>,
}

fn ref_regexes() -> &'static RefRegexes {
    static RE: OnceLock<RefRegexes> = OnceLock::new();
    RE.get_or_init(|| RefRegexes {
        imports: vec![
            Regex::new(r#"(?-u:\b)from\s+['"]([^'"]+)['"]"#).unwrap(),
            Regex::new(r#"(?-u:\b)import\s+['"]([^'"]+)['"]"#).unwrap(),
            Regex::new(r#"(?-u:\b)import\s*\(\s*['"]([^'"]+)['"]\s*\)"#).unwrap(),
            Regex::new(r#"@import\s+(?:url\()?['"]?([^'")\s]+)['"]?\)?"#).unwrap(),
        ],
        resources: vec![
            Regex::new(r#"(?i)<link[^>]+href=["']([^"']+)["']"#).unwrap(),
            Regex::new(r#"(?i)<script[^>]+src=["']([^"']+)["']"#).unwrap(),
            Regex::new(r#"url\(\s*['"]?([^'")\s]+)['"]?\)"#).unwrap(),
            Regex::new(r#"(?i)<img[^>]+src=["']([^"']+)["']"#).unwrap(),
            Regex::new(r#"(?i)<img[^>]+srcset=["']([^"']+)["']"#).unwrap(),
            Regex::new(r#"(?i)<(?:video|audio|source)[^>]+(?:src|poster)=["']([^"']+)["']"#).unwrap(),
        ],
    })
}

pub fn local_refs(text: &str) -> (Vec<String>, Vec<String>) {
    let re = ref_regexes();
    let grab = |patterns: &[Regex]| -> Vec<String> {
        let mut seen = std::collections::HashSet::new();
        let mut out = Vec::new();
        for pat in patterns {
            for caps in pat.captures_iter(text) {
                if let Some(m) = caps.get(1) {
                    let s = m.as_str().to_string();
                    if seen.insert(s.clone()) {
                        out.push(s);
                    }
                }
            }
        }
        out
    };
    let imports = grab(&re.imports);
    let resources = grab(&re.resources);
    (imports, resources)
}

// ── fontSetIdentity ─────────────────────────────────────────────────────────

#[derive(Debug, Clone)]
pub struct FontIdentity {
    pub ok: bool,
    pub hash: String,
    pub expected: Option<String>,
    pub actual: String,
    pub missing: Vec<String>,
}

fn platform_name() -> &'static str {
    if cfg!(windows) {
        "win32"
    } else if cfg!(target_os = "macos") {
        "darwin"
    } else {
        "linux"
    }
}

fn arch_name() -> &'static str {
    match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        "x86" => "ia32",
        other => other,
    }
}

fn env_ci(name: &str) -> Option<String> {
    for (k, v) in std::env::vars() {
        if k.eq_ignore_ascii_case(name) {
            return Some(v);
        }
    }
    None
}

fn mtime_ms(meta: &std::fs::Metadata) -> f64 {
    match meta.modified() {
        Ok(t) => match t.duration_since(std::time::UNIX_EPOCH) {
            Ok(d) => d.as_secs() as f64 * 1000.0 + d.subsec_nanos() as f64 / 1_000_000.0,
            Err(_) => 0.0,
        },
        Err(_) => 0.0,
    }
}

fn ctime_ms(meta: &std::fs::Metadata) -> f64 {
    match meta.created() {
        Ok(t) => match t.duration_since(std::time::UNIX_EPOCH) {
            Ok(d) => d.as_secs() as f64 * 1000.0 + d.subsec_nanos() as f64 / 1_000_000.0,
            Err(_) => 0.0,
        },
        Err(_) => 0.0,
    }
}

fn font_stat_signature(font_dir: &str, names: &[String]) -> String {
    let mut rows: Vec<String> = Vec::new();
    for name in names {
        let p = join_path(font_dir, name);
        match std::fs::metadata(&p) {
            Ok(m) => {
                rows.push(format!(
                    "{}:{}:{}:{}",
                    name,
                    m.len(),
                    crate::jsjson::format_f64(mtime_ms(&m)),
                    crate::jsjson::format_f64(ctime_ms(&m))
                ));
            }
            Err(_) => rows.push(format!("{}:missing", name)),
        }
    }
    rows.join("|")
}

fn join_native(a: &str, b: &str) -> String {
    if cfg!(windows) {
        join_path(a, b)
    } else {
        let _ = join_path;
        format!("{}/{}", a.trim_end_matches('/'), b.trim_start_matches('/'))
    }
}

pub fn font_set_identity(ctx: &HashContext) -> FontIdentity {
    let abs_root = resolve_cwd(&ctx.root);
    let font_dir = join_native(&join_native(&abs_root, "shared"), "fonts");
    let lock_path = join_native(&join_native(&abs_root, "shared"), "fonts.lock.json");
    let lock: Option<Value> = std::fs::read(&lock_path).ok().and_then(|b| serde_json::from_slice(&b).ok());
    let has_dir = crate::pathutil::is_dir(&font_dir);
    let mut names: Vec<String> = Vec::new();
    if let Some(lock_v) = &lock {
        if let Some(arr) = lock_v.get("files").and_then(|f| f.as_array()) {
            for f in arr {
                let n = match f.get("name") {
                    None | Some(Value::Null) => String::new(),
                    Some(v) => js_string(Some(v)),
                };
                if !n.is_empty() && font_re().is_match(&n) {
                    names.push(n);
                }
            }
        }
    }
    if names.is_empty() && has_dir {
        if let Ok(rd) = std::fs::read_dir(&font_dir) {
            for ent in rd.flatten() {
                if let Some(n) = ent.file_name().to_str() {
                    if font_re().is_match(n) {
                        names.push(n.to_string());
                    }
                }
            }
        }
    }
    names.sort_by(|a, b| cmp_js_strings(a, b));
    let lock_is_ok = lock.as_ref().map(|l| l.is_object()).unwrap_or(false);
    if !lock_is_ok || names.is_empty() {
        if ctx.allow_system_fonts {
            let locale = std::env::var("LANG").ok().filter(|s| !s.is_empty())
                .or_else(|| std::env::var("LC_ALL").ok().filter(|s| !s.is_empty()))
                .unwrap_or_default();
            return FontIdentity {
                ok: true,
                hash: format!("system:{}:{}:{}", platform_name(), arch_name(), locale),
                expected: None,
                actual: String::new(),
                missing: Vec::new(),
            };
        }
        return FontIdentity {
            ok: false,
            hash: "missing-font-lock".to_string(),
            expected: None,
            actual: String::new(),
            missing: names.clone(),
        };
    }
    let lock = lock.unwrap();
    let lock_raw = match std::fs::read(&lock_path) {
        Ok(b) => b,
        Err(_) => Vec::new(),
    };
    let sig = font_stat_signature(&font_dir, &names);
    let key = format!("{}|{}|{}", abs_root, sha256_hex(&lock_raw), sig);
    if let Some(cached) = ctx.font_memo.borrow().get(&key) {
        return cached.clone();
    }
    let mut rows: Vec<(String, u64, String)> = Vec::new();
    let mut missing: Vec<String> = Vec::new();
    for name in &names {
        let p = join_path(&font_dir, name);
        match std::fs::read(&p) {
            Ok(buf) => {
                let len = buf.len() as u64;
                rows.push((name.clone(), len, sha256_hex(&buf)));
            }
            Err(_) => missing.push(name.clone()),
        }
    }
    let joined = rows
        .iter()
        .map(|(n, b, h)| format!("{}\t{}\t{}", n, b, h))
        .collect::<Vec<_>>()
        .join("\n");
    let set_sha = sha256_hex(joined.as_bytes());
    let total_bytes: u64 = rows.iter().map(|(_, b, _)| *b).sum();
    let expected = match lock.get("setSha256") {
        Some(v) if truthy(v) => js_string(Some(v)),
        _ => String::new(),
    };
    let count_check = match lock.get("count") {
        Some(v) if truthy(v) => js_num(Some(v)),
        _ => names.len() as f64,
    };
    let ok = missing.is_empty() && (rows.len() as f64) == count_check && (expected.is_empty() || expected == set_sha);
    let result = FontIdentity {
        ok,
        hash: if ok { set_sha.clone() } else { format!("invalid:{}:missing={}", set_sha, missing.len()) },
        expected: if expected.is_empty() { None } else { Some(expected) },
        actual: set_sha,
        missing,
    };
    let _ = total_bytes;
    ctx.font_memo.borrow_mut().insert(key, result.clone());
    result
}

// ── pageContentHash ─────────────────────────────────────────────────────────

const ROOT_PREFIXES: &[&str] = &["templates/", "shared/", "assets/", "content/"];

fn profile_from_query(page_path: &str) -> Option<String> {
    let parts: Vec<&str> = page_path.split('?').collect();
    let q = parts.get(1).copied().unwrap_or("");
    let sp = UrlSearchParams::parse(q);
    sp.get("profile")
}

pub fn page_content_hash(
    ctx: &HashContext,
    page_path: &str,
    seen: &mut Vec<String>,
    depth: u32,
    bare: &mut Option<Vec<String>>,
    cache_kind: CacheKind,
    profile_arg: Option<&str>,
) -> Result<String, PlanError> {
    let bare_path = page_path.split('?').next().unwrap_or("").split('#').next().unwrap_or("");
    if bare_path.is_empty() {
        return Ok("none".to_string());
    }
    if is_absolute_url(bare_path) {
        return Ok(format!("remote-uncacheable:{}", bare_path));
    }
    let abs = resolve_from(&ctx.root, bare_path);
    if seen.contains(&abs) {
        return Ok("cycle".to_string());
    }
    seen.push(abs.clone());
    if !exists(&abs) || !is_file(&abs) {
        seen.pop();
        return Ok(format!("missing:{}", bare_path));
    }
    {
        let cached = cache_ref(ctx, cache_kind).borrow().get(&abs).cloned();
        if let Some(h) = cached {
            seen.pop();
            return Ok(h);
        }
    }
    if depth >= 64 {
        return Err(PlanError::with_code(
            "E_PAGE_DEPTH",
            format!("E_PAGE_DEPTH: local dependency chain exceeds 64 levels at {}; simplify the page graph before rendering", bare_path),
        ));
    }
    let raw_bytes = std::fs::read(&abs).map_err(|e| PlanError::msg(format!("read {}: {}", abs, e)))?;
    let query_profile = profile_from_query(page_path);
    let requested_profile: Option<String> = match profile_arg {
        Some(p) if !p.is_empty() => Some(p.to_string()),
        _ => query_profile.clone(),
    };
    let bytes: Vec<u8> = if requested_profile.as_deref() == Some("premium") || !is_text_source(&abs) {
        raw_bytes
    } else {
        strip_premium_markers(&raw_bytes)
    };
    let own = sha256_hex(&bytes);
    let text = String::from_utf8_lossy(&bytes).into_owned();

    let norm_rel = relative(&ctx.root, &abs).replace('\\', "/");
    if norm_rel == "shared/fonts.css" {
        let fonts = font_set_identity(ctx);
        let h = sha16(&format!("{}|fonts:{}", own, fonts.hash));
        cache_ref(ctx, cache_kind).borrow_mut().insert(abs.clone(), h.clone());
        seen.pop();
        return Ok(h);
    }
    let (imports, resources) = local_refs(&text);
    if let Some(bvec) = bare.as_mut() {
        for r in &imports {
            if r.is_empty() || is_absolute_url(r) || r.starts_with("data:") || r.starts_with('.') || r.starts_with('/') {
                continue;
            }
            if ROOT_PREFIXES.iter().any(|p| r.starts_with(p)) {
                continue;
            }
            bvec.push(format!("{} → {}", norm_rel, r));
        }
    }
    let mut all_refs: Vec<String> = Vec::with_capacity(imports.len() + resources.len());
    all_refs.extend(imports.iter().cloned());
    all_refs.extend(resources.iter().cloned());
    let pass_profile: Option<String> = match profile_arg {
        Some(p) if !p.is_empty() => Some(p.to_string()),
        _ => query_profile.clone(),
    };
    let mut deps: Vec<String> = Vec::new();
    for r in &all_refs {
        if r.is_empty() || is_absolute_url(r) || r.starts_with("data:") {
            continue;
        }
        if !(r.starts_with('.') || r.starts_with('/') || ROOT_PREFIXES.iter().any(|p| r.starts_with(p))) {
            continue;
        }
        let rel: String = if let Some(stripped) = r.strip_prefix('/') {
            stripped.to_string()
        } else if ROOT_PREFIXES.iter().any(|p| r.starts_with(p)) {
            r.clone()
        } else {
            let dir = dirname(&abs);
            let resolved = resolve_from(&dir, r);
            relative(&ctx.root, &resolved)
        };
        let h = page_content_hash(
            ctx,
            &rel,
            seen,
            depth + 1,
            bare,
            cache_kind,
            pass_profile.as_deref(),
        )?;
        if !h.is_empty() && !h.starts_with("cycle") {
            deps.push(format!("{}:{}", rel.replace('\\', "/"), h));
        }
    }
    deps.sort_by(|a, b| cmp_js_strings(a, b));
    let out = sha16(&format!("{}|{}", own, deps.join("|")));
    cache_ref(ctx, cache_kind).borrow_mut().insert(abs.clone(), out.clone());
    seen.pop();
    Ok(out)
}

// ── executable / toolchain fingerprint ──────────────────────────────────────

fn env_nonempty(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|s| !s.is_empty())
}

fn path_delimiter() -> char {
    if cfg!(windows) {
        ';'
    } else {
        ':'
    }
}

pub fn resolve_on_path(cwd: &str, name: &str) -> Option<String> {
    if name.is_empty() || name.contains('/') || name.contains('\\') {
        return None;
    }
    let path_env = std::env::var("PATH").unwrap_or_default();
    let mut dirs: Vec<String> = Vec::new();
    if cfg!(windows) {
        dirs.push(cwd.to_string());
    }
    for d in path_env.split(path_delimiter()) {
        let t = d.trim().trim_matches('"');
        if !t.is_empty() {
            dirs.push(t.to_string());
        }
    }
    let exts: Vec<String> = if cfg!(windows) {
        let pathext = std::env::var("PATHEXT").unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".to_string());
        pathext.split(';').filter(|s| !s.is_empty()).map(|s| s.to_string()).collect()
    } else {
        vec![String::new()]
    };
    for dir in dirs {
        for ext in &exts {
            let candidate = join_path(&dir, &format!("{}{}", name, ext));
            if is_file(&candidate) {
                return Some(candidate);
            }
        }
    }
    None
}

pub fn resolve_executable(name: &str, cwd: &str) -> Option<String> {
    if name.is_empty() {
        return None;
    }
    let s = name.to_string();
    if s.contains('/') || s.contains('\\') {
        Some(resolve_cwd(&s))
    } else {
        Some(resolve_on_path(cwd, &s).unwrap_or(s))
    }
}

pub fn browser_candidates(cwd: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let add = |p: &str, out: &mut Vec<String>| {
        if p.is_empty() {
            return;
        }
        let resolved = if !exists(p) {
            resolve_on_path(cwd, p).unwrap_or_else(|| p.to_string())
        } else {
            p.to_string()
        };
        if !resolved.is_empty() && exists(&resolved) && !out.contains(&resolved) {
            out.push(resolved);
        }
    };
    if let Some(v) = env_nonempty("CHROME_EXE") {
        add(&v, &mut out);
    }
    if let Some(v) = env_nonempty("PUPPETEER_EXECUTABLE_PATH") {
        add(&v, &mut out);
    }
    if cfg!(windows) {
        let roots = [env_ci("PROGRAMFILES"), env_ci("PROGRAMFILES(X86)"), env_ci("LOCALAPPDATA")];
        for r in roots.into_iter().flatten() {
            if r.is_empty() {
                continue;
            }
            add(&join_path(&r, "Google\\Chrome\\Application\\chrome.exe"), &mut out);
            add(&join_path(&r, "Google\\Chrome Beta\\Application\\chrome.exe"), &mut out);
            add(&join_path(&r, "Microsoft\\Edge\\Application\\msedge.exe"), &mut out);
            add(&join_path(&r, "Chromium\\Application\\chrome.exe"), &mut out);
        }
    } else if cfg!(target_os = "macos") {
        add("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", &mut out);
        add("/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge", &mut out);
        add("/Applications/Chromium.app/Contents/MacOS/Chromium", &mut out);
    } else {
        let home = std::env::var("HOME").unwrap_or_default();
        if !home.is_empty() {
            add(&format!("{}/.local/opt/chrome-for-testing/chrome-linux64/chrome", home), &mut out);
        }
        for p in ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/snap/bin/chromium"] {
            add(p, &mut out);
        }
    }
    out
}

fn find_package_dir(cwd: &str, pkg: &str) -> Option<String> {
    let mut starts: Vec<String> = vec![join_path(cwd, "templates")];
    let mut cur = Some(resolve_cwd(cwd));
    while let Some(dir) = cur {
        starts.push(dir.clone());
        let parent = dirname(&dir);
        if parent == dir || parent.is_empty() {
            break;
        }
        cur = Some(parent);
    }
    for base in starts {
        let pkg_dir = join_path(&join_path(&base, "node_modules"), pkg);
        if is_file(&join_path(&pkg_dir, "browsers.json")) {
            return Some(pkg_dir);
        }
    }
    None
}

fn playwright_executable(cwd: &str) -> Option<(String, String)> {
    for pkg in ["playwright", "playwright-core"] {
        let pkg_dir = match find_package_dir(cwd, pkg) {
            Some(d) => d,
            None => continue,
        };
        let browsers_path = join_path(&pkg_dir, "browsers.json");
        let raw = match std::fs::read(&browsers_path) {
            Ok(b) => b,
            Err(_) => continue,
        };
        let json: Value = match serde_json::from_slice(&raw) {
            Ok(v) => v,
            Err(_) => continue,
        };
        let browsers = match json.get("browsers").and_then(|b| b.as_array()) {
            Some(a) => a,
            None => continue,
        };
        let mut revision: Option<String> = None;
        for b in browsers {
            if b.get("name").and_then(|v| v.as_str()) == Some("chromium") {
                revision = b.get("revision").map(|v| js_string(Some(v)));
                break;
            }
        }
        let rev = match revision {
            Some(r) => r,
            None => continue,
        };
        let registry_root = match env_nonempty("PLAYWRIGHT_BROWSERS_PATH") {
            Some(v) if v != "0" => v,
            _ => {
                if cfg!(windows) {
                    match env_ci("LOCALAPPDATA") {
                        Some(v) if !v.is_empty() => join_path(&v, "ms-playwright"),
                        _ => {
                            let home = std::env::var("HOME").or_else(|_| std::env::var("USERPROFILE")).unwrap_or_default();
                            join_path(&home, "AppData\\Local\\ms-playwright")
                        }
                    }
                } else if cfg!(target_os = "macos") {
                    let home = std::env::var("HOME").unwrap_or_default();
                    join_path(&home, "Library\\Caches\\ms-playwright")
                } else {
                    let home = std::env::var("HOME").unwrap_or_default();
                    join_path(&home, ".cache/ms-playwright")
                }
            }
        };
        let platform = if cfg!(windows) {
            if cfg!(target_arch = "aarch64") { "win-arm64" } else { "win-x64" }
        } else if cfg!(target_os = "macos") {
            if cfg!(target_arch = "aarch64") { "mac-arm64" } else { "mac-x64" }
        } else if cfg!(target_arch = "aarch64") {
            "linux-arm64"
        } else {
            "linux-x64"
        };
        let parts: Option<Vec<&str>> = match platform {
            "win-x64" => Some(vec!["chrome-win64", "chrome.exe"]),
            "win-arm64" => Some(vec!["chrome-win64", "chrome.exe"]),
            "linux-x64" => Some(vec!["chrome-linux64", "chrome"]),
            "linux-arm64" => Some(vec!["chrome-linux-arm64", "chrome"]),
            "mac-x64" => Some(vec!["chrome-mac-x64", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"]),
            "mac-arm64" => Some(vec!["chrome-mac-arm64", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"]),
            _ => None,
        };
        let parts = match parts {
            Some(p) => p,
            None => continue,
        };
        let mut exe = join_path(&registry_root, &format!("chromium-{}", rev));
        for part in parts {
            exe = join_path(&exe, part);
        }
        return Some((pkg.to_string(), exe));
    }
    None
}

fn executable_identity(exe: Option<&str>) -> String {
    let e = match exe {
        None => return "missing".to_string(),
        Some(e) => e,
    };
    match std::fs::metadata(e) {
        Ok(meta) => {
            let mtime = mtime_ms(&meta).trunc();
            format!("{}:{}:{}", e, meta.len(), crate::jsjson::format_f64(mtime))
        }
        Err(_) => format!("{}:missing", e),
    }
}

fn run_command_capture(exe: &str, args: &[&str]) -> Option<(Option<i32>, String)> {
    let mut cmd = std::process::Command::new(exe);
    cmd.args(args);
    cmd.stdin(std::process::Stdio::null());
    cmd.stdout(std::process::Stdio::piped());
    cmd.stderr(std::process::Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    match cmd.output() {
        Ok(out) => Some((out.status.code(), String::from_utf8_lossy(&out.stdout).into_owned())),
        Err(_) => None,
    }
}

fn executable_version(exe: Option<&str>, args: &[&str]) -> String {
    let e = match exe {
        None => return "missing".to_string(),
        Some(e) => e,
    };
    let stdout = match run_command_capture(e, args) {
        Some((_, s)) => s,
        None => String::new(),
    };
    let trimmed = trim_js(&stdout);
    let first = trimmed.split('\n').next().unwrap_or("");
    let line = if first.is_empty() { basename(e) } else { first.to_string() };
    let line: String = line.chars().take(120).collect();
    format!("{}@{}", e, line)
}

fn python_toolchain(cwd: &str) -> String {
    let py = env_nonempty("PYTHON").unwrap_or_else(|| if cfg!(windows) { "python".to_string() } else { "python3".to_string() });
    let exe = resolve_executable(&py, cwd);
    let version = executable_version(exe.as_deref(), &["--version"]);
    let mut numerics = "no-numpy-scipy".to_string();
    if let Some(e) = &exe {
        if let Some((Some(0), stdout)) = run_command_capture(e, &["-c", "import numpy,scipy; print(numpy.__version__, scipy.__version__)"]) {
            let t = trim_js(&stdout);
            numerics = t.chars().take(80).collect();
        }
    }
    format!("{};numerics={}", version, numerics)
}

fn node_version() -> String {
    match run_command_capture("node", &["-v"]) {
        Some((Some(0), stdout)) => {
            let t = trim_js(&stdout);
            t.strip_prefix('v').unwrap_or(t).to_string()
        }
        _ => String::new(),
    }
}

const RENDER_IDENTITY_FILES: &[&str] = &[
    "templates/render-segment.mjs",
    "templates/cdp.mjs",
    "templates/concat-and-encode.sh",
    "templates/synth_audio.py",
    "templates/plan.mjs",
    "templates/spec.mjs",
];

pub fn renderer_identity(ctx: &HashContext, legacy_strip: bool) -> String {
    let mut h = Sha256::new();
    for rel in RENDER_IDENTITY_FILES {
        let p = join_path(&ctx.cwd, rel);
        match std::fs::read(&p) {
            Ok(bytes) => {
                h.update(rel.as_bytes());
                if legacy_strip && is_text_source(rel) {
                    h.update(strip_premium_markers(&bytes));
                } else {
                    h.update(&bytes);
                }
            }
            Err(_) => {
                h.update(rel.as_bytes());
                h.update(b"missing");
            }
        }
    }
    let digest = h.finalize();
    let mut s = String::with_capacity(64);
    for b in digest {
        s.push_str(&format!("{:02x}", b));
    }
    s[..16].to_string()
}

pub fn toolchain_fingerprint(ctx: &HashContext, profile: &str) -> String {
    if let Some(v) = ctx.toolchain_cache.borrow().get(profile) {
        return v.clone();
    }
    let renderer = if profile == "premium" {
        renderer_identity(ctx, false)
    } else {
        renderer_identity(ctx, true)
    };
    let mut version_cache: HashMap<String, String> = HashMap::new();
    let mut ver = |exe: Option<&str>| -> String {
        match exe {
            None => "missing".to_string(),
            Some(e) => {
                if let Some(v) = version_cache.get(e) {
                    return v.clone();
                }
                let v = executable_identity(Some(e));
                version_cache.insert(e.to_string(), v.clone());
                v
            }
        }
    };
    let seg_name = env_nonempty("FFMPEG_EXE").unwrap_or_else(|| "ffmpeg".to_string());
    let seg_exe = resolve_executable(&seg_name, &ctx.cwd);
    let final_name = env_nonempty("FFMPEG")
        .or_else(|| env_nonempty("FFMPEG_EXE"))
        .unwrap_or_else(|| "ffmpeg".to_string());
    let final_exe = resolve_executable(&final_name, &ctx.cwd);
    let probe_name = env_nonempty("FFPROBE").unwrap_or_else(|| "ffprobe".to_string());
    let probe_exe = resolve_executable(&probe_name, &ctx.cwd);
    let ffmpeg_str = format!("seg={};final={};probe={}", ver(seg_exe.as_deref()), ver(final_exe.as_deref()), ver(probe_exe.as_deref()));

    let configured = match env_nonempty("CHROME_EXE") {
        Some(v) => resolve_executable(&v, &ctx.cwd),
        None => None,
    };
    let pw = playwright_executable(&ctx.cwd);
    let candidates = browser_candidates(&ctx.cwd);
    let fallback = candidates.first().cloned();
    let browser_str = format!(
        "configured={};playwright={};fallback={};renderer={}",
        ver(configured.as_deref()),
        match &pw {
            Some((pkg, exe)) => format!("{}:{}", pkg, ver(Some(exe))),
            None => "not-installed".to_string(),
        },
        ver(fallback.as_deref()),
        renderer
    );
    let python = python_toolchain(&ctx.cwd);
    let node_v = node_version();
    let value = format!("node{};python={}|ffmpeg{}|{}", node_v, python, ffmpeg_str, browser_str);
    ctx.toolchain_cache.borrow_mut().insert(profile.to_string(), value.clone());
    value
}

// ── asset hashing ───────────────────────────────────────────────────────────

pub struct AssetRes {
    pub issues: Vec<Issue>,
    pub hashes: HashMap<String, String>,
}

fn canonicalize_clean(p: &str) -> Option<String> {
    let c = std::fs::canonicalize(p).ok()?;
    let s = c.to_string_lossy().to_string();
    if cfg!(windows) {
        if let Some(stripped) = s.strip_prefix("\\\\?\\") {
            return Some(stripped.to_string());
        }
    }
    Some(s)
}

pub fn resolve_asset_hashes(spec: &Value, root: &str) -> AssetRes {
    let mut issues = Vec::new();
    let mut hashes = HashMap::new();
    let assets: Vec<Value> = match get(spec, "assets") {
        Some(Value::Array(a)) => a.clone(),
        _ => Vec::new(),
    };
    for (i, a) in assets.iter().enumerate() {
        let path_v = get(a, "path").and_then(|v| v.as_str());
        let path_s = match path_v {
            Some(s) if !is_absolute_url(s) => s,
            _ => continue,
        };
        let bare = path_s.split('?').next().unwrap_or("").split('#').next().unwrap_or("");
        let abs = resolve_from(root, bare);
        if !is_file(&abs) {
            continue;
        }
        if let (Some(root_real), Some(file_real)) = (canonicalize_clean(root), canonicalize_clean(&abs)) {
            let prefix = format!("{}{}", root_real, sep_str());
            if file_real != root_real && !file_real.starts_with(&prefix) {
                issues.push(Issue {
                    code: "E_ASSET_PATH".to_string(),
                    path: format!("assets[{}].path", i),
                    level: "error".to_string(),
                    message: format!("asset resolves outside project root: {}", bare),
                });
                continue;
            }
        }
        let h = match std::fs::read(&abs) {
            Ok(b) => sha16_bytes(&b),
            Err(_) => continue,
        };
        hashes.insert(path_s.to_string(), h.clone());
        let declared_v = match get(a, "hash") {
            Some(v) if truthy(v) => Some(v)
            ,
            _ => match get(a, "sha256") {
                Some(v) if truthy(v) => Some(v),
                _ => None,
            },
        };
        let declared_hex = match declared_v {
            Some(v) => js_string(Some(v)).to_lowercase(),
            None => String::new(),
        };
        if !declared_hex.is_empty() && declared_hex != h && !declared_hex.starts_with(&h) {
            let decl16: String = declared_hex.chars().take(16).collect();
            issues.push(Issue {
                code: "E_ASSET_HASH".to_string(),
                path: format!("assets[{}].path", i),
                level: "error".to_string(),
                message: format!("asset bytes changed since the recorded hash ({}): declared {}, actual {}", bare, decl16, h),
            });
        }
    }
    AssetRes { issues, hashes }
}

pub fn brand_logo_hash(spec: &Value, root: &str) -> String {
    let p = match get_path(spec, &["meta", "brandKit", "logo", "path"]) {
        Some(Value::String(s)) if !s.is_empty() => s.clone(),
        _ => return String::new(),
    };
    let bare = p.split('?').next().unwrap_or("").split('#').next().unwrap_or("");
    if bare.is_empty() {
        return String::new();
    }
    if is_absolute_url(bare) {
        return format!("remote:{}", bare);
    }
    let abs = resolve_from(root, bare);
    let root_abs = resolve_cwd(root);
    let prefix = format!("{}{}", root_abs, sep_str());
    if abs != root_abs && !abs.starts_with(&prefix) {
        return format!("escaped:{}", bare);
    }
    if !is_file(&abs) {
        return format!("missing:{}", bare);
    }
    match std::fs::read(&abs) {
        Ok(b) => sha16_bytes(&b),
        Err(_) => format!("missing:{}", bare),
    }
}

// ── renderIdentity ──────────────────────────────────────────────────────────

fn parse_argv(args: &[Value]) -> HashMap<String, Value> {
    let mut out = HashMap::new();
    let mut i = 0usize;
    while i < args.len() {
        let a = js_string(Some(&args[i]));
        if !a.starts_with("--") {
            i += 1;
            continue;
        }
        let key = a[2..].to_string();
        let next = args.get(i + 1);
        let next_is_flag = match next {
            None => true,
            Some(v) => {
                let s = js_string(Some(v));
                s.is_empty() || s.starts_with("--")
            }
        };
        if next_is_flag {
            out.insert(key, Value::Bool(true));
            i += 1;
        } else {
            out.insert(key, next.unwrap().clone());
            i += 2;
        }
    }
    out
}

fn load_json_option(v: &Value, root: &str) -> Value {
    if v.is_null() {
        return Value::Null;
    }
    if v.is_object() || v.is_array() {
        return v.clone();
    }
    let s = js_string(Some(v));
    if s.is_empty() {
        return Value::Null;
    }
    let t = trim_js(&s);
    if t.starts_with('{') || t.starts_with('[') {
        return serde_json::from_str::<Value>(t).unwrap_or(Value::Null);
    }
    let p = resolve_from(root, t);
    match std::fs::read(&p) {
        Ok(b) => serde_json::from_slice::<Value>(&b).unwrap_or(Value::Null),
        Err(_) => Value::Null,
    }
}

fn bool_flag(v: Option<&Value>, default: bool) -> bool {
    match v {
        None => default,
        Some(Value::Bool(b)) => *b,
        Some(Value::String(s)) => !(s == "false" || s == "0"),
        Some(other) => truthy(other),
    }
}

pub fn render_identity(render_args: &[Value], extra_root: Option<&str>, premium: bool) -> Value {
    let cwd = crate::pathutil::cwd_string();
    let args = parse_argv(render_args);
    let num = |k: &str, d: f64| -> f64 {
        match args.get(k) {
            Some(v) => js_num(Some(v)),
            None => d,
        }
    };
    let sstr = |k: &str, d: &str| -> String {
        match args.get(k) {
            Some(v) => js_string(Some(v)),
            None => d.to_string(),
        }
    };
    let root_arg = resolve_cwd(&sstr("root", &cwd));
    let prior_root = root_arg.clone();
    let page_val: Option<Value> = args.get("page").map(|v| str_value(js_string(Some(v))));
    let t0 = num("t0", 0.0);
    let speed = num("speed", 1.0);
    let crf = num("crf", 12.0);
    let quality = num("quality", 92.0);
    let preset = sstr("preset", "veryfast");
    let tune = sstr("tune", "");
    let format_raw = sstr("format", "raw");
    let capture = sstr("capture", "auto");
    let mb1 = sstr("motion-blur", "");
    let mb2 = sstr("motionBlur", "");
    let motion_blur_raw = if !mb1.is_empty() { mb1 } else { mb2 };
    let filters_raw: Value = match args.get("filters") {
        Some(v) => load_json_option(v, &prior_root),
        None => Value::Array(vec![]),
    };
    let video_asset: Value = match args.get("video-asset") {
        Some(v) => str_value(js_string(Some(v))),
        None => Value::Null,
    };
    let video_config_raw: Value = match args.get("video-config") {
        Some(v) => load_json_option(v, &prior_root),
        None => Value::Null,
    };
    let caption_config_raw: Value = match args.get("caption-config") {
        Some(v) => load_json_option(v, &prior_root),
        None => Value::Null,
    };
    let headed = args.get("headed").map(truthy).unwrap_or(false);
    let keep_page_params = args.get("keep-page-params").map(truthy).unwrap_or(false)
        || args.get("keepPageParams").map(truthy).unwrap_or(false);
    let cdp = args.get("cdp").map(truthy).unwrap_or(false);
    let no_playwright = args.get("no-playwright").map(truthy).unwrap_or(false);
    let warmup = if args.get("no-warmup").map(truthy).unwrap_or(false) {
        false
    } else {
        bool_flag(args.get("warmup"), true)
    };
    let optimize = if args.get("no-optimize").map(truthy).unwrap_or(false) {
        false
    } else {
        bool_flag(args.get("optimize"), true)
    };
    let allow_remote = bool_flag(args.get("allow-remote-pages"), false)
        || matches!(args.get("allowRemotePages"), Some(Value::Bool(true)));
    let profile_dir: Value = match args.get("profile-dir") {
        Some(v) if truthy(v) => str_value(resolve_cwd(&js_string(Some(v)))),
        _ => Value::Null,
    };
    let vars_raw: Value = match args.get("vars") {
        Some(v) => {
            let s = js_string(Some(v));
            let t = trim_js(&s);
            if t.starts_with('{') {
                serde_json::from_str::<Value>(t).unwrap_or(Value::Null)
            } else {
                let p = resolve_from(&prior_root, t);
                match std::fs::read(&p) {
                    Ok(b) => serde_json::from_slice::<Value>(&b).unwrap_or(Value::Null),
                    Err(_) => Value::Null,
                }
            }
        }
        None => Value::Null,
    };
    let browser: Value = match args.get("browser") {
        Some(v) if truthy(v) => {
            let s = js_string(Some(v));
            if s.contains('/') || s.contains('\\') {
                str_value(resolve_cwd(&s))
            } else {
                str_value(resolve_on_path(&cwd, &s).unwrap_or(s))
            }
        }
        _ => match env_nonempty("CHROME_EXE") {
            Some(v) => str_value(v),
            None => Value::Null,
        },
    };
    let _ = extra_root;
    let format_norm = {
        let f = format_raw.to_lowercase();
        if f == "jpeg" {
            "jpeg".to_string()
        } else if f == "raw" {
            "raw".to_string()
        } else {
            "png".to_string()
        }
    };
    let filters_norm = Value::Array(normalize_filter_stack(Some(&filters_raw)));
    let video_config: Value = if video_config_raw.is_object() {
        video_config_raw.clone()
    } else {
        Value::Null
    };
    let caption_config: Value = if caption_config_raw.is_object() {
        caption_config_raw.clone()
    } else {
        Value::Null
    };
    let mut out = Map::new();
    out.insert("t0".to_string(), num_value(t0));
    out.insert("speed".to_string(), num_value(speed));
    out.insert("crf".to_string(), num_value(crf));
    out.insert("preset".to_string(), str_value(preset));
    out.insert("tune".to_string(), str_value(tune));
    out.insert("quality".to_string(), num_value(quality));
    out.insert("format".to_string(), str_value(format_norm));
    out.insert("capture".to_string(), str_value(capture));
    out.insert("motionBlur".to_string(), str_value(trim_js(&motion_blur_raw)));
    out.insert("warmup".to_string(), Value::Bool(warmup));
    out.insert("optimize".to_string(), Value::Bool(optimize));
    out.insert("vars".to_string(), vars_raw);
    out.insert("browser".to_string(), browser);
    out.insert("cdp".to_string(), Value::Bool(cdp));
    out.insert("noPlaywright".to_string(), Value::Bool(no_playwright));
    out.insert("headed".to_string(), Value::Bool(headed));
    out.insert("profileDir".to_string(), profile_dir);
    out.insert("endpoint".to_string(), Value::Null);
    out.insert("keepPageParams".to_string(), Value::Bool(keep_page_params));
    out.insert("allowRemotePages".to_string(), Value::Bool(allow_remote));
    out.insert("filters".to_string(), filters_norm);
    out.insert("videoAsset".to_string(), video_asset);
    out.insert("videoConfig".to_string(), video_config);
    out.insert("captionConfig".to_string(), caption_config);
    if premium {
        if let Some(Value::String(p)) = &page_val {
            if profile_premium_re().is_match(p) {
                out.insert("page".to_string(), Value::String(p.clone()));
            }
        }
    }
    Value::Object(out)
}

fn profile_premium_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"[?&]profile=premium(?:&|$)").unwrap())
}

// ── segmentHash ─────────────────────────────────────────────────────────────

pub struct SegmentHashOpts<'a> {
    pub ctx: &'a HashContext,
    pub root: Option<&'a str>,
    pub logo_hash: Option<&'a str>,
    pub cache_kind: CacheKind,
    pub asset_hashes: Option<&'a [Value]>,
    pub render_hash: bool,
}

fn meta_truthy_str(v: Option<&Value>) -> Value {
    match v {
        Some(x) if truthy(x) => x.clone(),
        _ => str_value(""),
    }
}

pub fn segment_hash(segment: &Value, meta: &Value, spec: &Value, opts: &SegmentHashOpts) -> Result<String, PlanError> {
    let asset_list: Vec<Value> = match get(spec, "assets") {
        Some(Value::Array(a)) => a.clone(),
        _ => Vec::new(),
    };
    let raw_hashes: Vec<Value> = match opts.asset_hashes {
        Some(ah) if ah.len() == asset_list.len() => ah.to_vec(),
        _ => asset_list
            .iter()
            .map(|a| {
                let h = get(a, "hash");
                if truthy_opt(h) {
                    return h.unwrap().clone();
                }
                let s = get(a, "sha256");
                if truthy_opt(s) {
                    return s.unwrap().clone();
                }
                Value::Null
            })
            .collect(),
    };
    let mut asset_hashes: Vec<String> = raw_hashes
        .iter()
        .filter(|v| truthy(v))
        .map(|v| js_string(Some(v)))
        .collect();
    asset_hashes.sort_by(|a, b| cmp_js_strings(a, b));
    let scoped_patches: Vec<Value> = match get(spec, "patches") {
        Some(Value::Array(a)) => a
            .iter()
            .filter(|p| {
                let scope = get(p, "scope");
                if !truthy_opt(scope) {
                    true
                } else {
                    crate::jsval::strict_eq(scope, get(segment, "id"))
                }
            })
            .cloned()
            .collect(),
        _ => Vec::new(),
    };
    let global_transition = match get(meta, "transition") {
        Some(v) if truthy(v) => crate::jsjson::stringify(v),
        _ => String::new(),
    };
    let outgoing_transition = match get(segment, "transitionOut") {
        Some(v) if truthy(v) => crate::jsjson::stringify(v),
        _ => String::new(),
    };
    let incoming_transition = match get(segment, "transitionIn") {
        Some(v) if truthy(v) => crate::jsjson::stringify(v),
        _ => String::new(),
    };

    let kind = get(segment, "kind").and_then(|v| v.as_str()).unwrap_or("");
    let structure = get(spec, "structure").cloned().unwrap_or_else(|| obj(vec![]));
    let mut duration_override: Option<Value> = None;
    let mut default_duration = f64::NAN;
    match kind {
        "opening" => {
            duration_override = get_path(spec, &["opening", "duration"]).cloned();
            default_duration = js_num(get(&structure, "opening"));
        }
        "more" => {
            duration_override = get_path(spec, &["moreCard", "duration"]).cloned();
            default_duration = js_num(get(&structure, "moreCard"));
        }
        "ending" => {
            duration_override = get_path(spec, &["ending", "duration"]).cloned();
            default_duration = js_num(get(&structure, "ending"));
        }
        "flash" => {
            let index_f = js_num(get(segment, "index"));
            let idx = if index_f == 0.0 || index_f.is_nan() { 0usize } else { index_f as usize };
            duration_override = get_path(spec, &["flash", "durations"]).and_then(|d| d.as_array()).and_then(|a| a.get(idx)).cloned();
            default_duration = resolve_flash_each(spec);
        }
        "card" | "style" => {
            let idx_f = js_num(get(segment, "index")) - 1.0;
            let round = if idx_f >= 0.0 && idx_f.fract() == 0.0 {
                get(spec, "rounds").and_then(|r| r.as_array()).and_then(|a| a.get(idx_f as usize)).cloned()
            } else {
                None
            };
            duration_override = round.as_ref().and_then(|r| get_path(r, &[kind, "duration"]).cloned());
            default_duration = if kind == "card" {
                js_num(get(&structure, "card"))
            } else {
                js_num(get(&structure, "round")) - js_num(get(&structure, "card"))
            };
        }
        _ => {}
    }
    let changed_duration_override = match &duration_override {
        Some(v) => (js_num(Some(v)) - default_duration).abs() > 1e-9,
        None => false,
    };
    let fps = js_num(get(meta, "fps"));
    let fps_eff = if fps == 0.0 || fps.is_nan() { 30.0 } else { fps };
    let frames = js_num(get(segment, "frames"));
    let default_effective = frames / fps_eff;
    let (effective_value, effective_num): (Value, f64) = match get(segment, "effectiveDuration") {
        Some(v) if !v.is_null() => (v.clone(), js_num(Some(v))),
        _ => (num_value(default_effective), default_effective),
    };
    let effective_start_differs = match (get(segment, "effectiveStartFrame"), get(segment, "startFrame")) {
        (Some(a), b) => !crate::jsval::strict_eq(Some(a), b),
        (None, _) => false,
    };
    let effective_end_differs = match (get(segment, "effectiveEndFrame"), get(segment, "endFrame")) {
        (Some(a), b) => !crate::jsval::strict_eq(Some(a), b),
        (None, _) => false,
    };
    let explicit_effective_timing = (effective_num - default_effective).abs() > 1e-9 || effective_start_differs || effective_end_differs;

    let is_premium = matches!(get(meta, "profile"), Some(Value::String(s)) if s == "premium");
    let profile_str = if is_premium { "premium" } else { "legacy" };

    let mut p = Map::new();
    p.insert("plan".to_string(), num_value(2.0));
    p.insert("engine".to_string(), num_value(7.0));
    if is_premium {
        p.insert("profile".to_string(), str_value("premium"));
    }
    p.insert("contract".to_string(), num_value(1.0));
    p.insert(
        "toolchain".to_string(),
        str_value(match opts.root {
            Some(_) => toolchain_fingerprint(opts.ctx, profile_str),
            None => String::new(),
        }),
    );
    p.insert("id".to_string(), get(segment, "id").cloned().unwrap_or(Value::Null));
    p.insert("kind".to_string(), get(segment, "kind").cloned().unwrap_or(Value::Null));
    p.insert("page".to_string(), get(segment, "page").cloned().unwrap_or(Value::Null));
    let page_hash = match opts.root {
        Some(_) => {
            let mut seen: Vec<String> = Vec::new();
            let mut bare: Option<Vec<String>> = None;
            page_content_hash(
                opts.ctx,
                &js_string(get(segment, "page")),
                &mut seen,
                0,
                &mut bare,
                opts.cache_kind,
                Some(profile_str),
            )?
        }
        None => String::new(),
    };
    p.insert("pageHash".to_string(), str_value(page_hash));
    let render_args: Vec<Value> = match get(segment, "renderArgs") {
        Some(Value::Array(a)) => a.clone(),
        _ => Vec::new(),
    };
    let render = render_identity(&render_args, opts.root, is_premium);
    p.insert("render".to_string(), render);
    if !opts.render_hash {
        p.insert("startFrame".to_string(), get(segment, "startFrame").cloned().unwrap_or(Value::Null));
    }
    p.insert("frames".to_string(), get(segment, "frames").cloned().unwrap_or(Value::Null));
    if changed_duration_override || explicit_effective_timing {
        p.insert("effectiveDuration".to_string(), effective_value);
        if effective_start_differs {
            p.insert("effectiveStartFrame".to_string(), get(segment, "effectiveStartFrame").cloned().unwrap_or(Value::Null));
        }
        if effective_end_differs {
            p.insert("effectiveEndFrame".to_string(), get(segment, "effectiveEndFrame").cloned().unwrap_or(Value::Null));
        }
    }
    if !opts.render_hash && !outgoing_transition.is_empty() && outgoing_transition != global_transition {
        p.insert("transitionOut".to_string(), str_value(outgoing_transition.clone()));
    }
    if !opts.render_hash && !incoming_transition.is_empty() && incoming_transition != global_transition {
        p.insert("transitionIn".to_string(), str_value(incoming_transition.clone()));
    }
    p.insert("fps".to_string(), get(meta, "fps").cloned().unwrap_or(Value::Null));
    p.insert("width".to_string(), get(meta, "width").cloned().unwrap_or(Value::Null));
    p.insert("height".to_string(), get(meta, "height").cloned().unwrap_or(Value::Null));
    let bpm_src = {
        if truthy_opt(get(meta, "bpm")) {
            get(meta, "bpm").cloned()
        } else if truthy_opt(get_path(spec, &["audio", "bpm"])) {
            get_path(spec, &["audio", "bpm"]).cloned()
        } else {
            Some(num_value(120.0))
        }
    };
    p.insert("bpm".to_string(), num_value(js_num(bpm_src.as_ref())));
    p.insert("logo".to_string(), str_value(opts.logo_hash.unwrap_or("")));
    let t0 = match get(segment, "t0") {
        Some(v) if !v.is_null() => v.clone(),
        _ => Value::Null,
    };
    let speed = match get(segment, "speed") {
        Some(v) if !v.is_null() => v.clone(),
        _ => Value::Null,
    };
    p.insert("t0".to_string(), t0);
    p.insert("speed".to_string(), speed);
    let motion = if truthy_opt(get(segment, "motion")) {
        get(segment, "motion").cloned().unwrap()
    } else if truthy_opt(get(meta, "motion")) {
        get(meta, "motion").cloned().unwrap()
    } else {
        str_value("")
    };
    p.insert("motion".to_string(), motion);
    if !opts.render_hash {
        let tr = match get(meta, "transition") {
            Some(v) if truthy(v) => crate::jsjson::stringify(v),
            _ => String::new(),
        };
        p.insert("transition".to_string(), str_value(tr));
    }
    p.insert("theme".to_string(), meta_truthy_str(get(meta, "theme")));
    let accent = match get(meta, "accent") {
        Some(v) if truthy(v) => crate::jsjson::stringify(v),
        _ => String::new(),
    };
    p.insert("accent".to_string(), str_value(accent));
    p.insert("brand".to_string(), meta_truthy_str(get(meta, "brand")));
    p.insert("blur".to_string(), meta_truthy_str(get(meta, "blur")));
    let filters_for_hash = get_path(spec, &["look", "filters"]).cloned();
    p.insert(
        "filters".to_string(),
        str_value(filter_stack_identity(filters_for_hash.as_ref())),
    );
    let video = match get(segment, "video") {
        Some(v) if truthy(v) => crate::jsjson::stringify(v),
        _ => String::new(),
    };
    p.insert("video".to_string(), str_value(video));
    p.insert(
        "assets".to_string(),
        Value::Array(asset_hashes.into_iter().map(str_value).collect()),
    );
    p.insert("patches".to_string(), Value::Array(scoped_patches));
    let payload = crate::jsjson::stringify(&Value::Object(p));
    Ok(sha16(&payload))
}

// ── voToCaptionDoc ──────────────────────────────────────────────────────────

pub fn vo_to_caption_doc(spec: &Value) -> Result<Value, String> {
    let vo_rows: Vec<Value> = match get_path(spec, &["audio", "vo"]) {
        Some(Value::Array(a)) => a
            .iter()
            .filter(|row| {
                row.is_object()
                    && match get(row, "text") {
                        Some(v) if truthy(v) => true,
                        _ => false,
                    }
            })
            .cloned()
            .collect(),
        _ => Vec::new(),
    };
    // JS: String(row.text || '').trim() non-empty
    let vo_rows: Vec<Value> = vo_rows
        .into_iter()
        .filter(|row| {
            let t = match get(row, "text") {
                Some(v) if truthy(v) => js_string(Some(v)),
                _ => String::new(),
            };
            !trim_js(&t).is_empty()
        })
        .collect();
    if vo_rows.is_empty() {
        return Err("E_CAPTION_VO: spec has no audio.vo transcript; refusing to use plan copy as narration".to_string());
    }
    let media_sha = vo_rows
        .iter()
        .find(|row| truthy_opt(get_path(row, &["source", "sha256"])))
        .and_then(|row| get_path(row, &["source", "sha256"]).cloned())
        .unwrap_or(Value::Null);
    let mut segments = Vec::new();
    for row in &vo_rows {
        let start = match js_num(get(row, "start")) {
            x if x == 0.0 || x.is_nan() => 0.0,
            x => x,
        };
        let dur = match js_num(get(row, "duration")) {
            x if x == 0.0 || x.is_nan() => 0.0,
            x => x,
        };
        let end = start + 0.001_f64.max(dur);
        let text = js_string(get(row, "text"));
        let words: Vec<Value> = match get(row, "words") {
            Some(Value::Array(arr)) => arr
                .iter()
                .map(|word| {
                    let mut m = Map::new();
                    let w = match get(word, "w") {
                        Some(Value::Null) | None => String::new(),
                        Some(v) => js_string(Some(v)),
                    };
                    m.insert("w".to_string(), str_value(w.clone()));
                    m.insert("t0".to_string(), num_value(js_num(get(word, "t0"))));
                    m.insert("t1".to_string(), num_value(js_num(get(word, "t1"))));
                    if let Some(p) = get(word, "probability") {
                        if !p.is_null() {
                            m.insert("probability".to_string(), num_value(js_num(Some(p))));
                        }
                    }
                    (w, Value::Object(m))
                })
                .filter(|(w, _)| !w.is_empty())
                .map(|(_, v)| v)
                .collect(),
            _ => Vec::new(),
        };
        segments.push(obj(vec![
            ("start", num_value(start)),
            ("end", num_value(end)),
            ("text", str_value(text)),
            ("words", Value::Array(words)),
        ]));
    }
    Ok(obj(vec![
        ("engine", str_value("cvs-vo")),
        ("mediaSha256", media_sha),
        ("segments", Value::Array(segments)),
    ]))
}

// silence unused imports in some feature paths
pub fn _touch() {
    let _ = (validate_premium_config, is_motion_level, motion_profile_transition, transition_initial_xy, to_fixed, Path::new("."));
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn strip_premium_markers_keeps_replaced_block_and_drops_marked_block() {
        let src = b"a
/* PREMIUM_MOTION_REPLACE
old
*/
new
/* PREMIUM_MOTION_REPLACE_END */
b
/* PREMIUM_MOTION_START */
secret
/* PREMIUM_MOTION_END */
c";
        let out = String::from_utf8(strip_premium_markers(src)).unwrap();
        assert_eq!(out, "a
old
b
c");
    }

    #[test]
    fn render_identity_key_order_matches_render_segment_keys() {
        let args = vec![
            json!("--page"),
            json!("templates/segment.html?profile=premium"),
            json!("--out"),
            json!("out/00-opening.mp4"),
            json!("--duration"),
            json!("3"),
            json!("--fps"),
            json!("30"),
            json!("--width"),
            json!("1920"),
            json!("--height"),
            json!("1080"),
        ];
        let id = render_identity(&args, None, true);
        let keys: Vec<&String> = id.as_object().unwrap().keys().collect();
        assert_eq!(keys[0], "t0");
        assert_eq!(keys[1], "speed");
        assert_eq!(keys[keys.len() - 1], "page");
        assert_eq!(js_num(Some(&id["t0"])), 0.0);
        assert_eq!(id["format"], json!("raw"));
        assert_eq!(id["filters"], json!([]));
        assert_eq!(id["page"], json!("templates/segment.html?profile=premium"));
        let legacy = render_identity(&args, None, false);
        assert!(legacy.get("page").is_none());
    }
}
