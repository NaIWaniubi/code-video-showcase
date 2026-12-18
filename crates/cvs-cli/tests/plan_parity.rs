//! S1b acceptance test: `cvs-rs plan` must produce byte-identical plan.json
//! to `node templates/plan.mjs` for all 7 fixture specs.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

const FIXTURES: &[&str] = &[
    "fixtures/mini-41s/spec.json",
    "fixtures/flagship-v6/spec.json",
    "fixtures/golden/card/spec.json",
    "fixtures/golden/cyber/spec.json",
    "fixtures/golden/demo-skeleton/spec.json",
    "fixtures/golden/mixed/spec.json",
    "fixtures/transition-e2e/spec.json",
];

fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap().parent().unwrap().to_path_buf()
}

#[test]
fn plan_matches_node_bytes_for_all_fixtures() {
    let root = repo_root();
    let bin = env!("CARGO_BIN_EXE_cvs-rs");
    let tmp = std::env::temp_dir().join(format!("cvs-rs-plan-parity-{}", std::process::id()));
    let _ = fs::remove_dir_all(&tmp);
    fs::create_dir_all(&tmp).unwrap();
    let mut failures = Vec::new();
    for (idx, rel) in FIXTURES.iter().enumerate() {
        let spec = root.join(rel);
        let node_out = tmp.join(format!("node-{idx}.json"));
        let rust_out = tmp.join(format!("rust-{idx}.json"));
        let node = Command::new("node")
            .current_dir(&root)
            .args(["templates/plan.mjs", "--spec"])
            .arg(&spec)
            .arg("--out")
            .arg(&node_out)
            .output()
            .expect("spawn node");
        if !node.status.success() {
            panic!("node plan failed for {rel}: {}", String::from_utf8_lossy(&node.stderr));
        }
        let rust = Command::new(bin)
            .current_dir(&root)
            .args(["plan", "--spec"])
            .arg(&spec)
            .arg("--out")
            .arg(&rust_out)
            .output()
            .expect("spawn cvs-rs");
        if !rust.status.success() {
            failures.push(format!(
                "{rel}: cvs-rs exit {:?}: {}",
                rust.status.code(),
                String::from_utf8_lossy(&rust.stderr).trim()
            ));
            continue;
        }
        let a = fs::read(&node_out).unwrap();
        let b = fs::read(&rust_out).unwrap();
        if a != b {
            let first_diff = a.iter().zip(b.iter()).position(|(x, y)| x != y).unwrap_or(a.len().min(b.len()));
            failures.push(format!("{rel}: bytes differ at offset {first_diff} (node {} bytes, rust {} bytes)", a.len(), b.len()));
        }
    }
    let _ = fs::remove_dir_all(&tmp);
    assert!(failures.is_empty(), "plan parity failures:\n{}", failures.join("\n"));
}
