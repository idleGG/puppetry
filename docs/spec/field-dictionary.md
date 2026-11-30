# 字段字典：端点、方法、事件、数据模型与指令

> 速查文档，可按需查阅；完整顺序见 [README.md](./README.md)。

## 1. 端点总览

| 方法 | 路径 | 认证 | 用途 |
| --- | --- | --- | --- |
| `POST` | `/v1/devices/enroll` | 设备自签 | 注册，换取令牌 |
| `POST` | `/v1/devices/token` | refresh + DPoP | 轮换 access token |
| `POST` | `/v1/pairings` | Agent | 创建配对窗口 |
| `POST` | `/v1/pairings/{id}/join` | Controller | 加入配对 |
| `POST` | `/v1/pairings/{id}/invitation` | Controller | 提交加密绑定邀约（扫码，[identity-pairing.md](./identity-pairing.md)） |
| `GET` | `/v1/pairings/{id}` | Controller | 查询配对状态/结果（`X-Puppetry-Pairing-Commit`） |
| `POST` | `/v1/pairings/{id}/result` | Agent | 提交绑定结果/拒绝（密文） |
| `POST` | `/v1/pairings/{id}/cancel` | 任一方 | 取消配对窗口 |
| `POST` | `/v1/pairings/{id}/messages` | 双方 | 配对邮箱：投递握手/绑定消息（Lite） |
| `GET` | `/v1/pairings/{id}/messages?after_seq=` | 双方 | 拉取配对消息（Lite） |
| `GET` | `/v1/pairings/{id}/ws` | 一次性 ticket | 配对隧道（WSS，Full 可选） |
| `POST` | `/v1/bindings` | Agent | 登记绑定（公开字段 + 双签） |
| `DELETE` | `/v1/bindings/{id}` | 任一方 | 撤销 |
| `POST` | `/v1/agent/hb` | Agent DPoP / Puppetry1-Sig | 心跳（可 `?wait=25` 长轮询；Lite 不支持 wait） |
| `GET` | `/v1/agents/{id}` | Controller | 在线状态、最后活跃、能力 |
| `GET` | `/v1/agents/{id}/digest` | Controller | 取密封会话摘要 |
| `POST` | `/v1/agents/{id}/commands` | Controller | 提交指令（密文） |
| `GET` | `/v1/commands/{id}` | 提交者 | 取指令状态/结果 |
| `POST` | `/v1/commands/{id}/result` | Agent | 回传结果（密文） |
| `POST` | `/v1/agents/{id}/events` | Agent | 主动事件（审批请求、turn end） |
| `PUT` | `/v1/agents/{id}/sessions/{sid}/snapshots` | Agent | 上传加密增量快照（Lite） |
| `GET` | `/v1/agents/{id}/sessions/{sid}/snapshots?after_seq=` | Controller | 拉取增量快照（Lite） |
| `GET` | `/v1/controller/inbox` | Controller | 拉取结果/事件（可长轮询） |
| `POST` | `/v1/controller/inbox/ack` | Controller | 确认消费 |
| `POST` | `/v1/tunnels` | Controller | 申请隧道 |
| `GET` | `/v1/tunnels/{id}/ws` | 双方 ticket | 隧道（WSS，二进制） |
| `POST` | `/v1/push/register` | Controller | 注册推送 token |
| `GET` | `/.well-known/puppetry` | 无 | 服务端能力发现 |

> `/v1/tunnels/*` 只有 Full Relay 提供。Lite 对隧道申请返回 `501 tunnel_unavailable`，可在错误体里带 `alternate_relay`（外部数据面地址），控制端据此走 [server-design.md](./server-design.md) 的降级路径或切换外部 relay。

## 2. RPC 方法（Controller → Agent）

| 方法 | 参数 | 返回 | scope |
| --- | --- | --- | --- |
| `rpc.discover` | `{}` | `{methods, caps, limits}` | `session.list` |
| `session.list` | `{include_archived?}` | `{sessions[]}` | `session.list` |
| `session.get` | `{session_id}` | `{session}` | `session.read` |
| `session.history` | `{session_id, before_seq?, limit?}` | `{messages[], steps[], has_more}` | `session.read` |
| `session.create` | `{cwd?, title?, preset?, permission?, model?}` | `{session}` | `session.create` |
| `session.prompt` | `{session_id, text, delivery?}` | `{turn_id, accepted}` | `session.prompt` |
| `session.cancel` | `{session_id}` | `{cancelled}` | `session.cancel` |
| `session.rename` | `{session_id, title}` | `{}` | `session.organize` |
| `session.archive` | `{session_id, stop?}` | `{}` | `session.organize` |
| `session.attach` | `{session_id, after_seq?}` | **流**：事件 | `session.read` |
| `session.detach` | `{stream_id}` | `{}` | `session.read` |
| `project.create` | `{path, git?, template?}` | `{project, session?}` | `project.create` |
| `env.info` | `{}` | `{os, cpu, mem, disk, dsh, tools[]}` | `env.read` |
| `env.watch` | `{interval_ms}` | **流**：采样 | `env.read` |
| `approval.respond` | `{ask_id, decision, note?}` | `{applied}` | `approval.respond` |
| `question.respond` | `{ask_id, answers, free_text?}` | `{applied}` | `approval.respond` |

