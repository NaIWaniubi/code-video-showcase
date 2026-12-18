//! Lexical path utilities matching Node's `path` module behaviour for the
//! operations plan.mjs relies on (resolve / dirname / relative / join / basename).
//! Pure lexical (symlinks are not resolved); filesystem checks are separate.

pub fn is_windows() -> bool {
    cfg!(windows)
}

pub fn sep() -> char {
    if cfg!(windows) {
        '\\'
    } else {
        '/'
    }
}

pub fn sep_str() -> &'static str {
    if cfg!(windows) {
        "\\"
    } else {
        "/"
    }
}

pub fn cwd_string() -> String {
    let p = std::env::current_dir().map(|p| p.to_string_lossy().to_string()).unwrap_or_default();
    if cfg!(windows) {
        if let Some(stripped) = p.strip_prefix("\\\\?\\") {
            return stripped.to_string();
        }
    }
    p
}

fn is_win_absolute(p: &str) -> bool {
    let chars: Vec<char> = p.chars().collect();
    if chars.len() >= 2 && chars[0].is_ascii_alphabetic() && chars[1] == ':' {
        return true;
    }
    chars.len() >= 2 && chars[0] == '\\' && chars[1] == '\\'
}

fn win_drive_prefix(cwd: &str) -> String {
    let chars: Vec<char> = cwd.chars().collect();
    if chars.len() >= 2 && chars[0].is_ascii_alphabetic() && chars[1] == ':' {
        format!("{}{}", chars[0], chars[1])
    } else {
        String::new()
    }
}

fn normalize_win(base_cwd: &str, input: &str) -> String {
    let chars: Vec<char> = input.chars().collect();
    let mut prefix = String::new();
    let rest: String;
    if chars.len() >= 2 && chars[0] == '\\' && chars[1] == '\\' {
        prefix.push_str("\\\\");
        rest = input.chars().skip(2).collect();
    } else if chars.len() >= 2 && chars[0].is_ascii_alphabetic() && chars[1] == ':' {
        prefix.push(chars[0]);
        prefix.push(':');
        let after: String = input.chars().skip(2).collect();
        if after.starts_with('\\') || after.starts_with('/') {
            prefix.push('\\');
            rest = after.chars().skip(1).collect();
        } else {
            rest = after;
        }
    } else if chars.first() == Some(&'\\') || chars.first() == Some(&'/') {
        let drive = win_drive_prefix(base_cwd);
        prefix.push_str(&drive);
        prefix.push('\\');
        rest = input.chars().skip(1).collect();
    } else if is_win_absolute(input) {
        return normalize_win(base_cwd, input);
    } else {
        let joined = if base_cwd.ends_with('\\') || base_cwd.ends_with('/') {
            format!("{}{}", base_cwd, input)
        } else {
            format!("{}\\{}", base_cwd, input)
        };
        return normalize_win(base_cwd, &joined);
    }
    let mut comps: Vec<&str> = Vec::new();
    for part in rest.split(|c| c == '\\' || c == '/') {
        if part.is_empty() || part == "." {
            continue;
        }
        if part == ".." {
            comps.pop();
        } else {
            comps.push(part);
        }
    }
    let mut res = prefix;
    for part in comps {
        if !res.is_empty() && !res.ends_with('\\') && !res.ends_with('/') {
            res.push('\\');
        }
        res.push_str(part);
    }
    // Drive-root form "E:" → "E:\"
    let c: Vec<char> = res.chars().collect();
    if c.len() == 2 && c[0].is_ascii_alphabetic() && c[1] == ':' {
        res.push('\\');
    }
    res
}

fn normalize_posix(base_cwd: &str, input: &str) -> String {
    let joined;
    let rest: &str;
    if input.starts_with('/') {
        rest = &input[1..];
    } else {
        joined = format!("{}/{}", base_cwd, input);
        return normalize_posix(base_cwd, &joined);
    }
    let mut comps: Vec<&str> = Vec::new();
    for part in rest.split('/') {
        if part.is_empty() || part == "." {
            continue;
        }
        if part == ".." {
            comps.pop();
        } else {
            comps.push(part);
        }
    }
    format!("/{}", comps.join("/"))
}

/// `path.resolve(base, p)` when base is an absolute directory string.
pub fn resolve_from(base: &str, p: &str) -> String {
    if cfg!(windows) {
        if is_win_absolute(p) {
            return normalize_win(&cwd_string(), p);
        }
        let first = p.chars().next();
        if first == Some('\\') || first == Some('/') {
            return normalize_win(base, p);
        }
        let joined = if base.ends_with('\\') || base.ends_with('/') {
            format!("{}{}", base, p)
        } else {
            format!("{}\\{}", base, p)
        };
        normalize_win(base, &joined)
    } else {
        if p.starts_with('/') {
            return normalize_posix(&cwd_string(), p);
        }
        let joined = format!("{}/{}", base.trim_end_matches('/'), p);
        normalize_posix(base, &joined)
    }
}

