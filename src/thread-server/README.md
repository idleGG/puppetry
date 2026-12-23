# thread-server — Thread Lite Relay (L1) in Rust

Puppetry 的服务端参考实现之一：把 `src/un-halt.com/thread`（PHP/MySQL）中的
Thread Lite Relay 用 **Rust + 内嵌 SQLite** 重写，与受控端插件 `src/dsh-puppet/` 并列存放。
线协议不变，受控端插件（dsh-puppet ≥ 0.4）与 Web 控制端可以直接对接它。

- 能力等级：**L1**（心跳邮箱 + 摘要 + 配对 + 文件数据面）
- 无 WSS 隧道、无长轮询、无推送（与 PHP Lite 一致，`tunnel:false / long_poll:false`）
- 零知识：只存/转发不透明密文与元数据，代码中没有任何解密路径
- 存储：单文件 SQLite（`--db thread.sqlite3`，首次启动自动建表；无需外部数据库）
- 认证：Puppetry1-Sig（Ed25519 每请求签名）+ nonce 防重放 + IP/设备限速

## 运行

```bash
cd src/thread-server
cargo build --release

./target/release/thread-server --bind 127.0.0.1:8787 --db thread.sqlite3
# 可选：挂子路径（例如反代到 https://example.com/thread）
./target/release/thread-server --bind 127.0.0.1:8787 --db thread.sqlite3 --base-path /thread
```

参数也可用环境变量：`THREAD_SERVER_BIND`、`THREAD_SERVER_DB`、`THREAD_SERVER_BASE_PATH`。

> Windows 本机注意：默认 `x86_64-pc-windows-msvc` 工具链没有安装 MSVC 链接器时，
> 用已装的 GNU 工具链：`cargo +stable-x86_64-pc-windows-gnu build`（`cargo` 其余命令同理）。

验证服务起来了：

```bash
curl http://127.0.0.1:8787/v1/health
# {"ok":true,"deployment":"lite","version":"0.1.0","time":...,"db":"ok"}
curl http://127.0.0.1:8787/.well-known/puppetry
```

然后把受控端设置页的 Relay URL 指向 `http://127.0.0.1:8787`（本机 HTTP 需允许
`allowInsecureHttp`），即可配对 / 心跳 / 发指令。Web 控制端目前写死同源 `/thread` 前缀，
若要在本地浏览器直连，用 `--base-path /thread` 并放到同源反代之后。

## 端点（与 PHP 版一一对应）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/.well-known/puppetry` | 能力发现（deployment=lite, levels=L0/L1） |
| GET | `/v1/health` | 健康检查（查 DB） |
| POST | `/v1/devices/enroll` | 设备注册（body 公钥验签，幂等） |
| POST | `/v1/agent/hb` | 心跳：取命令/配对邀约/传输待办 + ack + 上报 caps/limits/models |
| POST / GET | `/v1/bindings` | 登记 / 列出绑定（仅本人绑定） |
| DELETE | `/v1/bindings/{id}` | 撤销绑定（递增 agent binding_epoch） |
| POST | `/v1/pairings` | 创建配对窗口（agent） |
| POST | `/v1/pairings/{id}/invitation` | 控制端提交 HPKE 邀约（psk_commit 鉴权） |
| GET | `/v1/pairings/{id}` | 查询配对状态（`X-Puppetry-Pairing-Commit`） |
| POST | `/v1/pairings/{id}/result` | agent 提交 bound / rejected |
| POST | `/v1/pairings/{id}/cancel` | 取消（psk_commit 或 agent 签名） |
| GET | `/v1/agents/{id}` | 查询 agent 在线状态（绑定控制端） |
| PUT / GET | `/v1/agents/{id}/digest` | 上传 / 拉取密封摘要（GET 支持 `if_none_match` → 304） |
| POST | `/v1/agents/{id}/commands` | 提交命令（HPKE 信封）→ 202 queued |
| GET | `/v1/commands/{id}` | 查询命令状态 / 结果 |
| POST | `/v1/commands/{id}/result` | agent 回传结果信封 |
| POST | `/v1/transfers` | 创建文件传输（upload 由控制端 / download 由 agent） |
| PUT（兼容 POST） | `/v1/transfers/{id}/chunks/{seq}` | 写密文块（幂等） |
| GET | `/v1/transfers/{id}/chunks?after_seq=&limit=` | 拉密文块 |
| POST | `/v1/transfers/{id}/result` | 提交最终状态 + 结果信封 |
| GET / DELETE | `/v1/transfers/{id}` | 查看 / 取消（回收块） |

路由与鉴权细节完全对齐 `docs/spec/`（`message-format.md`、`field-dictionary.md §8`）。

## 与 PHP/MySQL 版的差异

| 项 | PHP 版 | Rust 版 |
| --- | --- | --- |
| 存储 | MySQL（共享主机的 `thread_*` 表） | 单文件 SQLite（同样 `thread_*` 表名） |
| 时间字段 | `DATETIME` 文本（服务器本地时区） | `INTEGER` Unix 秒（无时区歧义） |
| 部署 | 虚拟主机 + `.htaccess` rewrite | 任意常驻进程 / 反向代理 / `--base-path` 子路径 |
| 冲突错误 | `conflict` 未映射 → HTTP 500 | HTTP 409 |
| 其余 | — | 响应 JSON 结构、状态码、签名原文与 PHP 版逐字段一致 |

`--base-path /thread` 时，`/thread/v1/...` 路由会去掉前缀匹配；**签名路径仍包含完整
`/thread/...`**（与 PHP 的 `REQUEST_URI` 语义一致），所以控制端 / agent 的签名不需要改。

## 验证

```bash
cd src/thread-server
cargo test                    # 单元测试：base32 设备 id、canonical query、b64url
cargo build                   # 产生 target/debug/thread-server(.exe)
node scripts/e2e.mjs          # 拉起真实进程 + 临时 SQLite，用 dsh-puppet 的密钥/签名代码跑完整 L1 流程
```

`scripts/e2e.mjs` 会：生成一对 controller/agent 的 Ed25519 身份 → enroll → 绑定 → 配对
（invited / bound / rejected / cancel）→ digest 上传/拉取/304 → 命令提交/心跳投递/ack/结果 →
文件数据面（download + upload 两条链路、after_seq 分页、权限拒绝）→ 鉴权负例（缺签名、
篡改签名、nonce 重放、错角色、未知路由）。它复用 `src/dsh-puppet` 的 `generateIdentity` /
`authHeader`，因此同时验证了签名原文格式与受控端一致。

## 目录

```
src/thread-server/
  Cargo.toml
  Cargo.lock
  src/main.rs    # CLI + axum 入口 + 方法覆盖 + 路由前缀 + 机会式 GC
  src/api.rs     # 全部端点的处理逻辑（对应 PHP Relay.php）
  src/auth.rs    # Puppetry1-Sig 验签 + nonce + 限速
  src/db.rs      # SQLite schema（对应 schema.sql）
  src/util.rs    # base64url / base32 / canonical query / 随机 id
  src/error.rs   # 错误码 → HTTP 状态映射
  scripts/e2e.mjs
```