错误沿用 JSON-RPC 2.0 错误对象，`data.code` 使用[error-code.md](./error-code.md)同一套错误码。

## 3. 事件（Agent → Controller，流内）

| 事件 | 载荷 | 说明 |
| --- | --- | --- |
| `turn.start` | `{session_id, turn_id}` | 一轮开始 |
| `assistant.delta` | `{session_id, turn_id, text}` | 正文增量（可节流合并） |
| `assistant.reasoning` | `{session_id, turn_id, text}` | 思考增量，与正文分流 |
| `tool.call` | `{session_id, turn_id, call_id, name, args_preview}` | 工具调用开始（参数截断） |
| `tool.result` | `{session_id, turn_id, call_id, status, output_preview}` | 工具结束（输出截断） |
| `approval.request` | `{ask_id, session_id, tool, reason, expires_at}` | 需要用户决定 |
| `question.request` | `{ask_id, session_id, questions[]}` | agent 提问 |
| `turn.end` | `{session_id, turn_id, status, error?}` | 一轮结束 |
| `session.updated` | `{session_id, rev}` | 摘要变化提示 |

约束：单条事件 ≤ 64 KiB；预览字段截断到 2 KiB 并标注 `truncated:true`；高频增量按 100ms 合并；`turn.end` 必须在所有增量之后发出（保序）。

## 4. 数据模型（只存元数据/密文）

| 表 | 关键列 | 说明 |
| --- | --- | --- |
| `accounts` | `id, plan, created_at` | 可选；公开模式可为空 |
| `devices` | `id, role, ed_pub, x_pub, kid, name, account_id, status, last_seen` | 公钥可公开 |
| `bindings` | `id, agent_id, controller_id, scopes, agent_sig, controller_sig, status, created_at` | 双签；服务端只做粗 ACL |
| `pairings` | `id, agent_id, psk_commit, expires_at, state` | 5 分钟 TTL |
| `mailbox` | `device_id, seq, msg_id, kind, blob, exp, attempts, state` | blob 为密文；FIFO |
| `commands` | `id, agent_id, controller_id, binding_id, state, exp, result_blob` | 结果 TTL 24h |
| `digests` | `agent_id, epoch, rev, blob, updated_at` | blob 为密封摘要 |
| `tunnels` | `id, agent_id, controller_id, exp, state, bytes_in/out` | 仅活跃期 |
| `push_tokens` | `device_id, provider, token, exp` | 不含内容 |
| `audit` | `ts, actor, action, target, meta_json` | 只记录元数据 |

## 5. Lite 的最小数据模型与队列算法

关系型数据库示例（以 MySQL 为例；SQLite 把 `AUTO_INCREMENT` 改成 `INTEGER PRIMARY KEY AUTOINCREMENT`，`ENGINE` 去掉）：

