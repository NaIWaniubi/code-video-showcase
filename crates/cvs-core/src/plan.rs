//! plan 编译（C2）。S0：类型占位；S1：逐字节同 plan.json。

use crate::ErrorCode;
use serde_json::Value;

pub fn compile(_spec: &Value) -> Result<Value, ErrorCode> {
    Err(ErrorCode::new("E_RUST_UNIMPLEMENTED", "plan compile not implemented (S1)"))
}
