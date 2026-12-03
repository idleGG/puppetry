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
| `POST` | `/v1/transfers` | 绑定方 | 创建文件传输（元数据 + 不透明 meta） |
| `PUT` | `/v1/transfers/{id}/chunks/{seq}` | 发送方 | 写入第 seq 个密文块（幂等） |
| `GET` | `/v1/transfers/{id}/chunks?after_seq=` | 接收方 | 拉取未消费的密文块 |
| `POST` | `/v1/transfers/{id}/result` | 发送方 | 提交传输最终状态 |
| `GET` | `/v1/transfers/{id}` | 绑定方 | 查询传输状态 |
| `DELETE` | `/v1/transfers/{id}` | 绑定方 | 取消传输并回收块 |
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

-- 文件数据面（§8.2）：只存不透明密文块，30 分钟 TTL
CREATE TABLE transfers (
  id            VARCHAR(64) PRIMARY KEY,
  agent_id      VARCHAR(64) NOT NULL,
  controller_id VARCHAR(64) NOT NULL,
  binding_id    VARCHAR(64) NOT NULL,
  direction     ENUM('upload','download') NOT NULL,
  meta          MEDIUMTEXT,
  total_chunks  INT UNSIGNED NOT NULL,
  chunk_size    INT UNSIGNED NOT NULL,
  state         ENUM('open','done','error','cancelled') DEFAULT 'open',
  result_blob   MEDIUMTEXT,
  exp           DATETIME NOT NULL,
  created_at    DATETIME NOT NULL,
  updated_at    DATETIME,
  KEY idx_tr_agent (agent_id, state)
) ENGINE=InnoDB;