```sql
CREATE TABLE devices (
  id            VARCHAR(64) PRIMARY KEY,
  role          ENUM('agent','controller') NOT NULL,
  ed_pub        VARBINARY(32) NOT NULL,
  x_pub         VARBINARY(32) NOT NULL,
  name          VARCHAR(128),
  status        ENUM('active','revoked') DEFAULT 'active',
  created_at    DATETIME NOT NULL,
  last_seen     DATETIME,
  KEY idx_last_seen (last_seen)
) ENGINE=InnoDB;

CREATE TABLE bindings (
  id            VARCHAR(64) PRIMARY KEY,
  agent_id      VARCHAR(64) NOT NULL,
  controller_id VARCHAR(64) NOT NULL,
  scopes        TEXT,
  agent_sig     VARBINARY(64) NOT NULL,
  controller_sig VARBINARY(64) NOT NULL,
  status        ENUM('active','revoked') DEFAULT 'active',
  created_at    DATETIME NOT NULL,
  KEY idx_agent (agent_id, status)
) ENGINE=InnoDB;

CREATE TABLE mailbox (
  seq        BIGINT AUTO_INCREMENT PRIMARY KEY,
  device_id  VARCHAR(64) NOT NULL,
  msg_id     VARCHAR(64) NOT NULL,
  kind       VARCHAR(16) NOT NULL,
  blob       MEDIUMBLOB NOT NULL,
  exp        DATETIME NOT NULL,
  state      ENUM('queued','done','expired') DEFAULT 'queued',
  deliver_count INT NOT NULL DEFAULT 0,
  created_at DATETIME NOT NULL,
  UNIQUE KEY uniq_msg (device_id, msg_id),
  KEY idx_pick (device_id, state, seq)
) ENGINE=InnoDB;

CREATE TABLE commands (
  id            VARCHAR(64) PRIMARY KEY,
  agent_id      VARCHAR(64) NOT NULL,
  controller_id VARCHAR(64) NOT NULL,
  binding_id    VARCHAR(64) NOT NULL,
  state         ENUM('queued','done','error','expired') DEFAULT 'queued',
  exp           DATETIME NOT NULL,
  result_blob   MEDIUMBLOB,
  updated_at    DATETIME,
  KEY idx_ctrl (controller_id, updated_at)
) ENGINE=InnoDB;

CREATE TABLE digests (
  agent_id   VARCHAR(64) PRIMARY KEY,
  epoch      INT NOT NULL,
  rev        BIGINT NOT NULL,
  blob       MEDIUMBLOB NOT NULL,
  updated_at DATETIME NOT NULL
) ENGINE=InnoDB;

CREATE TABLE snapshots (
  agent_id   VARCHAR(64) NOT NULL,
  session_id VARCHAR(64) NOT NULL,
  seq        BIGINT NOT NULL,
  blob       MEDIUMBLOB NOT NULL,
  created_at DATETIME NOT NULL,
  PRIMARY KEY (agent_id, session_id, seq),
  KEY idx_created (created_at)
) ENGINE=InnoDB;

CREATE TABLE nonces (
  device_id VARCHAR(64) NOT NULL,
  nonce     VARCHAR(64) NOT NULL,
  ts        BIGINT NOT NULL,
  PRIMARY KEY (device_id, nonce),
  KEY idx_ts (ts)
) ENGINE=InnoDB;
```

**投递算法（ack 驱动，至少一次）**：

> 所有 Controller 端点先查 `bindings(agent_id, controller_id, status='active')`；服务端只做粗粒度 ACL（是否绑定、是否撤销），细粒度 scope 仍由 Agent 在解密后校验。`PUT snapshots` 只允许 `device_id == agent_id` 的 Agent 调用。

1. 控制端提交：`INSERT INTO mailbox (...) VALUES (...)`；`UNIQUE(device_id,msg_id)` 保证幂等；同一事务里 `INSERT INTO commands` 建状态行。
2. Agent 心跳：一个短事务内
   - `UPDATE devices SET last_seen=NOW() WHERE id=?`；
   - 处理请求体里的 `acks`：`UPDATE mailbox SET state='done' WHERE device_id=? AND msg_id IN (...)`；同时更新 `commands.state`；
   - `SELECT seq,msg_id,blob,exp FROM mailbox WHERE device_id=? AND state='queued' AND exp>NOW() ORDER BY seq LIMIT 16`；
   - `UPDATE mailbox SET deliver_count=deliver_count+1 WHERE seq IN (...)`；
   - `COMMIT`；返回命令。
3. **不标记 delivered**：响应丢失时下一轮还会返回同一条，Agent 用 `msg_id` 去重并返回缓存结果。这是共享主机上最稳的「至少一次」实现，不需要重投定时器。
4. 结果回传：Agent `POST /v1/commands/{id}/result` → `UPDATE commands SET state=?, result_blob=?, updated_at=NOW()`；控制端按 `GET /v1/commands/{id}` 读取。
5. 过期：机会式 GC 把 `exp<NOW()` 的行置 `expired`；`commands` 同步过期；`snapshots` 删除 2 分钟前的行，并保证每会话最多 64 条。
6. 毒消息：`deliver_count > 10` 且仍未 ack，置 `expired` 并记审计（防止 Agent 永久卡住）。

SQLite 注意：开启 WAL、`busy_timeout=5000`，写事务用 `BEGIN IMMEDIATE`；单机低并发足够。

## 6. 指令目录（v1）

