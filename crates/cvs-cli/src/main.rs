//! cvs-rs —— Rust CLI 入口（S0 骨架）。动词表与 exit code 对齐 bin/cvs.mjs（C6）。

use std::process::ExitCode;

fn main() -> ExitCode {
    let mut args = std::env::args().skip(1);
    match args.next().as_deref() {
        Some("--version") => {
            println!("{}", env!("CARGO_PKG_VERSION"));
            ExitCode::SUCCESS
        }
        Some("plan") => {
            // S1：读取 spec -> cvs_core::plan::compile -> 逐字节同 plan.json
            eprintln!("E_RUST_UNIMPLEMENTED: cvs-rs plan: unimplemented (S1)");
            ExitCode::from(2)
        }
        Some(cmd) => {
            eprintln!("cvs-rs: unknown command '{cmd}' (S0 skeleton)");
            ExitCode::from(2)
        }
        None => {
            eprintln!("usage: cvs-rs <command> (S0 skeleton)");
            ExitCode::from(2)
        }
    }
}
