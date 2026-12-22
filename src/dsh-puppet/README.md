# Puppet — Agent (受控端插件)

DeepSeek Harness 的受控端插件：把本机 DSH 的在线状态、会话摘要和任务指令，通过一个零知识的公网中继/轻量 Web 站点与手机或网页控制端连接起来。服务端只转发密文，不持有内容密钥。

这是 [Puppetry 协议规范](../../docs/spec/README.md) 的受控端参考实现（v0.4），目标是 **L1（心跳 + 指令邮箱）**：

- 扫码 / 拷贝 token 绑定：设置页展示二维码或 token，控制端取得受控端信息后把身份以 HPKE 加密经心跳回传，Agent 自动建绑定。
- 周期心跳：在线状态、会话摘要（配对后为密封模式，含标题/路径/最近消息；未配对只上报 id/状态/时间）、**可用模型列表（按 provider 分组）**、指令结果。
- 指令邮箱：控制端把 HPKE 加密的指令提交到服务端，Agent 在心跳响应里取回、执行、回传加密结果。
- **模型选择**：心跳上报 `models.groups`；控制端发 `session.prompt` 时可携带 `model: {provider, model}`，Agent 先做会话级 `selectModel` 再发指令。
- 本地设置页：首次运行自动打开，之后随时用 `/puppet-settings` 打开；支持 **中文 / English** 切换，默认跟随浏览器语言并记住选择。
- 保持唤醒：Windows `SetThreadExecutionState`、macOS `caffeinate`、Linux `systemd-inhibit`，支持 `off / task / always` 三档。
- 无隧道：`session.snapshot` 提供有界的批量事件快照（受心跳间隔限制）；完整流式/`env.watch` 仍需 L2 Full Relay。

## 安装

```bash
# link 到本地源码（推荐开发用；路径按实际仓库位置）
dsh plugin --profile desktop add link:D:\Users\lfgsu\Documents\Projects\Puppetry\src\dsh-puppet
```

或发布到 npm 后：

```bash
dsh plugin --profile desktop add dsh-puppet
```

> DSH `0.2.1-rc.x` 起 `--profile <名称>` 为必填，且要放在 `plugin` 与子命令之间；本机桌面端的 profile 名通常是 `desktop`（见 `~/.dsh/profiles/`）。
>
> 兼容性：`engines.dsh` 为 `>=0.2.1-rc.3 <0.4.0`（含 0.3.0-rc.x 预发布）。DSH 不满足该范围时会在启动时**拒绝加载但保留安装**，报 `Plugin dsh-puppet@0.4.1 is incompatible with dsh <版本>`；可升级插件，或用 `dsh plugin --profile desktop allow-version dsh-puppet@0.4.1 --dsh-version <dsh版本> --accept-risk` 做精确版本豁免（有风险）。

安装后**完全退出并重开 DSH**（HMR 只热更配置，不会重新 import 插件）。

更新插件、发布 npm 包、把服务端部署到公网的完整步骤见 [docs/UPDATE-AND-PUBLISH.md](docs/UPDATE-AND-PUBLISH.md)。

如果 CLI 没有自动把包加入 profile 的 bundle 栈，手工补两处：

`~/.dsh/profiles/<profile>/package.json`：

```json
{
  "dsh": {
    "profile": {
      "bundles": ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "dsh-puppet"]
    }
  }
}
```

`~/.dsh/profiles/<profile>/cordis.patch.yml`：

```yaml
- insert:
    - id: dsh-puppet
      name: 'dsh-puppet'
```

## 首次运行

1. DSH 启动后，插件在 `~/.dsh/puppet/` 生成 `identity.json`（Ed25519 + X25519 私钥，0600）、`config.json`、`bindings.json`、`state.json`。
2. 如果没有配置中继地址，约 1.8 秒后自动打开本机设置页：

   ```
   http://127.0.0.1:<dsh-web-port>/puppet/setup
   ```

   同时在 DSH 日志里打印同一个地址。
3. 在设置页填入中继/站点地址，例如：

   - Lite（PHP/MySQL 站点）：`https://example.com/thread`
   - 本机 mock：`http://127.0.0.1:8787`
   - Full Relay：`https://relay.example.com`

   保存后 Agent 会注册设备并开始心跳。

## 随时打开设置

在任意会话里输入：