| `type` | 明文载荷 | 结果 | scope |
| --- | --- | --- | --- |
| `agent.ping` | `{nonce}` | `{pong, agent_time}` | `presence` |
| `session.prompt` | `{session_id, text, model?, delivery?}` | `{accepted, turn_id}` | `session.prompt` |
| `session.cancel` | `{session_id}` | `{cancelled}` | `session.cancel` |
| `session.rename` | `{session_id, title}` | `{}` | `session.organize` |
| `session.archive` | `{session_id, stop?}` | `{}` | `session.organize` |
| `session.create` | `{cwd?, title?, preset?, permission?, model?}` | `{session_id}` | `session.create` |
| `session.snapshot` | `{session_id, after_seq?}` | `{turn_id, status, events[], next_seq, truncated}` | `session.read` |
| `env.info` | `{}` | `{os, cpu, mem, disk, dsh, tools[]}` | `env.read` |
| `project.create` | `{path, git?, template?}` | `{project, session?}` | `project.create`（需本地确认） |
| `approval.respond` | `{ask_id, decision, note?}` | `{applied}` | `approval.respond` |
| `question.respond` | `{ask_id, answers, free_text?}` | `{applied}` | `approval.respond` |
| `binding.revoke` | `{binding_id}` | `{}` | `admin`（仅 Agent UI 或 admin 控制端） |
| `key.rotate` | `{epoch, wrapped_keys[]}` | `{}` | 内部 |

- `session.prompt` 的 `model` 为可选对象 `{provider, model}`：控制端从心跳上报的模型列表（按 provider 分组）中选择；缺省时受控端沿用该会话当前模型。受控端执行前先 `selectModel`（等价 DSH 会话级选模型），不可用则返回 `session/model-unavailable`。
- `session.create` 的 `model` 同理，用于新建会话时指定初始模型。

> **Lite 允许的指令子集**：`agent.ping`、`session.prompt`、`session.cancel`、`session.rename`、`session.archive`、`approval.respond`、`question.respond`、`session.create`、`session.snapshot`、`env.info`、`file.list`、`file.read`、`file.write`、`file.mkdir`、`file.upload.*`；`project.create` 需 PC 本地确认且默认关闭。`session.snapshot` 用于 gap 恢复/全量补偿；Lite 的流式主路径是**快照上传 + 增量拉取**（[server-design.md](./server-design.md)），不是指令轮询。

## 7. 任务生命周期 / 调度 / 触发（潜在功能设计）

> 以下为**规划中的指令层**（v2），当前 L1/Lite 参考实现未包含；先冻结线协议语义，供后续实现。任务（task）承载一次可观察进度/产物的长时间执行；调度（schedule）在受控端本地按 cron 规则触发；触发器（trigger）由事件或手动触发一次执行。

| `type` | 明文载荷 | 结果 | scope |
| --- | --- | --- | --- |
| `task.list` | `{status?, limit?}` | `{tasks[]}` | `task.read` |
| `task.get` | `{task_id}` | `{task}` | `task.read` |
| `task.cancel` | `{task_id}` | `{cancelled}` | `task.write` |
| `task.result` | `{task_id, since?}` | `{status, progress, products[]}` | `task.read` |
| `schedule.list` | `{}` | `{schedules[]}` | `schedule.read` |
| `schedule.create` | `{cron, task, enabled?}` | `{schedule_id}` | `schedule.write` |
| `schedule.update` | `{schedule_id, cron?, task?, enabled?}` | `{}` | `schedule.write` |
| `schedule.delete` | `{schedule_id}` | `{}` | `schedule.write` |
| `trigger.fire` | `{trigger_id, params?}` | `{run_id}` | `trigger.write` |
| `trigger.status` | `{trigger_id}` | `{enabled, last_run, next_run}` | `trigger.read` |

- **任务生命周期**：`created → queued → running → done / error / cancelled`；`task.result` 轮询进度与产物（产物引用 `product_ref`，大产物走附件分块）。
- **调度器**：`schedule.*` 的 `cron` 为 5 段 cron 表达式（受控端本地时区）；调度执行结果以任务形式体现（`schedule.create` 的 `task` 即任务定义模板）。
- **触发器**：`trigger.fire` 手动触发一次；事件触发（如「任务完成」「收到指令」）作为后续扩展，事件类型在 `capabilities` 中协商。
- 全部复用 `session.prompt` 的 HPKE Auth 信封与 `ctr/exp/mid` 可靠性语义；scope 需在配对时显式授予（默认不含 `task.*` / `schedule.*` / `trigger.*`）。

## 8. 文件读取与上传（L1 已实现）

