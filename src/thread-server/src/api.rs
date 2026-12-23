//! Thread Lite Relay (L1) endpoint handlers — Rust port of the PHP `Relay.php`.
//!
//! Zero knowledge: every blob/envelope/meta is stored and echoed as an opaque string.
//! Nothing in this crate attempts to decrypt anything.

use axum::http::HeaderMap;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};

use crate::auth::{self, now_ms, now_secs};
use crate::error::{db_err, ApiError};
use crate::util::{parse_query, random_b64u, random_hex};
use crate::AppState;

const DEFAULT_HB_MS: i64 = 30000;
const ONLINE_WINDOW_SEC: i64 = 90;

pub struct Ctx<'a> {
    pub state: &'a AppState,
    pub method: &'a str,
    /// Path + canonical query exactly as covered by the Puppetry1-Sig signature.
    pub signed_path: &'a str,
    pub body_raw: &'a [u8],
    pub json: Option<&'a Value>,
    pub query: &'a str,
    pub headers: &'a HeaderMap,
    pub peer_ip: &'a str,
}

impl<'a> Ctx<'a> {
    pub fn q(&self, name: &str) -> Option<String> {
        parse_query(self.query)
            .into_iter()
            .find(|(k, _)| k == name)
            .map(|(_, v)| v)
    }
}

fn is_id(s: &str) -> bool {
    !s.is_empty()
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn is_digits(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())
}

fn vstr(v: &Value, key: &str) -> String {
    match v.get(key) {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        Some(Value::Bool(b)) => b.to_string(),
        _ => String::new(),
    }
}

fn vint(v: &Value, key: &str, default: i64) -> i64 {
    match v.get(key) {
        Some(Value::Number(n)) => n
            .as_i64()
            .or_else(|| n.as_f64().map(|f| f as i64))
            .unwrap_or(default),
        Some(Value::String(s)) => s.trim().parse::<i64>().unwrap_or(default),
        _ => default,
    }
}

fn json_field(raw: &Option<String>, fallback: Value) -> Value {
    match raw.as_deref().map(serde_json::from_str::<Value>) {
        Some(Ok(v)) if !v.is_null() => v,
        _ => fallback,
    }
}

fn presence_of(last_seen: Option<i64>) -> Value {
    match last_seen {
        None => json!({ "online": false, "last_seen": Value::Null, "age_sec": Value::Null }),
        Some(ts) => {
            let age = now_secs() - ts;
            json!({ "online": age < ONLINE_WINDOW_SEC, "last_seen": ts * 1000, "age_sec": age })
        }
    }
}

fn is_bound(conn: &Connection, agent_id: &str, controller_id: &str) -> bool {
    conn.query_row(
        "SELECT id FROM thread_bindings WHERE agent_id = ?1 AND controller_id = ?2 AND status = 'active'",
        params![agent_id, controller_id],
        |r| r.get::<_, String>(0),
    )
    .optional()
    .ok()
    .flatten()
    .is_some()
}

fn is_online(conn: &Connection, agent_id: &str) -> bool {
    let last: Option<Option<i64>> = conn
        .query_row(
            "SELECT last_seen FROM thread_devices WHERE id = ?1",
            params![agent_id],
            |r| r.get(0),
        )
        .optional()
        .ok()
        .flatten();
    match last {
        Some(Some(ts)) => now_secs() - ts < ONLINE_WINDOW_SEC,
        _ => false,
    }
}

// ---------------------------------------------------------------------------
// Routing
// ---------------------------------------------------------------------------

pub fn route(ctx: &Ctx, segs: &[&str]) -> Result<(u16, Value), ApiError> {
    let m = ctx.method;
    match (m, segs) {
        ("GET", ["v1", "health"]) => health(ctx),
        ("GET", [".well-known", "puppetry"]) => Ok((200, discovery_json())),
        ("POST", ["v1", "devices", "enroll"]) => enroll(ctx),
        ("POST", ["v1", "agent", "hb"]) => heartbeat(ctx),
        ("POST", ["v1", "bindings"]) => binding_register(ctx),
        ("GET", ["v1", "bindings"]) => binding_list(ctx),
        ("DELETE", ["v1", "bindings", id]) if is_id(id) => binding_revoke(ctx, id),
        ("POST", ["v1", "pairings"]) => pairing_create(ctx),
        ("POST", ["v1", "pairings", id, "invitation"]) if is_id(id) => pairing_invitation(ctx, id),
        ("GET", ["v1", "pairings", id]) if is_id(id) => pairing_get(ctx, id),
        ("POST", ["v1", "pairings", id, "result"]) if is_id(id) => pairing_result(ctx, id),
        ("POST", ["v1", "pairings", id, "cancel"]) if is_id(id) => pairing_cancel(ctx, id),
        ("GET", ["v1", "agents", id]) if is_id(id) => agent_get(ctx, id),
        ("PUT", ["v1", "agents", id, "digest"]) if is_id(id) => digest_put(ctx, id),
        ("GET", ["v1", "agents", id, "digest"]) if is_id(id) => digest_get(ctx, id),
        ("POST", ["v1", "agents", id, "commands"]) if is_id(id) => command_submit(ctx, id),
        ("GET", ["v1", "commands", id]) if is_id(id) => command_get(ctx, id),
        ("POST", ["v1", "commands", id, "result"]) if is_id(id) => command_result(ctx, id),
        ("POST", ["v1", "transfers"]) => transfer_create(ctx),
        // Spec says PUT; POST is accepted as a compatibility fallback.
        ("PUT", ["v1", "transfers", id, "chunks", seq])
        | ("POST", ["v1", "transfers", id, "chunks", seq])
            if is_id(id) && is_digits(seq) =>
        {
            transfer_chunk_put(ctx, id, seq)
        }
        ("GET", ["v1", "transfers", id, "chunks"]) if is_id(id) => transfer_chunks_get(ctx, id),
        ("POST", ["v1", "transfers", id, "result"]) if is_id(id) => transfer_result(ctx, id),
        ("GET", ["v1", "transfers", id]) if is_id(id) => transfer_get(ctx, id),
        ("DELETE", ["v1", "transfers", id]) if is_id(id) => transfer_delete(ctx, id),
        _ => Err(ApiError::new("not_found", "route not found")),
    }
}

// ---------------------------------------------------------------------------
// Discovery / health
// ---------------------------------------------------------------------------

fn discovery_json() -> Value {
    json!({
        "protocol": ["1.0"],
        "deployment": "lite",
        "levels": ["L0", "L1"],
        "features": ["mailbox", "digest", "pair-poll", "json"],
        "tunnel": false,
        "long_poll": false,
        "auth": ["sig-v1"],
        "encoding": ["json"],
        "heartbeat": { "min_ms": 15000, "max_ms": 120000, "default_ms": DEFAULT_HB_MS },
        "limits": { "max_body": 262144, "max_cmds": 16, "max_result": 65536, "max_digest": 131072 }
    })
}