```
/puppet-settings
```

会打开同一个设置页；`/puppet-settings status` 只返回文本状态。

```
/puppet-wake on       # 始终阻止睡眠
/puppet-wake off      # 释放
/puppet-wake task     # 只在有任务运行时持有（默认）
```

设置页也可以直接收藏；如果 DSH Web 绑定在局域网地址，URL 会带一次性 `token` 查询参数。语言默认跟随浏览器（`zh*` → 中文，其余英文），右上角可切换并记住；也可用 `?lang=zh` / `?lang=en` 强制。

## 配置项（`~/.dsh/puppet/config.json`）

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `relayUrl` | `""` | 中继/站点基地址，不含 `/v1` |
| `agentName` | 主机名 | 控制端显示名 |
| `enabled` | `true` | 关闭后不心跳、不持锁 |
| `heartbeatMs` | `30000` | 15s–120s，服务端可通过 `next_hb_ms` 调整 |
| `keepAwake` | `"task"` | `off` / `task` / `always` |
| `autoOpenSetup` | `true` | 未配置时自动打开设置页 |
| `allowInsecureHttp` | `true` | 允许 `http://`（局域网/mock）；生产建议 `false` |
| `allowedRoots` | `[]` | 远端 `session.create` 与 `file.*` 允许的目录；**文件能力要求非空**（空即拒绝） |
| `allowRemoteCreate` | `true` | 是否允许远端新建会话 |
| `allowRemoteFiles` | `true` | 是否允许远端浏览/读取/写入项目文件（仍需 `allowedRoots` 非空） |
| `files.previewBytes` | `16384` | `file.read` 预览窗口上限（1 KiB–256 KiB）；**仅预览**，不用于搬文件 |
| `files.writeBytes` | `16384` | `file.write` 单次写入上限（大文件走数据面） |
| `files.chunkBytes` | `49152` | 分块上传单块原始字节上限（4 KiB–128 KiB） |
| `files.maxBytes` | `8388608` | 单文件读取/上传总大小上限 |
| `files.listLimit` | `200` | `file.list` 单次条目上限（20–500） |
| `setupToken` | 随机 | 非 loopback 访问设置页/API 时要求 |

`identity.json` 里的私钥不会上传；丢失即换 `agent_id`，需要重新绑定。

## 绑定控制端（v0.3）

设置页的「绑定控制端」卡片提供**两种方式**，任选其一，二者共用同一套邀约/响应协议（见协议规范 [identity-pairing.md](../../docs/spec/identity-pairing.md)）：

**方式一：扫码绑定**

1. 点 **「显示二维码 / Show QR code」**，用 Puppeteer App 扫码。
2. App 把控制端身份与绑定请求用 HPKE 加密后提交到服务端；Agent 在下一次心跳里取回、验签并建绑定，然后把含 `meta_key` 的结果加密回传。
3. 手机 App 轮询到 `bound` 后即完成绑定；设置页会自动显示「控制端已绑定」并清除二维码。

**方式二：拷贝 token 绑定**

1. 点 **「生成 token / Generate token」**，复制生成的 token。
2. 把 token 粘贴进 Puppeteer App；token 是二维码内容的文本形式（`base64url(canonical JSON)`），App 解出 `relay / pid / psk / 公钥 / exp` 后走与扫码完全相同的邀约流程。
3. 后续绑定与回传结果与方式一一致。

二维码 / token 都是 5 分钟内有效、一次性；含一次性 `psk`，只在本机屏幕展示，不要截图/投屏/外发。流程见协议规范 [identity-pairing.md](../../docs/spec/identity-pairing.md)。

**离线/救援兜底**：仍可通过 `POST /puppet/api/binding` 手工导入 BindingRecord（见协议规范 [identity-pairing.md](../../docs/spec/identity-pairing.md) §1.4 的 JSON 结构），但不再是主流程。

## 指令

支持的指令（明文在 HPKE 内，服务端不可见）：