受控端在**白名单根目录**内提供只读文件浏览/阅读与写入/上传能力。所有路径与内容都在 HPKE 信封内，服务端只搬运密文；`file.*` 默认**不授予 scope**，且 `allowedRoots` 为空时一律拒绝（默认拒绝）。

| `type` | 明文载荷 | 结果 | scope |
| --- | --- | --- | --- |
| `file.list` | `{path, include_hidden?, limit?}` | `{path, entries[], truncated}` | `file.read` |
| `file.read` | `{path, offset?, max_bytes?}` | `{path, size, mtime, sha256, encoding, content, next_offset, truncated}` | `file.read` |
| `file.write` | `{path, data, encoding?, overwrite?}` | `{path, size, sha256}` | `file.write` |
| `file.mkdir` | `{path}` | `{path}` | `file.write` |
| `file.upload.begin` | `{path, size, sha256, overwrite?}` | `{upload_id, chunk_size, expires_at}` | `file.write` |
| `file.upload.chunk` | `{upload_id, seq, data}` | `{received, next_seq}` | `file.write` |
| `file.upload.commit` | `{upload_id}` | `{path, size, sha256}` | `file.write` |
| `file.upload.abort` | `{upload_id}` | `{aborted}` | `file.write` |

字段语义：

- `file.list`：`path` 必须是**绝对路径**且落在 `allowedRoots` 内；返回一层目录项 `entries[] = {name, path, type: 'file'|'dir', size, mtime}`，目录在前按名排序，默认最多 200 项（`limit` 可调，上限 500），超出置 `truncated:true`。`include_hidden` 默认 false（跳过 `.` 开头与 `.git`/`.agents` 等控制目录）。
- `file.read`：按字节窗口读取，`max_bytes` 上限为 `limits.file_read_bytes`（默认 64 KiB），`offset` 从 0 开始；返回 `next_offset`（为空表示读完）、`truncated`。`encoding` 为 `utf-8`（可打印文本且无 NUL）或 `base64`（二进制/超长单行），控制端据此渲染或下载。`sha256` 为**整文件**摘要，用于控制端校验与缓存。
- `file.write`：单次原子写入，原始内容上限 `limits.file_write_bytes`（默认 64 KiB）；`overwrite` 默认 false，目标已存在则返回 `file_exists`。写入走「临时文件 + rename」，失败不破坏原文件，成功后校验 `sha256`。
- `file.upload.*`：分块上传，`begin` 声明目标路径、总大小与整文件 `sha256`（`size` 上限 `limits.file_max_bytes`，默认 8 MiB）；`chunk` 按 `seq` 从 0 递增、单块原始字节 ≤ `limits.file_chunk_bytes`（默认 48 KiB），重复 `seq` 幂等覆盖；`commit` 校验总字节数与 `sha256` 一致后原子落盘（临时目录 → 目标）。上传会话 10 分钟无进展自动失效。
- 错误码：`policy_denied`（不在白名单/默认拒绝）、`not_found`、`is_a_directory`、`file_exists`、`payload_too_large`、`integrity_mismatch`、`upload_not_found`、`bad_request`。

安全边界（实现方必须满足）：

1. **默认拒绝**：`allowedRoots` 为空时所有 `file.*` 返回 `policy_denied`，不含任何隐式默认目录。
2. **真实路径校验**：解析（含符号链接）后的绝对路径必须位于某个白名单根的 realpath 之内，禁止 `..` 越界与链接逃逸。
3. **只读与写入分权**：`file.read`/`file.list` 与 `file.write` 在 scope 表中分列，便于控制端按需申请、受控端按需授予；**本 L1 参考实现的实际闸门是「已绑定 + `allowRemoteFiles` + `allowedRoots`」**，逐指令 scope 强制尚未实现（属 L2 加固项）。这意味着同一受控端的所有已绑定控制端共享同一套文件权限；若需按控制端区分只读/可写，当前只能撤销绑定或关闭文件能力。
4. **大小上限**：单次读取/写入/单块/整文件四层上限均由受控端本地强制，服务端只做信封大小校验（200 KB）。
5. 每次文件操作写本地审计（路径、字节数、控制端 id），不记录内容。

> Lite 传输约束：邮箱单轮最多下发 16 条指令、单条信封 ≤ 200 KB，因此控制端按「begin → chunk×N → commit」批量入队，受控端在一次或多次心跳内按 FIFO 顺序执行；8 MiB 文件 ≈ 171 个块 ≈ 11 轮心跳（30s 间隔下最坏约 5 分钟），这与 Lite 的「无隧道」定位一致。文件名/内容不外泄：服务端只见密文与固定大小的信封。