fn health(ctx: &Ctx) -> Result<(u16, Value), ApiError> {
    let db_ok = {
        let conn = ctx.state.conn();
        conn.query_row("SELECT 1", [], |r| r.get::<_, i64>(0))
            .is_ok()
    };
    Ok((
        200,
        json!({
            "ok": db_ok,
            "deployment": "lite",
            "version": "0.1.0",
            "time": now_ms(),
            "db": if db_ok { "ok" } else { "error" }
        }),
    ))
}

// ---------------------------------------------------------------------------
// Devices / bindings
// ---------------------------------------------------------------------------

fn enroll(ctx: &Ctx) -> Result<(u16, Value), ApiError> {
    let v = ctx
        .json
        .ok_or_else(|| ApiError::new("invalid_request", "json body required"))?;
    let role = vstr(v, "role");
    if role != "agent" && role != "controller" {
        return Err(ApiError::new("invalid_request", "invalid role"));
    }
    let ed_pub = vstr(v, "ed25519_pub");
    match crate::util::unb64u(&ed_pub) {
        Some(b) if b.len() == 32 => {}
        _ => return Err(ApiError::new("invalid_request", "invalid ed25519_pub")),
    }

    let a = auth::verify(ctx)?;

    let x = vstr(v, "x25519_pub");
    let x_opt: Option<String> = if x.is_empty() {
        None
    } else {
        match crate::util::unb64u(&x) {
            Some(b) if b.len() == 32 => Some(x),
            _ => return Err(ApiError::new("invalid_request", "invalid x25519_pub")),
        }
    };
    let name = vstr(v, "name");
    let name_opt: Option<String> = if name.is_empty() { None } else { Some(name) };
    let now = now_secs();
    {
        let conn = ctx.state.conn();
        conn.execute(
            "INSERT INTO thread_devices (id, role, ed_pub, x_pub, name, status, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, 'active', ?6) ON CONFLICT(id) DO NOTHING",
            params![a.device_id, role, ed_pub, x_opt, name_opt, now],
        )
        .map_err(db_err)?;
    }
    Ok((201, json!({ "device_id": a.device_id })))
}

fn binding_register(ctx: &Ctx) -> Result<(u16, Value), ApiError> {
    let v = ctx
        .json
        .ok_or_else(|| ApiError::new("invalid_request", "json body required"))?;
    let a = auth::verify(ctx)?;

    let binding_id = vstr(v, "binding_id");
    let agent_id = vstr(v, "agent_id");
    let agent_ed = vstr(v, "agent_ed");
    let controller_id = vstr(v, "controller_id");
    let controller_ed = vstr(v, "controller_ed");
    let agent_sig = v
        .get("agent_sig")
        .and_then(|x| x.as_str())
        .map(|s| s.to_string());
    let controller_sig = v
        .get("controller_sig")
        .and_then(|x| x.as_str())
        .map(|s| s.to_string());
    let scopes: Vec<Value> = match v.get("scopes") {
        Some(Value::Array(items)) => items.clone(),
        _ => Vec::new(),
    };

    if !binding_id.starts_with("bd_") {
        return Err(ApiError::new("invalid_request", "invalid binding_id"));
    }
    if a.device_id != agent_id && a.device_id != controller_id {
        return Err(ApiError::new(
            "policy_denied",
            "binding requires an involved device",
        ));
    }
    let agent_ed_bin = match crate::util::unb64u(&agent_ed) {
        Some(b) if b.len() == 32 => b,
        _ => {
            return Err(ApiError::new(
                "invalid_request",
                "invalid binding public keys",
            ))
        }
    };
    let controller_ed_bin = match crate::util::unb64u(&controller_ed) {
        Some(b) if b.len() == 32 => b,
        _ => {
            return Err(ApiError::new(
                "invalid_request",
                "invalid binding public keys",
            ))
        }
    };
    if agent_id != crate::util::device_id("agent", &agent_ed_bin) {
        return Err(ApiError::new(
            "invalid_request",
            "agent_id does not match agent_ed",
        ));
    }
    if controller_id != crate::util::device_id("controller", &controller_ed_bin) {
        return Err(ApiError::new(
            "invalid_request",
            "controller_id does not match controller_ed",
        ));
    }

    let conn = ctx.state.conn();
    let agent_role: Option<(String, String)> = conn
        .query_row(
            "SELECT role, status FROM thread_devices WHERE id = ?1",
            params![agent_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(db_err)?;
    let controller_role: Option<(String, String)> = conn
        .query_row(
            "SELECT role, status FROM thread_devices WHERE id = ?1",
            params![controller_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(db_err)?;
    let (Some((agent_role, _)), Some((controller_role, _))) = (agent_role, controller_role) else {
        return Err(ApiError::new(
            "binding_not_found",
            "agent or controller not enrolled",
        ));
    };
    if agent_role != "agent" || controller_role != "controller" {
        return Err(ApiError::new("invalid_request", "role mismatch"));
    }

    let now = now_secs();
    let scopes_json = serde_json::to_string(&scopes).unwrap_or_else(|_| "[]".to_string());
    conn.execute(
        "INSERT INTO thread_bindings (id, agent_id, controller_id, scopes, agent_sig, controller_sig, status, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'active', ?7)
         ON CONFLICT(id) DO UPDATE SET scopes = excluded.scopes, agent_sig = excluded.agent_sig, controller_sig = excluded.controller_sig",
        params![binding_id, agent_id, controller_id, scopes_json, agent_sig, controller_sig, now],
    )
    .map_err(db_err)?;

    Ok((201, json!({ "binding_id": binding_id, "status": "active" })))
}

fn binding_list(ctx: &Ctx) -> Result<(u16, Value), ApiError> {
    let a = auth::verify(ctx)?;
    let controller_id = ctx.q("controller_id").unwrap_or_default();
    let agent_id = ctx.q("agent_id").unwrap_or_default();
    if controller_id.is_empty() == agent_id.is_empty() {
        return Err(ApiError::new(
            "invalid_request",
            "exactly one of controller_id or agent_id is required",
        ));
    }

    let conn = ctx.state.conn();
    let mut out: Vec<Value> = Vec::new();

    if !controller_id.is_empty() {
        if controller_id != a.device_id {
            return Err(ApiError::new(
                "policy_denied",
                "cannot list other controllers",
            ));
        }
        let mut stmt = conn
            .prepare(
                "SELECT b.id, b.agent_id, b.controller_id, b.scopes, b.created_at, b.status,
                        d.name, d.last_seen, d.models, d.caps, d.limits
                 FROM thread_bindings b LEFT JOIN thread_devices d ON d.id = b.agent_id
                 WHERE b.controller_id = ?1 AND b.status = 'active' ORDER BY b.created_at DESC",
            )
            .map_err(db_err)?;
        let mapped = stmt
            .query_map(params![controller_id], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, Option<String>>(3)?,
                    r.get::<_, i64>(4)?,
                    r.get::<_, String>(5)?,
                    r.get::<_, Option<String>>(6)?,
                    r.get::<_, Option<i64>>(7)?,
                    r.get::<_, Option<String>>(8)?,
                    r.get::<_, Option<String>>(9)?,
                    r.get::<_, Option<String>>(10)?,
                ))
            })
            .map_err(db_err)?;
        for row in mapped {
            let (bid, aid, cid, scopes, created, status, name, last_seen, models, caps, limits) =
                row.map_err(db_err)?;
            out.push(json!({
                "binding_id": bid,
                "agent_id": aid,
                "controller_id": cid,
                "scopes": json_field(&scopes, json!([])),
                "created_at": created * 1000,
                "status": status,
                "agent_name": name.unwrap_or_default(),
                "presence": presence_of(last_seen),
                "models": json_field(&models, Value::Null),
                "caps": json_field(&caps, json!([])),
                "limits": json_field(&limits, Value::Null),
            }));
        }
    } else {
        if agent_id != a.device_id {
            return Err(ApiError::new("policy_denied", "cannot list other agents"));
        }
        let mut stmt = conn
            .prepare(
                "SELECT b.id, b.agent_id, b.controller_id, b.scopes, b.created_at, b.status,
                        d.name, d.last_seen
                 FROM thread_bindings b LEFT JOIN thread_devices d ON d.id = b.controller_id
                 WHERE b.agent_id = ?1 AND b.status = 'active' ORDER BY b.created_at DESC",
            )
            .map_err(db_err)?;
        let mapped = stmt
            .query_map(params![agent_id], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, Option<String>>(3)?,
                    r.get::<_, i64>(4)?,
                    r.get::<_, String>(5)?,
                    r.get::<_, Option<String>>(6)?,
                    r.get::<_, Option<i64>>(7)?,
                ))
            })
            .map_err(db_err)?;
        for row in mapped {
            let (bid, aid, cid, scopes, created, status, name, last_seen) = row.map_err(db_err)?;
            out.push(json!({
                "binding_id": bid,
                "agent_id": aid,
                "controller_id": cid,
                "scopes": json_field(&scopes, json!([])),
                "created_at": created * 1000,
                "status": status,
                "controller_name": name.unwrap_or_default(),
                "presence": presence_of(last_seen),
            }));
        }
    }

    Ok((200, json!({ "bindings": out })))
}

