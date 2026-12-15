//! cvs-core —— CVS 确定性编译器核心（Rust 第二实现，S0 骨架）。
//!
//! 等价纪律见 docs/RUST-REWRITE.md：同输入必须产出与 Node 实现逐字节相同的
//! plan.json / 错误码 / exit code；差分台 tools/parity/ 是唯一裁决者。
//!
//! S0 只定义模块边界与错误码载体，不实现语义——任何 `todo!()` 都必须在
//! parity 报告里显式计为 `unimplemented`，不得静默通过。

pub mod numfmt;
pub mod plan;
pub mod spec;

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
