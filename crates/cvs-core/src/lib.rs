//! cvs-core —— CVS 确定性编译器核心（Rust 第二实现）。
//!
//! 等价纪律见 docs/RUST-REWRITE.md：同输入必须产出与 Node 实现逐字节相同的
//! plan.json / 错误码 / exit code；差分台 tools/parity/ 是唯一裁决者。

pub mod filters;
pub mod hashing;
pub mod jsjson;
pub mod jsval;
pub mod numfmt;
pub mod pathutil;
pub mod plan;
pub mod premium;
pub mod spec;
pub mod timeline;
pub mod transitions;
pub mod urlparams;

/// 校验/编译问题（错误码与 schema/errors.json 同名同码）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Issue {
    pub code: String,
    pub path: String,
    pub message: String,
    pub level: String,
}

/// 与 schema/errors.json 同名同码的错误载体（S1 接线注册表）。
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{code}: {message}")]
pub struct ErrorCode {
    pub code: &'static str,
    pub message: String,
    pub path: Option<String>,
}

impl ErrorCode {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self { code, message: message.into(), path: None }
    }
}