- `agent.ping`
- `session.prompt`（可选 `model: {provider, model}` 指定模型，从心跳上报的模型列表中选择；缺省跟随会话当前模型）/ `session.cancel` / `session.rename` / `session.archive`
- `session.create`（受 `allowRemoteCreate` / `allowedRoots` 限制）
- `session.snapshot`（Lite 的流式降级）
- `env.info`
- `approval.respond` / `question.respond`（v0.2 返回 `unsupported`，待接入审批瀑布）
- 任务 / 调度 / 触发器 / 记忆（`caps` 含 `automation`）：`task.list` / `task.get` / `task.cancel` / `task.result`、`schedule.list/create/update/delete`、`trigger.create/delete/fire/status`、`memory.search`（L1 降级，见下）

每个指令结果都会用 Agent 的 X25519 私钥 + 控制端公钥做 HPKE Auth 加密，并回传 `POST /v1/commands/{id}/result`。

## 自动化（任务 / 调度 / 触发器 / 记忆，L1 降级）

`caps` 含 `automation` 时，控制端显示「自动化」页签；任务/调度/触发器摘要随密封摘要下发，控制端直接展示，无需单独指令。

- **任务**：每次 `session.prompt`、调度、触发器的执行都会登记为任务；状态 `queued → running → done / error / cancelled`，来源是会话 `running` 标志的同步（无逐段进度/产物）。摘要里带 `tasks`（最多 50 条）。
- **调度**：受控端本地 5 段 cron（分 时 日 月 周），在心跳 tick 内检查（默认 30s 精度）；**错过不补跑**，睡眠期间的调度直接跳过。持久化在 `~/.dsh/puppet/schedules.json`。
- **触发器**：`on='task.done'` 在任务完成后链式执行、`on='manual'` 由控制端手动触发；触发器产生的任务不再触发 `task.done`（防递归）。持久化在 `triggers.json`。
- **跨会话记忆**：`memory.search` 只在「最近一次会话摘要窗口」（默认 10 会话 × 20 消息）内做大小写不敏感子串匹配，结果按会话更新时间排序、片段 ≤240 字符；更早历史不可见（无向量索引，属 L2）。

> 「实时交互流/实时对话」在 Lite 上是降级形态：提交一次性、产物整段到达，等待期间控制端通过任务状态（排队 → 运行 → 完成）提示变化。真流式需 L2 隧道。

## 项目文件（`file.*` + 文件数据面）

受控端在 `allowedRoots` 白名单内提供目录浏览、预览、下载与写入/上传。**文件字节不走邮箱信封**：控制指令只交换元数据（路径/大小/摘要/预览窗口），字节通过独立的 `/v1/transfers` 数据面搬运（见 [field-dictionary.md §8](../../docs/spec/field-dictionary.md)）。安全默认：

- `allowedRoots` 为空 → 全部 `file.*` 与传输创建返回 `policy_denied`（不提供隐式默认目录）；
- 路径必须绝对且在白名单内，解析后的真实路径（含符号链接）也在白名单内才放行；
- 预览 16 KiB、单次写入 16 KiB、单块 48 KiB、整文件 8 MiB 四层上限；
- 写入与上传落盘都走「临时文件 → sha256 校验 → 原子替换」。

| 指令 / 端点 | 用途 |
| --- | --- |
| `file.list` | 列出一层目录（目录在前，跳过 `.git`/`node_modules` 等） |
| `file.read` | 仅预览：返回 ≤16 KiB 窗口（文本 `utf-8` / 二进制 `base64`） |
| `file.write` | 单次原子写入（≤16 KiB） |
| `file.mkdir` | 创建目录（递归） |
| `file.upload` | 建立本地上传会话（返回 `upload_id` 与 `chunk_size`），不传字节 |
| `file.download` | 读取整文件并生成 download 传输（返回 `transfer_id`） |
| `PUT/GET /v1/transfers/{id}/chunks/{seq}` | 数据面块读写（mk 对称加密，`(id,seq)` 幂等） |
| `POST /v1/transfers` | 创建传输（心跳只带元数据，受控端据此短轮询） |

设置页的「项目文件」区块可开关 `allowRemoteFiles` 并维护 `allowedRoots`（每行一个绝对路径）；保存后立即生效，无需重启。

## 协议路径

| 动作 | 路径 |
| --- | --- |
| 设备注册 | `POST /v1/devices/enroll` |
| 心跳 | `POST /v1/agent/hb` |
| 会话摘要 | `PUT /v1/agents/{id}/digest` |
| 指令结果 | `POST /v1/commands/{id}/result` |
| 创建配对窗口 | `POST /v1/pairings` |
| 提交扫码邀约 | `POST /v1/pairings/{id}/invitation` |
| 查询/取绑定结果 | `GET /v1/pairings/{id}` |
| 提交绑定结果 | `POST /v1/pairings/{id}/result` |