pub fn resolve_cwd(p: &str) -> String {
    if p.is_empty() {
        return resolve_from(&cwd_string(), ".");
    }
    resolve_from(&cwd_string(), p)
}

pub fn normalize_abs(p: &str) -> String {
    resolve_cwd(p)
}

pub fn dirname(abs: &str) -> String {
    if cfg!(windows) {
        let bytes: Vec<char> = abs.chars().collect();
        let mut last_sep: Option<usize> = None;
        for (i, c) in bytes.iter().enumerate() {
            if *c == '\\' || *c == '/' {
                last_sep = Some(i);
            }
        }
        match last_sep {
            None => ".".to_string(),
            Some(idx) => {
                // Drive root "E:\foo": idx == 2, keep "E:\"
                if idx == 2 && bytes.len() >= 2 && bytes[1] == ':' {
                    return bytes[..3].iter().collect();
                }
                if idx == 0 {
                    return "\\".to_string();
                }
                bytes[..idx].iter().collect()
            }
        }
    } else {
        match abs.rfind('/') {
            None => ".".to_string(),
            Some(0) => "/".to_string(),
            Some(idx) => abs[..idx].to_string(),
        }
    }
}

fn split_abs(abs: &str) -> (String, Vec<String>) {
    if cfg!(windows) {
        let chars: Vec<char> = abs.chars().collect();
        if chars.len() >= 2 && chars[0] == '\\' && chars[1] == '\\' {
            let rest: String = chars.iter().skip(2).collect();
            let parts: Vec<String> = rest.split(|c| c == '\\' || c == '/').filter(|s| !s.is_empty()).map(|s| s.to_string()).collect();
            return ("\\\\".to_string(), parts);
        }
        if chars.len() >= 2 && chars[0].is_ascii_alphabetic() && chars[1] == ':' {
            let prefix: String = chars[..2].iter().collect();
            let has_sep = chars.len() >= 3 && (chars[2] == '\\' || chars[2] == '/');
            let rest: String = chars.iter().skip(if has_sep { 3 } else { 2 }).collect();
            let parts: Vec<String> = rest.split(|c| c == '\\' || c == '/').filter(|s| !s.is_empty()).map(|s| s.to_string()).collect();
            return (prefix.to_lowercase(), parts);
        }
        let parts: Vec<String> = abs.split(|c| c == '\\' || c == '/').filter(|s| !s.is_empty()).map(|s| s.to_string()).collect();
        ("\\".to_string(), parts)
    } else {
        let parts: Vec<String> = abs.split('/').filter(|s| !s.is_empty()).map(|s| s.to_string()).collect();
        ("/".to_string(), parts)
    }
}

/// `path.relative(from, to)`. Both are expected to be absolute normalized paths.
pub fn relative(from: &str, to: &str) -> String {
    let (fp, mut fparts) = split_abs(from);
    let (tp, mut tparts) = split_abs(to);
    let _ = &mut fparts;
    let _ = &mut tparts;
    if fp != tp {
        return to.to_string();
    }
    let mut common = 0usize;
    while common < fparts.len() && common < tparts.len() && fparts[common] == tparts[common] {
        common += 1;
    }
    let mut out: Vec<String> = Vec::new();
    for _ in common..fparts.len() {
        out.push("..".to_string());
    }
    for p in tparts.iter().skip(common) {
        out.push(p.clone());
    }
    out.join(sep_str())
}

pub fn join_path(a: &str, b: &str) -> String {
    if a.is_empty() {
        return normalize_abs(b);
    }
    if b.is_empty() {
        return normalize_abs(a);
    }
    let combined = format!("{}{}{}", a, sep_str(), b);
    normalize_abs(&combined)
}

pub fn basename(p: &str) -> String {
    if cfg!(windows) {
        let parts: Vec<&str> = p.split(|c| c == '\\' || c == '/').collect();
        for part in parts.iter().rev() {
            if !part.is_empty() {
                return (*part).to_string();
            }
        }
        String::new()
    } else {
        let trimmed = p.trim_end_matches('/');
        match trimmed.rfind('/') {
            Some(idx) => trimmed[idx + 1..].to_string(),
            None => trimmed.to_string(),
        }
    }
}

pub fn join_posix(dir: &str, name: &str) -> String {
    let trimmed = dir.trim_end_matches('/');
    format!("{}/{}", trimmed, name)
}

pub fn exists(p: &str) -> bool {
    std::fs::metadata(p).is_ok()
}

pub fn is_file(p: &str) -> bool {
    std::fs::metadata(p).map(|m| m.is_file()).unwrap_or(false)
}

pub fn is_dir(p: &str) -> bool {
    std::fs::metadata(p).map(|m| m.is_dir()).unwrap_or(false)
}
