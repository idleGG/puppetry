//! Embedded SQLite storage for the Thread Lite Relay.
//!
//! Parity with the PHP/MySQL schema (`un-halt.com/thread/schema.sql`) but with
//! epoch-seconds INTEGER timestamps and SQLite dialect. All blobs stay opaque
//! strings — the server has no decryption code.

use rusqlite::Connection;

const SCHEMA: &str = r#"
PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 5000;
PRAGMA synchronous = NORMAL;

CREATE TABLE IF NOT EXISTS thread_meta (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS thread_devices (
  id TEXT PRIMARY KEY,
  role TEXT NOT NULL,
  ed_pub TEXT NOT NULL UNIQUE,
  x_pub TEXT,
  name TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  binding_epoch INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  last_seen INTEGER,
  models TEXT,
  caps TEXT,
  limits TEXT
);

CREATE TABLE IF NOT EXISTS thread_bindings (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  controller_id TEXT NOT NULL,
  scopes TEXT,
  agent_sig TEXT,
  controller_sig TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_bind_agent ON thread_bindings(agent_id, status);
CREATE INDEX IF NOT EXISTS idx_bind_ctrl ON thread_bindings(controller_id, status);

CREATE TABLE IF NOT EXISTS thread_mailbox (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  device_id TEXT NOT NULL,
  msg_id TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'cmd',
  payload TEXT NOT NULL,
  exp INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'queued',
  deliver_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  UNIQUE(device_id, msg_id)
);
CREATE INDEX IF NOT EXISTS idx_mail_pick ON thread_mailbox(device_id, state, seq);

CREATE TABLE IF NOT EXISTS thread_commands (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  controller_id TEXT NOT NULL,
  binding_id TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'queued',
  exp INTEGER NOT NULL,
  result_blob TEXT,
  result_state TEXT,
  updated_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_cmd_ctrl ON thread_commands(controller_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_cmd_agent ON thread_commands(agent_id, updated_at);

CREATE TABLE IF NOT EXISTS thread_digests (
  agent_id TEXT PRIMARY KEY,
  epoch INTEGER NOT NULL DEFAULT 0,
  rev INTEGER NOT NULL DEFAULT 0,
  payload TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS thread_nonces (
  device_id TEXT NOT NULL,
  nonce TEXT NOT NULL,
  ts INTEGER NOT NULL,
  PRIMARY KEY (device_id, nonce)
);
CREATE INDEX IF NOT EXISTS idx_nonce_ts ON thread_nonces(ts);

CREATE TABLE IF NOT EXISTS thread_rate (
  scope TEXT NOT NULL,
  minute INTEGER NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (scope, minute)
);

CREATE TABLE IF NOT EXISTS thread_pairings (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  agent_ed TEXT,
  agent_x TEXT,
  psk_commit TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'waiting',
  invitation_enc TEXT,
  invitation_ct TEXT,
  result_enc TEXT,
  result_ct TEXT,
  reason TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pair_agent ON thread_pairings(agent_id, state);

CREATE TABLE IF NOT EXISTS thread_transfers (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  controller_id TEXT NOT NULL,
  binding_id TEXT NOT NULL,
  direction TEXT NOT NULL,
  meta TEXT,
  total_chunks INTEGER NOT NULL,
  chunk_size INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'open',
  result_blob TEXT,
  exp INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_tr_agent ON thread_transfers(agent_id, state);
CREATE INDEX IF NOT EXISTS idx_tr_ctrl ON thread_transfers(controller_id, state);

CREATE TABLE IF NOT EXISTS thread_transfer_chunks (
  transfer_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  payload TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (transfer_id, seq)
);

INSERT OR IGNORE INTO thread_meta (k, v, updated_at)
  VALUES ('schema_version', '6', CAST(strftime('%s', 'now') AS INTEGER));
"#;

pub fn init(path: &str) -> rusqlite::Result<Connection> {
    let conn = Connection::open(path)?;
    conn.execute_batch(SCHEMA)?;
    Ok(conn)
}