认证使用 `Puppetry1-Sig` 每请求签名（Lite），不依赖 JWT。签名覆盖 method、path、body hash、ts、nonce。

## 保持唤醒

| 平台 | 机制 |
| --- | --- |
| Windows | 长驻 PowerShell 调 `SetThreadExecutionState(ES_CONTINUOUS \| ES_SYSTEM_REQUIRED \| ES_DISPLAY_REQUIRED)` |
| macOS | `caffeinate -dimsu` |
| Linux | `systemd-inhibit --what=idle:sleep ... sleep infinity` |

- `task`：每 5 秒检查是否有 running 会话；有则持锁，连续 15 秒没有则释放。
- `always`：插件启用期间一直持锁。
- `off`：不持锁。
- 助手进程退出/插件卸载时锁自动释放。

Windows 上 `powercfg /requests` 需要管理员权限才能查看；插件状态页会显示 `active/pid`。

## 测试

用内置 mock 中继和测试控制端（需要 Node 24）。以下命令均从仓库根目录执行：

```bash
node src/dsh-puppet/scripts/mock-relay.mjs
```

把设置页的 relay 设为 `http://127.0.0.1:8787`，然后：

```bash
SETUP_BASE=http://127.0.0.1:<dsh-web-port> \
  node src/dsh-puppet/scripts/test-controller.mjs
```

`TEST_TYPE=env.info|session.create|session.prompt|session.snapshot` 可切换指令；结果写到 `_controller-result.txt`。

扫码绑定端到端（会创建配对窗口 → 提交邀约 → 等心跳 → 绑定 → 发 `agent.ping`）：

```bash
SETUP_BASE=http://127.0.0.1:<dsh-web-port> \
MOCK_BASE=http://127.0.0.1:8787 \
  node src/dsh-puppet/scripts/test-qr-pair.mjs
```

单元测试：

```bash
node --test test/*.test.js
```

覆盖：RFC 8439 ChaCha20-Poly1305 向量、HPKE Auth/Base 往返、扫码/拷贝 token 邀约绑定、Binding 签名、指令/结果信封、重放拒绝、摘要/配置持久化、快照缓冲、设置页结构与中英文词典、文件白名单校验与分块上传、cron 解析、任务状态机、触发器链式执行与记忆检索。

## 已知限制（v0.4）

- 没有 WebSocket 隧道；`session.snapshot` 走心跳邮箱，延迟等于心跳间隔（15–30s），不是真正的流。
- 任务/调度/触发器/记忆为 L1 降级：任务无逐段进度与产物、调度错过不补跑、记忆只在摘要窗口内做子串匹配。
- 摘要窗口只含顶层会话（`origin: root`）；DSH 0.3 的 `sessionController.list()` 会把 `subagent` / `side` 会话也返回并按 `lastPromptAt` 排序，若不排除会把真正的项目会话挤出窗口（且子代理消息需持久父地址才能读）。
- 自动化状态只在受控端本地（`tasks.json` / `schedules.json` / `triggers.json`）；更换机器或删除插件目录会丢失。
- 文件能力通过独立数据面（`/v1/transfers`）传输，不走邮箱：控制指令只交换元数据，字节按 48 KiB 分块在数据面搬运，受控端短轮询取块；8 MiB 文件约 171 块，整文件仍需 L2 隧道才能做到流式。
- 文件权限只到「受控端」一级：`allowRemoteFiles` + `allowedRoots` 对所有已绑定控制端一致生效，逐指令 scope 强制属于后续加固项。
- 模型列表依赖 DSH 宿主的 `llm` registry；宿主未注入时安全降级为空列表（控制端不显示模型选择，不影响心跳与其它指令）。
- 没有远端审批/提问应答；审批仍在 PC 本地完成。
- 没有客户端设置侧边栏；入口是 `/puppet-settings` 和书签 URL。
- 服务端需要按设计文档实现 `Puppetry1-Sig`、`/v1/*`（含 `/v1/pairings/*`）与 HPKE 不可见存储；本仓库只含 Agent 与 mock。

## License

MIT
