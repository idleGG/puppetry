//! Thread Lite Relay (L1) — Rust server for Puppetry.
//!
//! A protocol-compatible reimplementation of the PHP Thread Lite server
//! (`src/un-halt.com/thread/`) with an embedded SQLite database.
//!
//! Usage: thread-server [--bind 127.0.0.1:8787] [--db thread.sqlite3] [--base-path /thread]

mod api;
mod auth;
mod db;
mod error;
mod util;

use std::net::SocketAddr;
use std::sync::{Arc, Mutex};

use axum::body::to_bytes;
use axum::extract::{ConnectInfo, Request, State};
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::Response;
use axum::Router;
use rusqlite::Connection;
use serde_json::{json, Value};

pub struct AppState {
    pub db: Mutex<Connection>,
    /// Optional route prefix when mounted under a sub-path, e.g. `/thread`.
    pub base_path: String,
}

impl AppState {
    pub fn conn(&self) -> std::sync::MutexGuard<'_, Connection> {
        self.db
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

/// Cap on request bodies (discovery advertises max_body=262144; allow some headroom).
const MAX_BODY: usize = 2 * 1024 * 1024;

fn json_response(status: u16, value: &Value) -> Response {
    let body = serde_json::to_vec(value).unwrap_or_else(|_| b"{}".to_vec());
    let mut res = Response::new(axum::body::Body::from(body));
    if let Ok(code) = StatusCode::from_u16(status) {
        *res.status_mut() = code;
    }
    res.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json; charset=utf-8"),
    );
    res
}

fn error_response(status: u16, code: &str, message: &str) -> Response {
    json_response(
        status,
        &json!({ "error": { "code": code, "message": message } }),
    )
}

fn not_found() -> Response {
    error_response(404, "not_found", "route not found")
}

async fn dispatch(State(state): State<Arc<AppState>>, req: Request) -> Response {
    let (parts, body) = req.into_parts();

    let peer_ip = parts
        .extensions
        .get::<ConnectInfo<SocketAddr>>()
        .map(|ci| ci.0.ip().to_string())
        .unwrap_or_else(|| "0.0.0.0".to_string());

    // POST + X-HTTP-Method-Override: PUT|DELETE|PATCH (shared-hosting compatibility).
    let mut method = parts.method.as_str().to_ascii_uppercase();
    if method == "POST" {
        if let Some(ov) = parts
            .headers
            .get("x-http-method-override")
            .and_then(|v| v.to_str().ok())
        {
            let ov = ov.trim().to_ascii_uppercase();
            if ov == "PUT" || ov == "DELETE" || ov == "PATCH" {
                method = ov;
            }
        }
    }

    let full_path = parts.uri.path().to_string();
    let raw_query = parts.uri.query().unwrap_or("").to_string();
    let signed_path = if raw_query.is_empty() {
        full_path.clone()
    } else {
        format!("{}?{}", full_path, util::canonical_query(&raw_query))
    };

    let body_bytes = match to_bytes(body, MAX_BODY).await {
        Ok(bytes) => bytes,
        Err(_) => return error_response(413, "payload_too_large", "request body too large"),
    };
    let parsed: Option<Value> = if body_bytes.is_empty() {
        None
    } else {
        serde_json::from_slice(&body_bytes).ok()
    };

    let route_path: String = if state.base_path.is_empty() {
        full_path.clone()
    } else if let Some(rest) = full_path.strip_prefix(state.base_path.as_str()) {
        rest.to_string()
    } else {
        return not_found();
    };

    let segs: Vec<&str> = route_path
        .trim_matches('/')
        .split('/')
        .filter(|s| !s.is_empty())
        .collect();

    let ctx = api::Ctx {
        state: state.as_ref(),
        method: &method,
        signed_path: &signed_path,
        body_raw: &body_bytes,
        json: parsed.as_ref(),
        query: &raw_query,
        headers: &parts.headers,
        peer_ip: &peer_ip,
    };

    let result = api::route(&ctx, &segs);

    // Opportunistic GC (~1% of requests), mirroring the PHP thread_gc hook.
    if rand::random::<u8>() % 100 == 0 {
        api::gc(&ctx);
    }

    match result {
        Ok((304, _)) => {
            let mut res = Response::new(axum::body::Body::empty());
            *res.status_mut() = StatusCode::NOT_MODIFIED;
            res
        }
        Ok((status, value)) => json_response(status, &value),
        Err(err) => json_response(err.status, &err.body()),
    }
}

