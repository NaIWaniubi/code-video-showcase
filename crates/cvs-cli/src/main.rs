//! cvs-rs —— Rust CLI 入口。动词表与 exit code 对齐 bin/cvs.mjs（C6）。

use std::process::ExitCode;

const PROG_PLAN: &str = "node templates/plan.mjs";
const PLAN_KNOWN: &[&str] = &["spec", "out", "concat", "root", "outdir", "check", "print", "json", "strict", "help"];

fn levenshtein(a: &str, b: &str) -> usize {
    let a: Vec<char> = a.chars().collect();
    let b: Vec<char> = b.chars().collect();
    if a == b {
        return 0;
    }
    let (m, n) = (a.len(), b.len());
    if m == 0 {
        return n;
    }
    if n == 0 {
        return m;
    }
    let mut prev: Vec<usize> = (0..=n).collect();
    for i in 1..=m {
        let mut cur = vec![i];
        for j in 1..=n {
            let cost = if a[i - 1] == b[j - 1] { 0 } else { 1 };
            cur.push((prev[j] + 1).min(cur[j - 1] + 1).min(prev[j - 1] + cost));
        }
        prev = cur;
    }
    prev[n]
}

fn suggest_flag(name: &str) -> Option<&'static str> {
    let mut best: Option<&'static str> = None;
    let mut best_d = 4usize;
    for k in PLAN_KNOWN {
        let d = levenshtein(name, k);
        if d < best_d {
            best_d = d;
            best = Some(k);
        }
    }
    if best_d <= 3 {
        best
    } else {
        None
    }
}

fn parse_strict(argv: &[String]) -> (std::collections::HashMap<String, String>, Vec<String>) {
    let mut args: std::collections::HashMap<String, String> = std::collections::HashMap::new();
    let mut unknown: Vec<String> = Vec::new();
    let mut i = 0usize;
    while i < argv.len() {
        let k = &argv[i];
        if !k.starts_with("--") {
            i += 1;
            continue;
        }
        let name = k[2..].to_string();
        if !PLAN_KNOWN.contains(&name.as_str()) {
            unknown.push(name);
            i += 1;
            continue;
        }
        // value token: missing or starts with "--" means boolean flag ("true")
        match argv.get(i + 1) {
            None => {
                args.insert(name, "true".to_string());
                i += 1;
            }
            Some(next) if next.starts_with("--") => {
                args.insert(name, "true".to_string());
                i += 1;
            }
            Some(next) => {
                args.insert(name, next.clone());
                i += 2;
            }
        }
    }
    (args, unknown)
}

fn usage() {
    eprintln!("usage: node templates/plan.mjs --spec <project.spec.json> [options]  (see --help)");
}

