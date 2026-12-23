//! Puppetry1-Sig request authentication, nonce replay protection and rate limiting.
//!
//! Signed message:
//!   Puppetry1\n<METHOD>\n<PATH_AND_QUERY>\n<hex(sha256(body))>\n<ts>\n<nonce>
//!
//! The Authorization header (or X-Puppetry-Auth):
//!   Puppetry1 device="ct_...", ts="1761782400", nonce="b64url(16B)", sig="b64url"

use std::collections::HashMap;
use std::sync::LazyLock;
use std::time::{SystemTime, UNIX_EPOCH};

use ed25519_dalek::{Signature, Verifier, VerifyingKey};
use regex::Regex;
use rusqlite::OptionalExtension;
use sha2::{Digest, Sha256};

use crate::api::Ctx;
use crate::error::{db_err, ApiError};
use crate::util::{device_id, hex, unb64u};

pub const TS_WINDOW: i64 = 300;
const DEVICE_LIMIT: i64 = 120;
const IP_LIMIT: i64 = 600;

static FIELD_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"(?i)([a-z]+)="([^"]*)""#).expect("valid auth field regex"));

pub fn now_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[derive(Debug, Clone)]
pub struct Auth {
    pub device_id: String,
    pub role: String,
}

fn parse_header(header: &str) -> Option<HashMap<String, String>> {
    if header.len() < 9 || !header[..9].eq_ignore_ascii_case("Puppetry1") {
        return None;
    }
    let mut fields = HashMap::new();
    for cap in FIELD_RE.captures_iter(header) {
        fields.insert(cap[1].to_lowercase(), cap[2].to_string());
    }
    if !fields.contains_key("device") {
        return None;
    }
    Some(fields)
}

/// Record one hit in the fixed 1-minute window table. Errors in the limiter do not block.
fn rate_limit(conn: &rusqlite::Connection, scope: &str, limit: i64) -> Result<(), ApiError> {
    let minute = now_secs() / 60;
    if conn
        .execute(
            "INSERT INTO thread_rate (scope, minute, count) VALUES (?1, ?2, 1)
             ON CONFLICT(scope, minute) DO UPDATE SET count = count + 1",
            rusqlite::params![scope, minute],
        )
        .is_err()
    {
        return Ok(());
    }
    let count: Option<i64> = conn
        .query_row(
            "SELECT count FROM thread_rate WHERE scope = ?1 AND minute = ?2",
            rusqlite::params![scope, minute],
            |r| r.get(0),
        )
        .optional()
        .unwrap_or(None);
    match count {
        Some(c) if c > limit => Err(ApiError::new("rate_limited", "rate limit exceeded")),
        _ => Ok(()),
    }
}

pub fn verify(ctx: &Ctx) -> Result<Auth, ApiError> {
    let header = ctx
        .headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            ctx.headers
                .get("x-puppetry-auth")
                .and_then(|v| v.to_str().ok())
                .filter(|s| !s.is_empty())
        })
        .ok_or_else(|| ApiError::new("unauthorized", "missing Puppetry1 authorization"))?;

    let fields = parse_header(header)
        .ok_or_else(|| ApiError::new("unauthorized", "malformed Puppetry1 authorization"))?;
    let device = fields.get("device").cloned().unwrap_or_default();
    let ts = fields.get("ts").cloned().unwrap_or_default();
    let nonce = fields.get("nonce").cloned().unwrap_or_default();
    let sig = fields.get("sig").cloned().unwrap_or_default();
    if ts.is_empty() || nonce.is_empty() || sig.is_empty() {
        return Err(ApiError::new(
            "unauthorized",
            "incomplete Puppetry1 authorization",
        ));
    }

    // IP rate limit first (also covers enroll, where there is no device yet).
    {
        let conn = ctx.state.conn();
        rate_limit(&conn, &format!("ip:{}", ctx.peer_ip), IP_LIMIT)?;
    }

    let sig_bin = unb64u(&sig)
        .ok_or_else(|| ApiError::new("unauthorized", "invalid key or signature encoding"))?;

    let (device_id_value, role, ed_pub_bin) = if !device.is_empty() {
        let conn = ctx.state.conn();
        let row: Option<(String, String, String, String)> = conn
            .query_row(
                "SELECT id, role, ed_pub, status FROM thread_devices WHERE id = ?1",
                rusqlite::params![device],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .optional()
            .map_err(db_err)?;
        let Some((id, role, ed_pub, status)) = row else {
            return Err(ApiError::new("unauthorized", "unknown device"));
        };
        if status != "active" {
            return Err(ApiError::new("unauthorized", "device revoked"));
        }
        let ed = unb64u(&ed_pub)
            .ok_or_else(|| ApiError::new("unauthorized", "invalid key or signature encoding"))?;
        (id, role, ed)
    } else {
        // enroll: device is empty and the public key rides in the body.
        let body = ctx
            .json
            .ok_or_else(|| ApiError::new("unauthorized", "enroll requires ed25519_pub in body"))?;
        let ed_pub = body
            .get("ed25519_pub")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if ed_pub.is_empty() {
            return Err(ApiError::new(
                "unauthorized",
                "enroll requires ed25519_pub in body",
            ));
        }
        let role = body.get("role").and_then(|v| v.as_str()).unwrap_or("");
        if role != "agent" && role != "controller" {
            return Err(ApiError::new("invalid_request", "invalid role"));
        }
        let ed = unb64u(ed_pub)
            .ok_or_else(|| ApiError::new("unauthorized", "invalid key or signature encoding"))?;
        (device_id(role, &ed), role.to_string(), ed)
    };

    if sig_bin.len() != 64 || ed_pub_bin.len() != 32 {
        return Err(ApiError::new(
            "unauthorized",
            "invalid key or signature encoding",
        ));
    }
    if !ts.chars().all(|c| c.is_ascii_digit()) {
        return Err(ApiError::new("unauthorized", "timestamp out of range"));
    }
    let ts_num: i64 = ts.parse().unwrap_or(0);
    if (now_secs() - ts_num).abs() > TS_WINDOW {
        return Err(ApiError::new("unauthorized", "timestamp out of range"));
    }

    let body_hash = hex(Sha256::digest(ctx.body_raw).as_slice());
    let message = format!(
        "Puppetry1\n{}\n{}\n{}\n{}\n{}",
        ctx.method, ctx.signed_path, body_hash, ts, nonce
    );

    let verifier: [u8; 32] = ed_pub_bin
        .as_slice()
        .try_into()
        .map_err(|_| ApiError::new("unauthorized", "invalid key or signature encoding"))?;
    let vk = VerifyingKey::from_bytes(&verifier)
        .map_err(|_| ApiError::new("unauthorized", "invalid key or signature encoding"))?;
    let signature: [u8; 64] = sig_bin
        .as_slice()
        .try_into()
        .map_err(|_| ApiError::new("unauthorized", "invalid key or signature encoding"))?;
    let signature = Signature::from_bytes(&signature);
    if vk.verify(message.as_bytes(), &signature).is_err() {
        return Err(ApiError::new(
            "unauthorized",
            "signature verification failed",
        ));
    }

    // Nonce replay protection: the (device_id, nonce) primary key makes re-use fail.
    {
        let conn = ctx.state.conn();
        let inserted = conn
            .execute(
                "INSERT INTO thread_nonces (device_id, nonce, ts) VALUES (?1, ?2, ?3)",
                rusqlite::params![device_id_value, nonce, ts_num],
            )
            .is_ok();
        if !inserted {
            return Err(ApiError::new("replay_detected", "nonce already used"));
        }
    }

    {
        let conn = ctx.state.conn();
        rate_limit(&conn, &format!("dev:{device_id_value}"), DEVICE_LIMIT)?;
    }

    Ok(Auth {
        device_id: device_id_value,
        role,
    })
}
