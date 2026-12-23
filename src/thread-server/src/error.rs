//! Protocol errors and their HTTP status mapping (mirrors error-code.md / PHP thread_error).

use serde_json::{json, Value};

#[derive(Debug)]
pub struct ApiError {
    pub code: &'static str,
    pub message: String,
    pub status: u16,
}

pub fn status_for(code: &str) -> u16 {
    match code {
        "unauthorized" | "unsupported_auth" => 401,
        "binding_revoked" | "policy_denied" => 403,
        "binding_not_found" | "agent_not_found" | "not_found" => 404,
        "encoding_unsupported" => 415,
        "agent_offline" | "replay_detected" | "conflict" => 409,
        "queue_full" | "rate_limited" => 429,
        "expired" => 410,
        "unsupported_version" => 426,
        "payload_too_large" => 413,
        "invalid_request" => 400,
        _ => 500,
    }
}

impl ApiError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        ApiError {
            code,
            message: message.into(),
            status: status_for(code),
        }
    }

    pub fn body(&self) -> Value {
        json!({ "error": { "code": self.code, "message": self.message } })
    }
}

pub fn db_err(error: rusqlite::Error) -> ApiError {
    ApiError::new("internal", format!("database error: {error}"))
}