fn help_text() {
    println!("Usage: node templates/plan.mjs --spec <project.spec.json> [options]
  --out <plan.json>       default <outDir>/plan.json
  --concat <segments.txt> default <outDir>/segments.txt
  --root <dir>            project root (default cwd)
  --outdir <dir>          override outDir
  --check                 validate only
  --strict                W_SEAM_DIRECTION (adjacent-segment motion vectors) blocks
  --print                 print segment table
  --json                  print plan JSON (only JSON on stdout; progress → stderr)");
}

fn main() -> ExitCode {
    let argv: Vec<String> = std::env::args().skip(1).collect();
    if argv.first().map(|s| s.as_str()) == Some("--version") {
        println!("{}", env!("CARGO_PKG_VERSION"));
        return ExitCode::SUCCESS;
    }
    if argv.first().map(|s| s.as_str()) != Some("plan") {
        match argv.first().map(|s| s.as_str()) {
            Some(cmd) => {
                eprintln!("cvs-rs: unknown command '{cmd}'");
                ExitCode::from(2)
            }
            None => {
                eprintln!("usage: cvs-rs <command>");
                ExitCode::from(2)
            }
        }
    } else {
        run_plan(&argv[1..])
    }
}

fn run_plan(argv: &[String]) -> ExitCode {
    let (args, unknown) = parse_strict(argv);
    if !unknown.is_empty() {
        let first = &unknown[0];
        let s = suggest_flag(first);
        eprintln!(
            "[error] [E_USAGE] unknown flag --{}{}",
            first,
            s.map(|x| format!(" (did you mean --{}?)", x)).unwrap_or_default()
        );
        eprintln!("run \"{} --help\" to see the accepted flags", PROG_PLAN);
        return ExitCode::from(2);
    }
    if args.get("help").map(|v| v == "true").unwrap_or(false) {
        help_text();
        return ExitCode::SUCCESS;
    }
    let spec_arg = match args.get("spec") {
        Some(v) if v != "true" => v.clone(),
        _ => {
            usage();
            return ExitCode::from(2);
        }
    };
    let spec_path = cvs_core::pathutil::resolve_cwd(&spec_arg);
    let raw_text = match std::fs::read_to_string(&spec_path) {
        Ok(t) => t,
        Err(e) => {
            eprintln!("[error] [E_READ] cannot read/parse spec {}: {}", spec_path, e);
            return ExitCode::from(10);
        }
    };
    let raw: serde_json::Value = match serde_json::from_str(&raw_text) {
        Ok(v) => v,
        Err(e) => {
            eprintln!("[error] [E_READ] cannot read/parse spec {}: {}", spec_path, e);
            return ExitCode::from(10);
        }
    };
    let root_arg = match args.get("root") {
        Some(v) if v != "true" => v.clone(),
        _ => cvs_core::pathutil::cwd_string(),
    };
    let root = if cvs_core::pathutil::is_windows() {
        // Node path.resolve(String(args.root || process.cwd()))
        cvs_core::pathutil::resolve_cwd(&root_arg)
    } else {
        cvs_core::pathutil::resolve_cwd(&root_arg)
    };
    let outdir_override = args.get("outdir").filter(|v| *v != "true").cloned();

    let check = args.get("check").map(|v| v == "true").unwrap_or(false);
    if check {
        // validate-only mode (best effort port; does not write files)
        match cvs_core::plan::build_plan_from_spec(&raw, &root, outdir_override.as_deref(), true) {
            Ok(built) => {
                for i in &built.issues {
                    eprintln!("[{}] [{}] {}: {}", i.level, i.code, i.path, i.message);
                }
                let blocking = built
                    .issues
                    .iter()
                    .any(|i| i.level == "error" || (args.get("strict").map(|v| v == "true").unwrap_or(false) && i.code.starts_with("W_SEAM_")));
                if blocking {
                    return ExitCode::from(10);
                }
                let spec = &built.spec;
                let rounds = spec.get("rounds").and_then(|v| v.as_array()).map(|a| a.len()).unwrap_or(0);
                println!(
                    "✓ spec valid: {} rounds, {}s @ {}fps, {}",
                    rounds,
                    cvs_core::jsjson::format_f64(cvs_core::spec::spec_duration(spec)),
                    cvs_core::jsval::js_string(cvs_core::jsval::get_path(spec, &["format", "fps"])),
                    cvs_core::jsval::js_string(cvs_core::jsval::get_path(spec, &["look", "theme"]))
                );
                return ExitCode::SUCCESS;
            }
            Err(e) => {
                eprintln!("{}", e.message);
                let code = e.code.unwrap_or_default();
                return ExitCode::from(if code == "SPEC_INVALID" || code.starts_with("E_") { 10 } else { 1 });
            }
        }
    }

    let built = match cvs_core::plan::build_plan_from_spec(&raw, &root, outdir_override.as_deref(), true) {
        Ok(b) => b,
        Err(e) => {
            eprintln!("{}", e.message);
            let code = e.code.unwrap_or_default();
            return ExitCode::from(if code == "SPEC_INVALID" || code.starts_with("E_") { 10 } else { 1 });
        }
    };
    let plan = built.plan;
    let warnings: Vec<serde_json::Value> = plan
        .get("warnings")
        .and_then(|w| w.as_array())
        .cloned()
        .unwrap_or_default();
    for w in &warnings {
        eprintln!(
            "[warn] [{}] {}: {}",
            cvs_core::jsval::js_string(w.get("code")),
            cvs_core::jsval::js_string(w.get("path")),
            cvs_core::jsval::js_string(w.get("message"))
        );
    }
    if args.get("strict").map(|v| v == "true").unwrap_or(false)
        && warnings.iter().any(|w| cvs_core::jsval::js_string(w.get("code")).starts_with("W_SEAM_"))
    {
        eprintln!("[strict] W_SEAM_* 视为失败：统一主方向/速度/载体或去掉 --strict 接受这些接缝");
        return ExitCode::from(10);
    }
    let out_dir = cvs_core::jsval::js_string(cvs_core::jsval::get_path(&plan, &["meta", "outDir"]));
    let plan_path = match args.get("out") {
        Some(v) if v != "true" => cvs_core::pathutil::resolve_cwd(v),
        _ => cvs_core::pathutil::join_path(&root, &cvs_core::pathutil::join_posix(&out_dir, "plan.json")),
    };
    if let Some(parent) = std::path::Path::new(&plan_path).parent() {
        if let Err(e) = std::fs::create_dir_all(parent) {
            eprintln!("[fatal] cannot create {}: {}", parent.display(), e);
            return ExitCode::from(1);
        }
    }
    let json = cvs_core::jsjson::stringify_pretty(&plan);
    if let Err(e) = std::fs::write(&plan_path, json.as_bytes()) {
        eprintln!("[fatal] cannot write {}: {}", plan_path, e);
        return ExitCode::from(1);
    }

    // Node plan CLI 总是同时写 concat 清单（默认 <root>/<outDir>/segments.txt）。
    let concat_path = match args.get("concat") {
        Some(v) if v != "true" => cvs_core::pathutil::resolve_cwd(v),
        _ => cvs_core::pathutil::join_path(&root, &cvs_core::pathutil::join_posix(&out_dir, "segments.txt")),
    };
    if let Some(parent) = std::path::Path::new(&concat_path).parent() {
        if let Err(e) = std::fs::create_dir_all(parent) {
            eprintln!("[fatal] cannot create {}: {}", parent.display(), e);
            return ExitCode::from(1);
        }
    }
    let concat = format_concat_list(&plan);
    if let Err(e) = std::fs::write(&concat_path, concat.as_bytes()) {
        eprintln!("[fatal] cannot write {}: {}", concat_path, e);
        return ExitCode::from(1);
    }

    let is_json = args.get("json").map(|v| v == "true").unwrap_or(false);
    if is_json {
        println!("{}", cvs_core::jsjson::stringify(&plan));
    }
    if args.get("print").map(|v| v == "true").unwrap_or(false) && !is_json {
        println!("{}", format_plan(&plan));
    }
    ExitCode::SUCCESS
}

fn format_concat_list(plan: &serde_json::Value) -> String {
    let root = cvs_core::jsval::js_string(cvs_core::jsval::get_path(plan, &["meta", "root"]));
    let segments = plan.get("segments").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    let mut lines = Vec::new();
    for seg in &segments {
        let out = cvs_core::jsval::js_string(seg.get("out"));
        let abs = cvs_core::pathutil::resolve_from(&root, &out).replace('\\', "/");
        lines.push(format!("file '{}'", abs.replace('\'', "'\\''")));
    }
    format!("{}\n", lines.join("\n"))
}

fn pad_end_js(s: &str, width: usize) -> String {
    let len = s.chars().count();
    if len >= width { s.to_string() } else { format!("{}{}", s, " ".repeat(width - len)) }
}

fn pad_start_js(s: &str, width: usize) -> String {
    let len = s.chars().count();
    if len >= width { s.to_string() } else { format!("{}{}", " ".repeat(width - len), s) }
}

fn fmt_fixed3(v: f64) -> String {
    cvs_core::numfmt::fixed3(v)
}

fn format_plan(plan: &serde_json::Value) -> String {
    use cvs_core::jsval::{get_path, js_string};
    let meta = plan.get("meta").cloned().unwrap_or(serde_json::Value::Null);
    let stats = plan.get("stats").cloned().unwrap_or(serde_json::Value::Null);
    let audio = plan.get("audio").cloned().unwrap_or(serde_json::Value::Null);
    let num = |v: Option<&serde_json::Value>| v.and_then(|x| x.as_f64()).unwrap_or(0.0);
    let segments = plan.get("segments").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    let mut rows = Vec::new();
    for s in &segments {
        let id = js_string(s.get("id"));
        let kind = js_string(s.get("kind"));
        let start = num(s.get("start"));
        let end = num(s.get("end"));
        let span = format!("{}-{}", fmt_fixed3(start), fmt_fixed3(end));
        let frames = js_string(s.get("frames"));
        let style = if kind == "style" {
            format!("t0={} ×{}", js_string(s.get("t0")), js_string(s.get("speed")))
        } else { String::new() };
        rows.push(format!(
            "{}  {}  {}  {}  {}  {}",
            pad_end_js(&id, 12),
            pad_end_js(&kind, 8),
            pad_end_js(&span, 15),
            pad_start_js(&frames, 5),
            style,
            js_string(s.get("page"))
        ));
    }
    let theme = {
        let t = js_string(get_path(&meta, &["theme"]));
        if t.is_empty() { "(default)".to_string() } else { t }
    };
    let mut out = vec![
        format!("title   {}   theme={}   {}fps  {}×{}",
            js_string(meta.get("title")), theme,
            js_string(get_path(&meta, &["fps"])),
            js_string(get_path(&meta, &["width"])),
            js_string(get_path(&meta, &["height"]))),
        format!("length  {}s = {} frames = {} beats @ {} BPM",
            fmt_fixed3(num(stats.get("duration"))),
            js_string(stats.get("frames")),
            fmt_fixed3(num(stats.get("beats"))),
            js_string(audio.get("bpm"))),
        format!("segs    {}", js_string(stats.get("segments"))),
        "─".repeat(100),
    ];
    out.extend(rows);
    out.join("\n")
}