fn binding_revoke(ctx: &Ctx, binding_id: &str) -> Result<(u16, Value), ApiError> {
    let a = auth::verify(ctx)?;
    let conn = ctx.state.conn();
    let row: Option<(String, String, String)> = conn
        .query_row(
            "SELECT id, agent_id, controller_id FROM thread_bindings WHERE id = ?1",
            params![binding_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()
        .map_err(db_err)?;
    let Some((_id, agent_id, controller_id)) = row else {
        return Err(ApiError::new("binding_not_found", "binding not found"));
    };
    if a.device_id != agent_id && a.device_id != controller_id {
        return Err(ApiError::new(
            "policy_denied",
            "not a party to this binding",
        ));
    }
    conn.execute(
        "UPDATE thread_bindings SET status = 'revoked', revoked_at = ?1 WHERE id = ?2 AND status = 'active'",
        params![now_secs(), binding_id],
    )
    .map_err(db_err)?;
    conn.execute(
        "UPDATE thread_devices SET binding_epoch = binding_epoch + 1 WHERE id = ?1",
        params![agent_id],
    )
    .map_err(db_err)?;
    Ok((200, json!({ "revoked": true })))
}

fn agent_get(ctx: &Ctx, agent_id: &str) -> Result<(u16, Value), ApiError> {
    let a = auth::verify(ctx)?;
    if a.role != "controller" {
        return Err(ApiError::new("policy_denied", "controller role required"));
    }
    let conn = ctx.state.conn();
    if !is_bound(&conn, agent_id, &a.device_id) {
        return Err(ApiError::new(
            "binding_not_found",
            "not bound to this agent",
        ));
    }
    let row: Option<(String, Option<String>, Option<i64>, Option<String>, Option<String>, Option<String>)> = conn
        .query_row(
            "SELECT id, name, last_seen, models, caps, limits FROM thread_devices WHERE id = ?1 AND role = 'agent'",
            params![agent_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
        )
        .optional()
        .map_err(db_err)?;
    let Some((id, name, last_seen, models, caps, limits)) = row else {
        return Err(ApiError::new("agent_not_found", "agent not found"));
    };
    Ok((
        200,
        json!({
            "agent_id": id,
            "name": name.unwrap_or_default(),
            "presence": presence_of(last_seen),
            "models": json_field(&models, Value::Null),
            "caps": json_field(&caps, json!([])),
            "limits": json_field(&limits, Value::Null),
        }),
    ))
}

// ---------------------------------------------------------------------------
// Heartbeat
// ---------------------------------------------------------------------------

fn heartbeat(ctx: &Ctx) -> Result<(u16, Value), ApiError> {
    let null = Value::Null;
    let v = ctx.json.unwrap_or(&null);
    let a = auth::verify(ctx)?;
    if a.role != "agent" {
        return Err(ApiError::new(
            "policy_denied",
            "heartbeat requires an agent device",
        ));
    }
    let agent_id = a.device_id.clone();
    if let Some(x) = v.get("agent_id") {
        if x.as_str() != Some(agent_id.as_str()) {
            return Err(ApiError::new(
                "unauthorized",
                "agent_id does not match device identity",
            ));
        }
    }

    let now = now_secs();
    let digest = v.get("digest").filter(|d| d.is_object());
    let models_s = v
        .get("models")
        .filter(|x| !x.is_null())
        .map(|x| x.to_string());
    let caps_s = v
        .get("caps")
        .filter(|x| !x.is_null())
        .map(|x| x.to_string());
    let limits_s = v
        .get("limits")
        .filter(|x| !x.is_null())
        .map(|x| x.to_string());

    let mut conn = ctx.state.conn();
    let tx = conn.transaction().map_err(db_err)?;
    tx.execute(
        "UPDATE thread_devices SET last_seen = ?1,
           models = COALESCE(?2, models), caps = COALESCE(?3, caps), limits = COALESCE(?4, limits)
         WHERE id = ?5",
        params![now, models_s, caps_s, limits_s, agent_id],
    )
    .map_err(db_err)?;

    if let Some(Value::Array(acks)) = v.get("acks") {
        for ack in acks {
            if let Some(cid) = ack.get("command_id").and_then(|x| x.as_str()) {
                tx.execute(
                    "UPDATE thread_mailbox SET state = 'done' WHERE device_id = ?1 AND msg_id = ?2",
                    params![agent_id, cid],
                )
                .map_err(db_err)?;
            }
        }
    }

    type MailRow = (i64, String, String, i64, i64, Option<String>);
    let mailbox: Vec<MailRow> = {
        let mut stmt = tx
            .prepare(
                "SELECT m.seq, m.msg_id, m.payload, m.exp, m.deliver_count, c.binding_id
                 FROM thread_mailbox m LEFT JOIN thread_commands c ON c.id = m.msg_id
                 WHERE m.device_id = ?1 AND m.state = 'queued' AND m.exp > ?2
                 ORDER BY m.seq LIMIT 16",
            )
            .map_err(db_err)?;
        let mapped = stmt
            .query_map(params![agent_id, now], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, i64>(3)?,
                    r.get::<_, i64>(4)?,
                    r.get::<_, Option<String>>(5)?,
                ))
            })
            .map_err(db_err)?;
        mapped.collect::<Result<Vec<_>, _>>().map_err(db_err)?
    };
    for (seq, _, _, _, _, _) in &mailbox {
        tx.execute(
            "UPDATE thread_mailbox SET deliver_count = deliver_count + 1 WHERE seq = ?1",
            params![seq],
        )
        .map_err(db_err)?;
    }

    let revoked: Vec<String> = {
        let mut stmt = tx
            .prepare("SELECT id FROM thread_bindings WHERE agent_id = ?1 AND status = 'revoked'")
            .map_err(db_err)?;
        let mapped = stmt
            .query_map(params![agent_id], |r| r.get::<_, String>(0))
            .map_err(db_err)?;
        mapped.collect::<Result<Vec<_>, _>>().map_err(db_err)?
    };
    let epoch: i64 = tx
        .query_row(
            "SELECT binding_epoch FROM thread_devices WHERE id = ?1",
            params![agent_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(db_err)?
        .unwrap_or(0);

    if let Some(d) = digest {
        if d.get("rev").is_some() || d.get("epoch").is_some() {
            let rev = vint(d, "rev", 0);
            let epoch_val = vint(d, "epoch", 0);
            tx.execute(
                "UPDATE thread_digests SET rev = ?1, epoch = ?2, updated_at = ?3 WHERE agent_id = ?4",
                params![rev, epoch_val, now, agent_id],
            )
            .map_err(db_err)?;
        }
    }

    tx.commit().map_err(db_err)?;

    let pairings: Vec<Value> = {
        let mut stmt = conn
            .prepare(
                "SELECT id, invitation_enc, invitation_ct, expires_at FROM thread_pairings
                 WHERE agent_id = ?1 AND state = 'invited' ORDER BY created_at ASC LIMIT 16",
            )
            .map_err(db_err)?;
        let mapped = stmt
            .query_map(params![agent_id], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, Option<String>>(1)?,
                    r.get::<_, Option<String>>(2)?,
                    r.get::<_, i64>(3)?,
                ))
            })
            .map_err(db_err)?;
        let rows: Vec<_> = mapped.collect::<Result<Vec<_>, _>>().map_err(db_err)?;
        rows.into_iter()
            .map(|(id, enc, ct, exp)| {
                json!({
                    "pairing_id": id,
                    "envelope": { "enc": enc.unwrap_or_default(), "ct": ct.unwrap_or_default() },
                    "exp": exp * 1000,
                })
            })
            .collect()
    };

    let transfers: Vec<Value> = {
        let mut stmt = conn
            .prepare(
                "SELECT id, binding_id, direction, total_chunks, created_at FROM thread_transfers
                 WHERE agent_id = ?1 AND state = 'open' AND exp > ?2 ORDER BY created_at ASC LIMIT 16",
            )
            .map_err(db_err)?;
        let mapped = stmt
            .query_map(params![agent_id, now], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, i64>(3)?,
                    r.get::<_, i64>(4)?,
                ))
            })
            .map_err(db_err)?;
        let rows: Vec<_> = mapped.collect::<Result<Vec<_>, _>>().map_err(db_err)?;
        rows.into_iter()
            .map(|(id, bid, direction, total, created)| {
                json!({
                    "id": id,
                    "binding_id": bid,
                    "direction": direction,
                    "total_chunks": total,
                    "created_at": created * 1000,
                })
            })
            .collect()
    };

    let commands: Vec<Value> = mailbox
        .iter()
        .map(|(_, msg_id, payload, exp, deliver_count, binding_id)| {
            json!({
                "id": msg_id,
                "binding_id": binding_id.clone().unwrap_or_default(),
                "envelope": payload,
                "exp": exp * 1000,
                "attempt": deliver_count + 1,
            })
        })
        .collect();

    Ok((
        200,
        json!({
            "v": 1,
            "server_time": now_ms(),
            "next_hb_ms": DEFAULT_HB_MS,
            "commands": commands,
            "pairings": pairings,
            "transfers": transfers,
            "bindings": { "revoked": revoked, "epoch": epoch },
        }),
    ))
}