CREATE TABLE transfer_chunks (
  transfer_id VARCHAR(64) NOT NULL,
  seq         INT UNSIGNED NOT NULL,
  payload     MEDIUMTEXT NOT NULL,
  created_at  DATETIME NOT NULL,
  PRIMARY KEY (transfer_id, seq)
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

## 7. 任务生命周期 / 调度 / 触发 / 记忆（L1 降级实现）

> 本指令层已在 L1/Lite 参考实现（dsh-puppet 插件）中落地，但**效果按「降级」实现**：
> 任务只有粗粒度状态（无逐段进度与产物流水）、调度最小粒度 1 分钟且错过不补跑、
> 触发器支持手动与「任务完成」两类、记忆检索只在摘要窗口内做子串匹配。
> 全部复用 `session.prompt` 的 HPKE Auth 信封与 `ctr/exp/mid` 可靠性语义。

| `type` | 明文载荷 | 结果 | scope |
| --- | --- | --- | --- |
| `task.list` | `{status?, limit?}` | `{tasks[]}` | `task.read` |
| `task.get` | `{task_id}` | `{task}` | `task.read` |
| `task.cancel` | `{task_id}` | `{cancelled}` | `task.write` |
| `task.result` | `{task_id, since?}` | `{status, progress:null, products:[]}` | `task.read` |
| `schedule.list` | `{}` | `{schedules[]}` | `schedule.read` |
| `schedule.create` | `{cron, session_id, text, enabled?}` | `{schedule_id, ...}` | `schedule.write` |
| `schedule.update` | `{schedule_id, cron?, session_id?, text?, enabled?}` | `{}` | `schedule.write` |
| `schedule.delete` | `{schedule_id}` | `{removed}` | `schedule.write` |
| `trigger.create` | `{on, session_id, text, enabled?}` | `{trigger_id, ...}` | `trigger.write` |
| `trigger.delete` | `{trigger_id}` | `{removed}` | `trigger.write` |
| `trigger.fire` | `{trigger_id}` | `{fired, task_id?}` | `trigger.write` |
| `trigger.status` | `{trigger_id}` | `{enabled, last_run, next_run:null}` | `trigger.read` |
| `memory.search` | `{query, limit?}` | `{query, matches[]}` | `memory.read` |

- **任务生命周期**：`queued → running → done / error / cancelled`。状态来源：受控端对会话 `running` 标志的同步（`prompt` 提交即建任务，会话由运行变空闲即 `done`）。`task.result` 只返回粗粒度 `status`（降级：无进度百分比、无产物）。
- **调度器**：`cron` 为 5 段表达式（分 时 日 月 周），受控端本地时区；在心跳 tick 内检查（默认 30s，最多晚 30s 触发）；**错过不补跑**（PC 睡眠期间的调度直接跳过，仅记录 `last_run_minute`）。
- **触发器**：`on='manual'` 由 `trigger.fire` 手动触发；`on='task.done'` 在任务完成时链式执行（受控端防递归：触发器产生的任务不再触发 `task.done`）。
- **跨会话记忆**：`memory.search` 只在「最近一次会话摘要窗口」（n 个会话 × m 条消息，默认 10×20）内做大小写不敏感子串匹配，结果按会话更新时间排序、命中片段 ≤240 字符；更早历史不可见（降级）。
- **摘要携带**：任务/调度/触发器摘要随密封摘要（digest）一并下发（`tasks` / `schedules` / `triggers` 字段），控制端无需为「读」单独发指令；`caps` 含 `automation` 时控制端展示自动化页签。
- **降级「实时交互流/实时对话」**：Lite 无隧道，不提供逐 token 流式。提交是**一次性**的：控制端 `session.prompt`（或 `schedule.*` / `trigger.*` 自动投递）→ 受控端受理即回 `accepted`，任务进入 `queued`；随后控制端通过摘要轮询看到 `running → done` 的状态变化，界面在等待期间显示「排队中… → 运行中… → 已完成」。产物以整段消息在一次摘要更新中到达（非平滑），符合「无隧道」定位。

## 8. 项目文件（控制指令 + 文件数据面）

文件能力拆成两层，**硬性原则：文件字节不走邮箱信封**。

- **控制层（`file.*` 指令，走邮箱）**：只传路径、大小、摘要等元数据与小段预览文本；单条信封 ≤ 200 KB 的上限在此只用于元数据，不用于搬运文件。
- **数据层（`/v1/transfers`，独立于心跳/邮箱）**：文件字节以定长密文块（chunk）经专用端点搬运，服务端只做不透明块存储；上传/下载都不占用邮箱配额，也不与交互指令竞争「每轮 16 条」。

### 8.1 控制指令

| `type` | 明文载荷 | 结果 | scope |
| --- | --- | --- | --- |
| `file.list` | `{path, include_hidden?, limit?}` | `{path, entries[], truncated}` | `file.read` |
| `file.read` | `{path, offset?, max_bytes?}` | `{path, size, mtime, sha256, encoding, content, next_offset, truncated}` | `file.read` |
| `file.write` | `{path, data, encoding?, overwrite?}` | `{path, size, sha256}` | `file.write` |
| `file.mkdir` | `{path}` | `{path}` | `file.write` |
| `file.download` | `{path}` | `{transfer_id, size, sha256}` | `file.read` |
| `file.upload` | `{path, size, sha256, overwrite?}` | `{transfer_id, chunk_size}` | `file.write` |

- `file.list`：`path` 必须是**绝对路径**且落在 `allowedRoots` 内；返回一层目录项，目录在前按名排序，默认最多 200 项（`limit` 上限 500），超出 `truncated:true`；`include_hidden` 默认 false（跳过 `.` 开头与 `.git`/`.agents` 等控制目录）。
- `file.read`：**仅预览**。`max_bytes` 硬上限 `limits.file_preview_bytes`（默认 16 KiB），返回该窗口的 `utf-8` 文本或 `base64`，`next_offset` 表示还有内容；**需要完整文件时必须改用 `file.download`**，不允许用连续 `file.read` 搬一个大文件。
- `file.write`：单次原子写入，原始内容上限 `limits.file_write_bytes`（默认 16 KiB），适合写短文本/配置；大文件改用 `file.upload`。
- `file.download`：受控端在本地打开文件、创建 `direction=download` 的传输会话（见 8.2），把字节写入数据层；返回 `transfer_id` 供控制端在数据层取块。
- `file.upload`：受控端先建立上传会话（校验目标路径/大小/摘要/是否覆盖），返回 `transfer_id` 与 `chunk_size`；控制端再把字节写入数据层，最后提交。

> `file.upload` / `file.download` 只交换元数据；**任何一个块都不会出现在指令信封或心跳响应里**。

### 8.2 文件数据面（`/v1/transfers`）

服务端可见的只有：`direction`、`total_chunks`、生命周期与块序号；**路径、大小、sha256 全部在 `meta` 密文里**，块内容为 HPKE 密文。服务端零知识。

| 方法 | 路径 | 认证 | 用途 |
| --- | --- | --- | --- |
| `POST` | `/v1/transfers` | 绑定方 | 创建传输：`{agent_id, binding_id, direction, meta, total_chunks, chunk_size}`；`meta` 为发送方密封给接收方的信封 |
| `PUT` | `/v1/transfers/{id}/chunks/{seq}` | 发送方 | 写入第 `seq` 块（密文，≤ `limits.file_chunk_bytes` 明文对应的密文体积）；幂等覆盖 |
| `GET` | `/v1/transfers/{id}/chunks?after_seq=&limit=` | 接收方 | 拉取未消费的块（默认 8 块/次） |
| `POST` | `/v1/transfers/{id}/result` | 发送方 | 提交最终状态：`{state: 'done'|'error', meta?}`（`meta` 为密封结果） |
| `GET` | `/v1/transfers/{id}` | 绑定方 | 查询状态与结果 |
| `DELETE` | `/v1/transfers/{id}` | 绑定方 | 取消并回收块 |

规则：

1. **方向决定角色**：`direction='upload'` 由控制端创建与写块、受控端读块并落盘；`direction='download'` 由受控端创建与写块、控制端读块并保存。服务端按 direction 校验写/读角色，非本方向角色一律 `policy_denied`。
2. **块定长**：`chunk_size` 由创建方声明（默认 48 KiB，上限 128 KiB）；第 `seq` 块对应明文偏移 `seq * chunk_size`，末块可短。块在 `(transfer_id, seq)` 上幂等覆盖，允许重传。
3. **不占用邮箱**：受控端通过心跳响应里的 `transfers`（仅 id/方向/块数等元数据）得知有待办传输，随后在数据层以 1–2 秒间隔短轮询；心跳本身不含任何文件字节。
4. **生命周期**：传输 30 分钟有效；`done` 后块保留 10 分钟供接收方补齐，随后回收；任一方 `DELETE` 立即回收。机会式 GC 在每次传输端点访问时执行。
5. **完整性**：接收方按 `meta` 校验总字节数与 `sha256` 后才算完成；落盘仍走「临时文件 + 校验 + 原子替换」（同 8.3）。
6. **能力协商**：`caps` 含 `files` 且 `limits.file_plane=true` 时控制端才展示文件页签；受控端若只支持旧版 `file.upload.*` 指令族，视为不支持数据层。

### 8.3 安全边界（实现方必须满足）

1. **默认拒绝**：`allowedRoots` 为空时所有 `file.*` 与传输创建返回 `policy_denied`，不含任何隐式默认目录。
2. **真实路径校验**：解析（含符号链接）后的绝对路径必须位于某个白名单根的 realpath 之内，禁止 `..` 越界与链接逃逸。
3. **只读与写入分权**：`file.read`/`file.list`/`file.download` 与 `file.write`/`file.mkdir`/`file.upload` 在 scope 表中分列；**本 L1 参考实现的实际闸门是「已绑定 + `allowRemoteFiles` + `allowedRoots`」**，逐指令 scope 强制尚未实现（属 L2 加固项）——同一受控端的所有已绑定控制端共享同一套文件权限。
4. **大小上限**：预览 16 KiB、单次写入 16 KiB、单块 48 KiB、整文件 8 MiB，四层均由受控端本地强制；服务端只校验单块与元数据信封的体积。
5. 每次文件操作与传输完成写本地审计（路径、字节数、控制端 id），不记录内容。
6. 元数据（`meta`）里的路径不落服务端明文；服务端不得根据块大小推断文件类型以外的信息（可选填充到定长）。

> 为什么不在 Lite 里用邮箱传文件：邮箱单轮最多 16 条指令、每条指令都会在 `thread_mailbox` 落一行、并与交互指令 FIFO 竞争。把一个 8 MiB 文件切成 171 条指令会让交互延迟退化为分钟级；正确做法是把「控制」与「数据」分离——这也是 Full Relay 隧道（L2）在 Lite 上的最小替代。


## 8. 项目文件（控制指令 + 文件数据面）

文件能力拆成两层，**硬性原则：文件字节不走邮箱信封**。

- **控制层（`file.*` 指令，走邮箱）**：只传路径、大小、摘要等元数据与小段预览文本；单条信封 ≤ 200 KB 的上限在此只用于元数据，不用于搬运文件。
- **数据层（`/v1/transfers`，独立于心跳/邮箱）**：文件字节以定长密文块（chunk）经专用端点搬运，服务端只做不透明块存储；上传/下载都不占用邮箱配额，也不与交互指令竞争「每轮 16 条」。

### 8.1 控制指令

| `type` | 明文载荷 | 结果 | scope |
| --- | --- | --- | --- |
| `file.list` | `{path, include_hidden?, limit?}` | `{path, entries[], truncated}` | `file.read` |
| `file.read` | `{path, offset?, max_bytes?}` | `{path, size, mtime, sha256, encoding, content, next_offset, truncated}` | `file.read` |
| `file.write` | `{path, data, encoding?, overwrite?}` | `{path, size, sha256}` | `file.write` |
| `file.mkdir` | `{path}` | `{path}` | `file.write` |
| `file.download` | `{path}` | `{transfer_id, size, sha256}` | `file.read` |
| `file.upload` | `{path, size, sha256, overwrite?}` | `{transfer_id, chunk_size}` | `file.write` |

- `file.list`：`path` 必须是**绝对路径**且落在 `allowedRoots` 内；返回一层目录项，目录在前按名排序，默认最多 200 项（`limit` 上限 500），超出 `truncated:true`；`include_hidden` 默认 false（跳过 `.` 开头与 `.git`/`.agents` 等控制目录）。
- `file.read`：**仅预览**。`max_bytes` 硬上限 `limits.file_preview_bytes`（默认 16 KiB），返回该窗口的 `utf-8` 文本或 `base64`，`next_offset` 表示还有内容；**需要完整文件时必须改用 `file.download`**，不允许用连续 `file.read` 搬一个大文件。
- `file.write`：单次原子写入，原始内容上限 `limits.file_write_bytes`（默认 16 KiB），适合写短文本/配置；大文件改用 `file.upload`。
- `file.download`：受控端在本地打开文件、创建 `direction=download` 的传输会话（见 8.2），把字节写入数据层；返回 `transfer_id` 供控制端在数据层取块。
- `file.upload`：受控端先建立上传会话（校验目标路径/大小/摘要/是否覆盖），返回 `transfer_id` 与 `chunk_size`；控制端再把字节写入数据层，最后提交。

> `file.upload` / `file.download` 只交换元数据；**任何一个块都不会出现在指令信封或心跳响应里**。

### 8.2 文件数据面（`/v1/transfers`）

服务端可见的只有：`direction`、`total_chunks`、生命周期与块序号；**路径、大小、sha256 全部在 `meta` 密文里**，块内容为 HPKE 密文。服务端零知识。

| 方法 | 路径 | 认证 | 用途 |
| --- | --- | --- | --- |
| `POST` | `/v1/transfers` | 绑定方 | 创建传输：`{agent_id, binding_id, direction, meta, total_chunks, chunk_size}`；`meta` 为发送方密封给接收方的信封 |
| `PUT` | `/v1/transfers/{id}/chunks/{seq}` | 发送方 | 写入第 `seq` 块（密文，≤ `limits.file_chunk_bytes` 明文对应的密文体积）；幂等覆盖 |
| `GET` | `/v1/transfers/{id}/chunks?after_seq=&limit=` | 接收方 | 拉取未消费的块（默认 8 块/次） |
| `POST` | `/v1/transfers/{id}/result` | 发送方 | 提交最终状态：`{state: 'done'|'error', meta?}`（`meta` 为密封结果） |
| `GET` | `/v1/transfers/{id}` | 绑定方 | 查询状态与结果 |
| `DELETE` | `/v1/transfers/{id}` | 绑定方 | 取消并回收块 |

规则：

1. **方向决定角色**：`direction='upload'` 由控制端创建与写块、受控端读块并落盘；`direction='download'` 由受控端创建与写块、控制端读块并保存。服务端按 direction 校验写/读角色，非本方向角色一律 `policy_denied`。
2. **块定长**：`chunk_size` 由创建方声明（默认 48 KiB，上限 128 KiB）；第 `seq` 块对应明文偏移 `seq * chunk_size`，末块可短。块在 `(transfer_id, seq)` 上幂等覆盖，允许重传。
3. **不占用邮箱**：受控端通过心跳响应里的 `transfers`（仅 id/方向/块数等元数据）得知有待办传输，随后在数据层以 1–2 秒间隔短轮询；心跳本身不含任何文件字节。
4. **生命周期**：传输 30 分钟有效；`done` 后块保留 10 分钟供接收方补齐，随后回收；任一方 `DELETE` 立即回收。机会式 GC 在每次传输端点访问时执行。
5. **完整性**：接收方按 `meta` 校验总字节数与 `sha256` 后才算完成；落盘仍走「临时文件 + 校验 + 原子替换」（同 8.3）。
6. **能力协商**：`caps` 含 `files` 且 `limits.file_plane=true` 时控制端才展示文件页签；受控端若只支持旧版 `file.upload.*` 指令族，视为不支持数据层。

### 8.3 安全边界（实现方必须满足）

1. **默认拒绝**：`allowedRoots` 为空时所有 `file.*` 与传输创建返回 `policy_denied`，不含任何隐式默认目录。
2. **真实路径校验**：解析（含符号链接）后的绝对路径必须位于某个白名单根的 realpath 之内，禁止 `..` 越界与链接逃逸。
3. **只读与写入分权**：`file.read`/`file.list`/`file.download` 与 `file.write`/`file.mkdir`/`file.upload` 在 scope 表中分列；**本 L1 参考实现的实际闸门是「已绑定 + `allowRemoteFiles` + `allowedRoots`」**，逐指令 scope 强制尚未实现（属 L2 加固项）——同一受控端的所有已绑定控制端共享同一套文件权限。
4. **大小上限**：预览 16 KiB、单次写入 16 KiB、单块 48 KiB、整文件 8 MiB，四层均由受控端本地强制；服务端只校验单块与元数据信封的体积。
5. 每次文件操作与传输完成写本地审计（路径、字节数、控制端 id），不记录内容。
6. 元数据（`meta`）里的路径不落服务端明文；服务端不得根据块大小推断文件类型以外的信息（可选填充到定长）。

> 为什么不在 Lite 里用邮箱传文件：邮箱单轮最多 16 条指令、每条指令都会在 `thread_mailbox` 落一行、并与交互指令 FIFO 竞争。把一个 8 MiB 文件切成 171 条指令会让交互延迟退化为分钟级；正确做法是把「控制」与「数据」分离——这也是 Full Relay 隧道（L2）在 Lite 上的最小替代。