struct Config {
    bind: String,
    db: String,
    base_path: String,
}

fn normalize_base_path(raw: &str) -> String {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        String::new()
    } else if trimmed.starts_with('/') {
        trimmed.to_string()
    } else {
        format!("/{trimmed}")
    }
}

fn parse_config() -> Config {
    let mut cfg = Config {
        bind: std::env::var("THREAD_SERVER_BIND").unwrap_or_else(|_| "127.0.0.1:8787".to_string()),
        db: std::env::var("THREAD_SERVER_DB").unwrap_or_else(|_| "thread.sqlite3".to_string()),
        base_path: normalize_base_path(
            &std::env::var("THREAD_SERVER_BASE_PATH").unwrap_or_default(),
        ),
    };
    let args: Vec<String> = std::env::args().skip(1).collect();
    let mut i = 0usize;
    while i < args.len() {
        match args[i].as_str() {
            "--bind" => {
                i += 1;
                if let Some(v) = args.get(i) {
                    cfg.bind = v.clone();
                }
            }
            "--db" => {
                i += 1;
                if let Some(v) = args.get(i) {
                    cfg.db = v.clone();
                }
            }
            "--base-path" => {
                i += 1;
                if let Some(v) = args.get(i) {
                    cfg.base_path = normalize_base_path(v);
                }
            }
            "--help" | "-h" => {
                println!("thread-server — Puppetry Thread Lite Relay (L1), Rust + SQLite\n");
                println!("Usage: thread-server [--bind 127.0.0.1:8787] [--db thread.sqlite3] [--base-path /thread]");
                println!("\nEnv: THREAD_SERVER_BIND, THREAD_SERVER_DB, THREAD_SERVER_BASE_PATH");
                std::process::exit(0);
            }
            "--version" | "-V" => {
                println!("thread-server {}", env!("CARGO_PKG_VERSION"));
                std::process::exit(0);
            }
            other => {
                eprintln!("unknown argument: {other} (use --help)");
                std::process::exit(2);
            }
        }
        i += 1;
    }
    cfg
}

#[tokio::main]
async fn main() {
    let cfg = parse_config();
    let conn = db::init(&cfg.db).unwrap_or_else(|e| {
        eprintln!("cannot open database {}: {e}", cfg.db);
        std::process::exit(1);
    });
    let state = Arc::new(AppState {
        db: Mutex::new(conn),
        base_path: cfg.base_path.clone(),
    });

    let app = Router::new().fallback(dispatch).with_state(state);

    let listener = match tokio::net::TcpListener::bind(&cfg.bind).await {
        Ok(l) => l,
        Err(e) => {
            eprintln!("cannot bind {}: {e}", cfg.bind);
            std::process::exit(1);
        }
    };

    let base = if cfg.base_path.is_empty() {
        String::new()
    } else {
        cfg.base_path.clone()
    };
    println!(
        "thread-server {} listening on http://{}{}",
        env!("CARGO_PKG_VERSION"),
        cfg.bind,
        base
    );
    println!("  db: {}", cfg.db);
    println!("  health: http://{}{}/v1/health", cfg.bind, base);

    let service = app.into_make_service_with_connect_info::<SocketAddr>();
    if let Err(e) = axum::serve(listener, service)
        .with_graceful_shutdown(async {
            let _ = tokio::signal::ctrl_c().await;
        })
        .await
    {
        eprintln!("server error: {e}");
        std::process::exit(1);
    }
}