// ---------------------------------------------------------------------------
// Digest
// ---------------------------------------------------------------------------

fn digest_put(ctx: &Ctx, agent_id: &str) -> Result<(u16, Value), ApiError> {
    let null = Value::Null;
    let v = ctx.json.unwrap_or(&null);
    let a = auth::verify(ctx)?;
    if a.device_id != agent_id || a.role != "agent" {
        return Err(ApiError::new(
            "policy_denied",
            "digest upload requires the agent itself",
        ));
    }
    let epoch = vint(v, "epoch", 0);
    let rev = vint(v, "rev", 0);
    let blob = vstr(v, "blob");
    if blob.is_empty() || blob.len() > 200000 {
        return Err(ApiError::new("payload_too_large", "digest blob too large"));
    }
    let conn = ctx.state.conn();
    conn.execute(
        "INSERT INTO thread_digests (agent_id, epoch, rev, payload, updated_at) VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(agent_id) DO UPDATE SET epoch = excluded.epoch, rev = excluded.rev,
           payload = excluded.payload, updated_at = excluded.updated_at",
        params![agent_id, epoch, rev, blob, now_secs()],
    )
    .map_err(db_err)?;
    Ok((200, json!({ "ok": true, "rev": rev })))
}

fn digest_get(ctx: &Ctx, agent_id: &str) -> Result<(u16, Value), ApiError> {
    let a = auth::verify(ctx)?;
    let conn = ctx.state.conn();
    if a.role != "controller" || !is_bound(&conn, agent_id, &a.device_id) {
        return Err(ApiError::new(
            "binding_not_found",
            "not bound to this agent",
        ));
    }
    let row: Option<(i64, i64, String)> = conn
        .query_row(
            "SELECT epoch, rev, payload FROM thread_digests WHERE agent_id = ?1",
            params![agent_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()
        .map_err(db_err)?;
    let Some((epoch, rev, payload)) = row else {
        return Err(ApiError::new("not_found", "no digest available"));
    };
    if let Some(nm) = ctx.q("if_none_match") {
        if !nm.is_empty() && nm == rev.to_string() {
            return Ok((304, Value::Null));
        }
    }
    Ok((200, json!({ "epoch": epoch, "rev": rev, "blob": payload })))
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

fn command_submit(ctx: &Ctx, agent_id: &str) -> Result<(u16, Value), ApiError> {
    let v = ctx
        .json
        .ok_or_else(|| ApiError::new("invalid_request", "json body required"))?;
    let a = auth::verify(ctx)?;
    if a.role != "controller" {
        return Err(ApiError::new("policy_denied", "controller role required"));
    }
    let command_id = vstr(v, "command_id");
    let binding_id = vstr(v, "binding_id");
    let envelope = vstr(v, "envelope");
    let mut exp = vint(v, "exp", 0);

    if !command_id.starts_with("cmd_") {
        return Err(ApiError::new("invalid_request", "invalid command_id"));
    }
    if envelope.is_empty() || envelope.len() > 200000 {
        return Err(ApiError::new(
            "payload_too_large",
            "command envelope too large",
        ));
    }

    let now = now_secs();
    let mut conn = ctx.state.conn();
    let binding: Option<(String, String)> = conn
        .query_row(
            "SELECT agent_id, controller_id FROM thread_bindings
             WHERE id = ?1 AND agent_id = ?2 AND controller_id = ?3 AND status = 'active'",
            params![binding_id, agent_id, a.device_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(db_err)?;
    if binding.is_none() {
        return Err(ApiError::new("binding_not_found", "no active binding"));
    }

    if exp == 0 {
        exp = now + 86400;
    } else if exp > 100_000_000_000 {
        exp /= 1000;
    }
    if exp < now {
        return Err(ApiError::new("expired", "command already expired"));
    }

    let tx = conn.transaction().map_err(db_err)?;
    tx.execute(
        "INSERT INTO thread_commands (id, agent_id, controller_id, binding_id, state, exp)
         VALUES (?1, ?2, ?3, ?4, 'queued', ?5) ON CONFLICT(id) DO NOTHING",
        params![command_id, agent_id, a.device_id, binding_id, exp],
    )
    .map_err(db_err)?;
    tx.execute(
        "INSERT INTO thread_mailbox (device_id, msg_id, kind, payload, exp, state, created_at)
         VALUES (?1, ?2, 'cmd', ?3, ?4, 'queued', ?5)
         ON CONFLICT(device_id, msg_id) DO UPDATE SET payload = excluded.payload",
        params![agent_id, command_id, envelope, exp, now],
    )
    .map_err(db_err)?;
    tx.commit().map_err(db_err)?;

    let online = is_online(&conn, agent_id);
    Ok((202, json!({ "state": "queued", "agent_offline": !online })))
}

fn command_get(ctx: &Ctx, command_id: &str) -> Result<(u16, Value), ApiError> {
    let a = auth::verify(ctx)?;
    let conn = ctx.state.conn();
    let row: Option<(String, String, String, String, Option<String>, Option<String>, Option<i64>)> = conn
        .query_row(
            "SELECT id, controller_id, agent_id, state, result_blob, result_state, updated_at FROM thread_commands WHERE id = ?1",
            params![command_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?)),
        )
        .optional()
        .map_err(db_err)?;
    let Some((id, controller_id, agent_id, state, result_blob, result_state, updated_at)) = row
    else {
        return Err(ApiError::new("not_found", "command not found"));
    };
    if a.device_id != controller_id && a.device_id != agent_id {
        return Err(ApiError::new(
            "policy_denied",
            "not a party to this command",
        ));
    }
    let mut payload = serde_json::Map::new();
    payload.insert("id".into(), json!(id));
    payload.insert("state".into(), json!(state));
    if let Some(blob) = result_blob.as_deref().filter(|b| !b.is_empty()) {
        payload.insert("result_envelope".into(), json!(blob));
        payload.insert("result_state".into(), json!(result_state));
    }
    if let Some(u) = updated_at {
        payload.insert("updated_at".into(), json!(u * 1000));
    }
    Ok((200, Value::Object(payload)))
}

fn command_result(ctx: &Ctx, command_id: &str) -> Result<(u16, Value), ApiError> {
    let null = Value::Null;
    let v = ctx.json.unwrap_or(&null);
    let a = auth::verify(ctx)?;
    if a.role != "agent" {
        return Err(ApiError::new("policy_denied", "agent role required"));
    }
    let conn = ctx.state.conn();
    let row: Option<(String, String)> = conn
        .query_row(
            "SELECT agent_id, state FROM thread_commands WHERE id = ?1",
            params![command_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(db_err)?;
    let Some((agent_id, _state)) = row else {
        return Err(ApiError::new("not_found", "command not found"));
    };
    if agent_id != a.device_id {
        return Err(ApiError::new(
            "policy_denied",
            "command belongs to another agent",
        ));
    }

    let envelope = vstr(v, "envelope");
    let mut state = vstr(v, "state");
    if state.is_empty() {
        state = "done".to_string();
    }
    let valid = ["done", "error", "accepted", "denied"];
    if !valid.contains(&state.as_str()) {
        state = "done".to_string();
    }
    if !envelope.is_empty() && envelope.len() > 200000 {
        return Err(ApiError::new(
            "payload_too_large",
            "result envelope too large",
        ));
    }
    let command_state = if state == "error" { "error" } else { "done" };
    let result_state = match state.as_str() {
        "accepted" | "denied" => state.clone(),
        "error" => "error".to_string(),
        _ => "done".to_string(),
    };
    let blob: Option<String> = if envelope.is_empty() {
        None
    } else {
        Some(envelope)
    };
    conn.execute(
        "UPDATE thread_commands SET state = ?1, result_blob = ?2, result_state = ?3, updated_at = ?4 WHERE id = ?5",
        params![command_state, blob, result_state, now_secs(), command_id],
    )
    .map_err(db_err)?;
    conn.execute(
        "UPDATE thread_mailbox SET state = 'done' WHERE device_id = ?1 AND msg_id = ?2",
        params![agent_id, command_id],
    )
    .map_err(db_err)?;
    Ok((200, json!({ "ok": true })))
}

// ---------------------------------------------------------------------------
// Pairings (controller-initiated invitation flow)
// ---------------------------------------------------------------------------

struct PairingRow {
    agent_id: String,
    psk_commit: String,
    state: String,
    result_enc: Option<String>,
    result_ct: Option<String>,
    reason: Option<String>,
    expires_at: i64,
}

fn pairing_row(conn: &Connection, id: &str) -> Result<Option<PairingRow>, ApiError> {
    conn.query_row(
        "SELECT agent_id, psk_commit, state, result_enc, result_ct, reason, expires_at
         FROM thread_pairings WHERE id = ?1",
        params![id],
        |r| {
            Ok(PairingRow {
                agent_id: r.get(0)?,
                psk_commit: r.get(1)?,
                state: r.get(2)?,
                result_enc: r.get(3)?,
                result_ct: r.get(4)?,
                reason: r.get(5)?,
                expires_at: r.get(6)?,
            })
        },
    )
    .optional()
    .map_err(db_err)
}

fn pairing_create(ctx: &Ctx) -> Result<(u16, Value), ApiError> {
    let null = Value::Null;
    let v = ctx.json.unwrap_or(&null);
    let a = auth::verify(ctx)?;
    if a.role != "agent" {
        return Err(ApiError::new(
            "policy_denied",
            "pairing requires an agent device",
        ));
    }
    let agent_id = a.device_id.clone();
    let mut pid = vstr(v, "pairing_id");
    if pid.is_empty() {
        pid = vstr(v, "pid");
    }
    if pid.is_empty() {
        pid = format!("pr_{}", random_b64u(16));
    } else if !pid.starts_with("pr_") {
        return Err(ApiError::new("invalid_request", "invalid pid"));
    }
    let agent_ed = vstr(v, "agent_ed");
    let agent_x = vstr(v, "agent_x");
    let psk_commit = vstr(v, "psk_commit");
    if psk_commit.is_empty() {
        return Err(ApiError::new("invalid_request", "psk_commit required"));
    }
    for val in [&agent_ed, &agent_x] {
        if !val.is_empty() {
            match crate::util::unb64u(val) {
                Some(b) if b.len() == 32 => {}
                _ => {
                    return Err(ApiError::new(
                        "invalid_request",
                        "invalid agent_ed or agent_x",
                    ))
                }
            }
        }
    }
    let mut exp = vint(v, "exp", 0);
    if exp == 0 {
        exp = (now_secs() + 300) * 1000;
    }
    if exp > 100_000_000_000 {
        exp /= 1000;
    }
    let opt = |s: &str| {
        if s.is_empty() {
            None
        } else {
            Some(s.to_string())
        }
    };
    let conn = ctx.state.conn();
    conn.execute(
        "INSERT INTO thread_pairings (id, agent_id, agent_ed, agent_x, psk_commit, state, created_at, expires_at)
         VALUES (?1, ?2, ?3, ?4, ?5, 'waiting', ?6, ?7)",
        params![pid, agent_id, opt(&agent_ed), opt(&agent_x), psk_commit, now_secs(), exp],
    )
    .map_err(db_err)?;
    Ok((201, json!({ "pairing_id": pid, "expires_at": exp * 1000 })))
}

fn pairing_invitation(ctx: &Ctx, pairing_id: &str) -> Result<(u16, Value), ApiError> {
    let v = ctx
        .json
        .ok_or_else(|| ApiError::new("invalid_request", "json body required"))?;
    let psk_commit = vstr(v, "psk_commit");
    let enc = vstr(v.get("envelope").unwrap_or(&Value::Null), "enc");
    let ct = vstr(v.get("envelope").unwrap_or(&Value::Null), "ct");
    if psk_commit.is_empty() || enc.is_empty() || ct.is_empty() {
        return Err(ApiError::new(
            "invalid_request",
            "psk_commit and envelope required",
        ));
    }
    if ct.len() > 200000 {
        return Err(ApiError::new("payload_too_large", "envelope too large"));
    }
    let conn = ctx.state.conn();
    let Some(p) = pairing_row(&conn, pairing_id)? else {
        return Err(ApiError::new("not_found", "pairing not found"));
    };
    if p.state != "waiting" {
        return Err(ApiError::new("expired", "pairing not waiting"));
    }
    if p.expires_at < now_secs() {
        conn.execute(
            "UPDATE thread_pairings SET state = 'expired' WHERE id = ?1",
            params![pairing_id],
        )
        .map_err(db_err)?;
        return Err(ApiError::new("expired", "pairing expired"));
    }
    if p.psk_commit != psk_commit {
        return Err(ApiError::new("unauthorized", "psk_commit mismatch"));
    }
    conn.execute(
        "UPDATE thread_pairings SET state = 'invited', invitation_enc = ?1, invitation_ct = ?2
         WHERE id = ?3 AND state = 'waiting'",
        params![enc, ct, pairing_id],
    )
    .map_err(db_err)?;
    Ok((200, json!({ "state": "invited" })))
}

fn pairing_get(ctx: &Ctx, pairing_id: &str) -> Result<(u16, Value), ApiError> {
    let commit = ctx
        .headers
        .get("x-puppetry-pairing-commit")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let conn = ctx.state.conn();
    let Some(p) = pairing_row(&conn, pairing_id)? else {
        return Err(ApiError::new("not_found", "pairing not found"));
    };
    if commit.is_empty() || commit != p.psk_commit {
        return Err(ApiError::new("unauthorized", "pairing commit mismatch"));
    }
    let mut out = json!({ "state": p.state, "exp": p.expires_at * 1000 });
    if p.state == "bound"
        && p.result_enc
            .as_deref()
            .map(|s| !s.is_empty())
            .unwrap_or(false)
    {
        out["result"] = json!({
            "enc": p.result_enc.clone().unwrap_or_default(),
            "ct": p.result_ct.clone().unwrap_or_default()
        });
    }
    if p.state == "rejected" {
        out["reason"] = json!(p.reason);
    }
    Ok((200, out))
}

fn pairing_result(ctx: &Ctx, pairing_id: &str) -> Result<(u16, Value), ApiError> {
    let null = Value::Null;
    let v = ctx.json.unwrap_or(&null);
    let a = auth::verify(ctx)?;
    if a.role != "agent" {
        return Err(ApiError::new("policy_denied", "agent role required"));
    }
    let conn = ctx.state.conn();
    let Some(p) = pairing_row(&conn, pairing_id)? else {
        return Err(ApiError::new("not_found", "pairing not found"));
    };
    if p.agent_id != a.device_id {
        return Err(ApiError::new("policy_denied", "not the pairing agent"));
    }
    if p.state != "invited" {
        return Err(ApiError::new(
            "invalid_request",
            "pairing not in invited state",
        ));
    }
    let state = vstr(v, "state");
    let reason = vstr(v, "reason");
    let envelope = v.get("envelope");
    if state == "bound" {
        let enc = vstr(envelope.unwrap_or(&Value::Null), "enc");
        let ct = vstr(envelope.unwrap_or(&Value::Null), "ct");
        if enc.is_empty() || ct.is_empty() {
            return Err(ApiError::new(
                "invalid_request",
                "envelope required for bound",
            ));
        }
        if ct.len() > 200000 {
            return Err(ApiError::new("payload_too_large", "envelope too large"));
        }
        conn.execute(
            "UPDATE thread_pairings SET state = 'bound', result_enc = ?1, result_ct = ?2
             WHERE id = ?3 AND state = 'invited'",
            params![enc, ct, pairing_id],
        )
        .map_err(db_err)?;
    } else if state == "rejected" {
        let reason = if reason.is_empty() {
            "rejected".to_string()
        } else {
            reason
        };
        conn.execute(
            "UPDATE thread_pairings SET state = 'rejected', reason = ?1 WHERE id = ?2 AND state = 'invited'",
            params![reason, pairing_id],
        )
        .map_err(db_err)?;
    } else {
        return Err(ApiError::new("invalid_request", "invalid state"));
    }
    Ok((200, json!({ "ok": true })))
}

fn pairing_cancel(ctx: &Ctx, pairing_id: &str) -> Result<(u16, Value), ApiError> {
    let null = Value::Null;
    let v = ctx.json.unwrap_or(&null);
    let conn = ctx.state.conn();
    let Some(p) = pairing_row(&conn, pairing_id)? else {
        return Err(ApiError::new("not_found", "pairing not found"));
    };
    let commit = vstr(v, "psk_commit");
    if commit.is_empty() || commit != p.psk_commit {
        let a = auth::verify(ctx)?;
        if a.device_id != p.agent_id {
            return Err(ApiError::new("policy_denied", "not authorized to cancel"));
        }
    }
    conn.execute(
        "UPDATE thread_pairings SET state = 'cancelled' WHERE id = ?1 AND state IN ('waiting','invited')",
        params![pairing_id],
    )
    .map_err(db_err)?;
    Ok((200, json!({ "cancelled": true })))
}

// ---------------------------------------------------------------------------
// Transfers (file data plane)
// ---------------------------------------------------------------------------

struct TransferRow {
    id: String,
    agent_id: String,
    controller_id: String,
    direction: String,
    meta: Option<String>,
    total_chunks: i64,
    chunk_size: i64,
    state: String,
    result_blob: Option<String>,
    exp: i64,
    created_at: i64,
}

fn transfer_row(conn: &Connection, id: &str) -> Result<Option<TransferRow>, ApiError> {
    conn.query_row(
        "SELECT id, agent_id, controller_id, direction, meta, total_chunks, chunk_size, state, result_blob, exp, created_at
         FROM thread_transfers WHERE id = ?1",
        params![id],
        |r| {
            Ok(TransferRow {
                id: r.get(0)?,
                agent_id: r.get(1)?,
                controller_id: r.get(2)?,
                direction: r.get(3)?,
                meta: r.get(4)?,
                total_chunks: r.get(5)?,
                chunk_size: r.get(6)?,
                state: r.get(7)?,
                result_blob: r.get(8)?,
                exp: r.get(9)?,
                created_at: r.get(10)?,
            })
        },
    )
    .optional()
    .map_err(db_err)
}

fn require_transfer_party(row: &TransferRow, device_id: &str) -> Result<(), ApiError> {
    if device_id != row.agent_id && device_id != row.controller_id {
        return Err(ApiError::new(
            "policy_denied",
            "not a party to this transfer",
        ));
    }
    Ok(())
}

fn require_open_transfer(conn: &Connection, id: &str) -> Result<TransferRow, ApiError> {
    let Some(row) = transfer_row(conn, id)? else {
        return Err(ApiError::new("not_found", "transfer not found"));
    };
    if row.state != "open" {
        return Err(ApiError::new("expired", "transfer is not open"));
    }
    if row.exp < now_secs() {
        return Err(ApiError::new("expired", "transfer expired"));
    }
    Ok(row)
}

fn transfer_create(ctx: &Ctx) -> Result<(u16, Value), ApiError> {
    let null = Value::Null;
    let v = ctx.json.unwrap_or(&null);
    let a = auth::verify(ctx)?;

    let agent_id = vstr(v, "agent_id");
    let binding_id = vstr(v, "binding_id");
    let direction = vstr(v, "direction");
    let meta = vstr(v, "meta");
    let total_chunks = vint(v, "total_chunks", 0);
    let chunk_size = vint(v, "chunk_size", 49152);

    if direction != "upload" && direction != "download" {
        return Err(ApiError::new(
            "invalid_request",
            "direction must be upload or download",
        ));
    }
    if !(1..=4096).contains(&total_chunks) {
        return Err(ApiError::new("invalid_request", "invalid total_chunks"));
    }
    if !(4096..=131072).contains(&chunk_size) {
        return Err(ApiError::new("invalid_request", "invalid chunk_size"));
    }
    if meta.len() > 200000 {
        return Err(ApiError::new(
            "payload_too_large",
            "meta envelope too large",
        ));
    }
    if direction == "download" && meta.is_empty() {
        return Err(ApiError::new(
            "invalid_request",
            "download transfer requires meta",
        ));
    }

    let conn = ctx.state.conn();
    let binding: Option<(String, String, String)> = conn
        .query_row(
            "SELECT agent_id, controller_id, status FROM thread_bindings WHERE id = ?1 AND agent_id = ?2 AND status = 'active'",
            params![binding_id, agent_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()
        .map_err(db_err)?;
    let Some((_aid, controller_id, _st)) = binding else {
        return Err(ApiError::new("binding_not_found", "no active binding"));
    };
    let is_agent = a.role == "agent";
    if is_agent {
        if a.device_id != agent_id {
            return Err(ApiError::new("policy_denied", "agent mismatch"));
        }
        if direction != "download" {
            return Err(ApiError::new(
                "policy_denied",
                "upload transfer must be created by the controller",
            ));
        }
    } else {
        if a.device_id != controller_id {
            return Err(ApiError::new("policy_denied", "not this controller"));
        }
        if direction != "upload" {
            return Err(ApiError::new(
                "policy_denied",
                "download transfer must be created by the agent",
            ));
        }
    }

    let mut transfer_id = vstr(v, "transfer_id");
    if transfer_id.is_empty() {
        transfer_id = format!("tr_{}", random_hex(12));
    } else if !(8..=64).contains(&transfer_id.len())
        || !transfer_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err(ApiError::new("invalid_request", "invalid transfer_id"));
    }
    let exists: Option<String> = conn
        .query_row(
            "SELECT id FROM thread_transfers WHERE id = ?1",
            params![transfer_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(db_err)?;
    if exists.is_some() {
        return Err(ApiError::new("conflict", "transfer_id already exists"));
    }

    let exp = now_secs() + 1800;
    let meta_opt: Option<String> = if meta.is_empty() { None } else { Some(meta) };
    conn.execute(
        "INSERT INTO thread_transfers (id, agent_id, controller_id, binding_id, direction, meta,
           total_chunks, chunk_size, state, exp, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'open', ?9, ?10)",
        params![
            transfer_id,
            agent_id,
            controller_id,
            binding_id,
            direction,
            meta_opt,
            total_chunks,
            chunk_size,
            exp,
            now_secs()
        ],
    )
    .map_err(db_err)?;

    Ok((
        201,
        json!({
            "transfer_id": transfer_id,
            "direction": direction,
            "total_chunks": total_chunks,
            "chunk_size": chunk_size,
            "exp": exp * 1000
        }),
    ))
}

fn transfer_get(ctx: &Ctx, transfer_id: &str) -> Result<(u16, Value), ApiError> {
    let a = auth::verify(ctx)?;
    let conn = ctx.state.conn();
    let Some(row) = transfer_row(&conn, transfer_id)? else {
        return Err(ApiError::new("not_found", "transfer not found"));
    };
    require_transfer_party(&row, &a.device_id)?;
    let mut out = json!({
        "transfer_id": row.id,
        "direction": row.direction,
        "state": row.state,
        "total_chunks": row.total_chunks,
        "chunk_size": row.chunk_size,
        "created_at": row.created_at * 1000,
        "exp": row.exp * 1000
    });
    if let Some(meta) = row.meta.as_deref().filter(|m| !m.is_empty()) {
        out["meta"] = json!(meta);
    }
    if let Some(blob) = row.result_blob.as_deref().filter(|b| !b.is_empty()) {
        out["result_blob"] = json!(blob);
    }
    Ok((200, out))
}

fn transfer_chunk_put(
    ctx: &Ctx,
    transfer_id: &str,
    seq_str: &str,
) -> Result<(u16, Value), ApiError> {
    let null = Value::Null;
    let v = ctx.json.unwrap_or(&null);
    let a = auth::verify(ctx)?;
    let conn = ctx.state.conn();
    let row = require_open_transfer(&conn, transfer_id)?;
    let seq: i64 = seq_str.parse().unwrap_or(-1);
    if seq < 0 || seq >= row.total_chunks {
        return Err(ApiError::new("invalid_request", "seq out of range"));
    }
    let blob = vstr(v, "blob");
    if blob.is_empty() || blob.len() > 200000 {
        return Err(ApiError::new(
            "payload_too_large",
            "chunk blob too large or empty",
        ));
    }
    let sender_role = if row.direction == "upload" {
        "controller"
    } else {
        "agent"
    };
    let sender_id = if sender_role == "agent" {
        row.agent_id.as_str()
    } else {
        row.controller_id.as_str()
    };
    if a.role != sender_role || a.device_id != sender_id {
        return Err(ApiError::new(
            "policy_denied",
            "not the sender of this transfer",
        ));
    }
    conn.execute(
        "INSERT INTO thread_transfer_chunks (transfer_id, seq, payload, created_at) VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(transfer_id, seq) DO UPDATE SET payload = excluded.payload, created_at = excluded.created_at",
        params![transfer_id, seq, blob, now_secs()],
    )
    .map_err(db_err)?;
    conn.execute(
        "UPDATE thread_transfers SET updated_at = ?1 WHERE id = ?2",
        params![now_secs(), transfer_id],
    )
    .map_err(db_err)?;
    Ok((200, json!({ "ok": true, "seq": seq })))
}

fn transfer_chunks_get(ctx: &Ctx, transfer_id: &str) -> Result<(u16, Value), ApiError> {
    let a = auth::verify(ctx)?;
    let conn = ctx.state.conn();
    let Some(row) = transfer_row(&conn, transfer_id)? else {
        return Err(ApiError::new("not_found", "transfer not found"));
    };
    let reader_role = if row.direction == "upload" {
        "agent"
    } else {
        "controller"
    };
    let reader_id = if reader_role == "agent" {
        row.agent_id.as_str()
    } else {
        row.controller_id.as_str()
    };
    if a.role != reader_role || a.device_id != reader_id {
        return Err(ApiError::new(
            "policy_denied",
            "not the receiver of this transfer",
        ));
    }
    let after: i64 = ctx
        .q("after_seq")
        .and_then(|s| s.parse().ok())
        .unwrap_or(-1);
    let limit: i64 = ctx
        .q("limit")
        .and_then(|s| s.parse().ok())
        .unwrap_or(8)
        .clamp(1, 32);

    let mut stmt = conn
        .prepare("SELECT seq, payload FROM thread_transfer_chunks WHERE transfer_id = ?1 AND seq > ?2 ORDER BY seq ASC LIMIT ?3")
        .map_err(db_err)?;
    let mapped = stmt
        .query_map(params![transfer_id, after, limit], |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))
        })
        .map_err(db_err)?;
    let rows: Vec<(i64, String)> = mapped.collect::<Result<Vec<_>, _>>().map_err(db_err)?;
    let chunks: Vec<Value> = rows
        .into_iter()
        .map(|(seq, payload)| json!({ "seq": seq, "blob": payload }))
        .collect();
    Ok((
        200,
        json!({
            "transfer_id": row.id,
            "state": row.state,
            "total_chunks": row.total_chunks,
            "chunks": chunks
        }),
    ))
}

fn transfer_result(ctx: &Ctx, transfer_id: &str) -> Result<(u16, Value), ApiError> {
    let null = Value::Null;
    let v = ctx.json.unwrap_or(&null);
    let a = auth::verify(ctx)?;
    let conn = ctx.state.conn();
    let Some(row) = transfer_row(&conn, transfer_id)? else {
        return Err(ApiError::new("not_found", "transfer not found"));
    };
    require_transfer_party(&row, &a.device_id)?;
    let state = {
        let s = vstr(v, "state");
        if s.is_empty() {
            "done".to_string()
        } else {
            s
        }
    };
    if !["done", "error", "cancelled"].contains(&state.as_str()) {
        return Err(ApiError::new("invalid_request", "invalid transfer state"));
    }
    let result_blob = vstr(v, "result_blob");
    if result_blob.len() > 200000 {
        return Err(ApiError::new("payload_too_large", "result_blob too large"));
    }
    let blob: Option<String> = if result_blob.is_empty() {
        None
    } else {
        Some(result_blob)
    };
    conn.execute(
        "UPDATE thread_transfers SET state = ?1, result_blob = ?2, updated_at = ?3 WHERE id = ?4",
        params![state, blob, now_secs(), transfer_id],
    )
    .map_err(db_err)?;
    Ok((200, json!({ "ok": true, "state": state })))
}

fn transfer_delete(ctx: &Ctx, transfer_id: &str) -> Result<(u16, Value), ApiError> {
    let a = auth::verify(ctx)?;
    let conn = ctx.state.conn();
    let Some(row) = transfer_row(&conn, transfer_id)? else {
        return Ok((200, json!({ "ok": true })));
    };
    require_transfer_party(&row, &a.device_id)?;
    conn.execute(
        "DELETE FROM thread_transfer_chunks WHERE transfer_id = ?1",
        params![transfer_id],
    )
    .map_err(db_err)?;
    conn.execute(
        "DELETE FROM thread_transfers WHERE id = ?1",
        params![transfer_id],
    )
    .map_err(db_err)?;
    Ok((200, json!({ "ok": true })))
}

// ---------------------------------------------------------------------------
// Garbage collection (opportunistic, mirrors PHP thread_gc)
// ---------------------------------------------------------------------------

pub fn gc(ctx: &Ctx) {
    let now = now_secs();
    let conn = ctx.state.conn();
    let _ = conn.execute(
        "DELETE FROM thread_nonces WHERE ts < ?1",
        params![now - 7200],
    );
    let _ = conn.execute(
        "DELETE FROM thread_rate WHERE minute < ?1",
        params![(now / 60) - 5],
    );
    let _ = conn.execute(
        "UPDATE thread_mailbox SET state = 'expired' WHERE state = 'queued' AND exp < ?1",
        params![now],
    );
    let _ = conn.execute(
        "UPDATE thread_commands SET state = 'expired' WHERE state = 'queued' AND exp < ?1",
        params![now],
    );
}
