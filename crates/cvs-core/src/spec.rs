//! spec 结构校验（C1）。S0：类型占位；S1：与 templates/plan.mjs 逐字段同语义。

use crate::ErrorCode;
use serde_json::Value;

pub fn validate(_spec: &Value) -> Result<(), ErrorCode> {
    Err(ErrorCode::new("E_RUST_UNIMPLEMENTED", "spec validation not implemented (S1)"))
}
