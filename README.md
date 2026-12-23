# Puppetry

DSH（DeepSeek Harness）的远程控制方案与开放协议：把「用手机或网页远程管理 PC 上的 DSH」拆成三个可独立替换的角色，并用一套零知识的线协议把它们接起来。

| 角色 | 中文 | 名称 | 职责 |
| --- | --- | --- | --- |
| Controller | 控制端 | **Puppeteer** | 用户触达面（Web / 移动 App / CLI），持有用户设备密钥 |
| Server / Relay | 服务端 | **Thread** | 公网可达的零知识中继，只转发密文与元数据，不持有内容密钥 |
| Agent | 受控端 | **Puppet** | 运行在 PC 上、装进 DSH 进程的插件，持有会话访问能力与设备私钥 |

核心机制：**消息邮箱 + 心跳捎带**（简单操作无需常连）、**复杂操作按需开隧道**（WSS + Noise，Lite 降级为快照拉取）、**端到端加密分两层**（异步用 HPKE Auth，隧道用 Noise IK）。

## 目录结构

```
.
├── README.md                 # 本文件（项目总览 + 展望）
├── AGENTS.md                 # agent 工作说明
├── docs/
│   ├── spec/                 # 协议规范（拆分后的多份文档）
│   └── designs/              # 控制端（Puppeteer）UI 设计稿
└── src/
    ├── dsh-puppet/           # 受控端插件（Puppet）
    ├── thread-server/        # 服务端 Thread Lite Relay（Rust + SQLite）
    └── clients/              # 移动控制端（Android / iOS / HarmonyOS，原生壳 + Web 控制端）
```

- 协议规范：见 [docs/spec/README.md](docs/spec/README.md)。
- 受控端插件：见 [src/dsh-puppet/README.md](src/dsh-puppet/README.md)。
- Rust 服务端（Thread Lite / L1）：见 [src/thread-server/README.md](src/thread-server/README.md)。
- 移动控制端（Android / iOS / HarmonyOS）：见 [src/clients/README.md](src/clients/README.md)。

## 快速开始

```bash
# 本地开发安装受控端插件（link）
dsh plugin --profile <profile> add link:/path/to/src/dsh-puppet

# 本地跑 Rust 版 Thread Lite 服务端（Rust 1.80+；首次自动建 SQLite 表）
cd src/thread-server && cargo build --release
./target/release/thread-server --bind 127.0.0.1:8787 --db thread.sqlite3
```

安装后**完全退出并重开 DSH**。详细安装、更新、发布与公网部署见 [src/dsh-puppet/docs/UPDATE-AND-PUBLISH.md](src/dsh-puppet/docs/UPDATE-AND-PUBLISH.md)。

## 项目展望：应用场景（个人助理类）

> 本节为**说明性**内容。它描述在 Puppetry 三端模型之上，把「集中式常驻 agent 服务」分散到用户自己的固定 PC 端的应用形态与可能场景。该形态超出当前 L1 参考实现（`dsh-puppet` + Lite Relay）的范围，依赖 L2 隧道、主动推送与任务模型等演进（见协议规范 [server-design.md](docs/spec/server-design.md) 与 [plugin-framework.md](docs/spec/plugin-framework.md)）。

### 形态定位

云端 AI 虚拟机类产品的核心形态是：**一台 24/7 常驻、可跨应用操作、能自主拆解并执行任务的「云端 AI 虚拟机」**，用户通过手机/网页随时触达。Puppetry 天然支持把它「去云端化」：

| 角色 | 云端 AI 虚拟机形态 | Puppetry 对应形态 |
| --- | --- | --- |
| 常驻执行环境 | 云端 AI 虚拟机（供应商托管） | **受控端**：用户自己的固定 PC（只出站连接、数据不出本地） |
| 触达面 | 官方 App / 网页 | **控制端**：基于控制端能力封装的个人助理界面 |
| 消息与协作通道 | 供应商后端 | **服务端**：零知识中继（只转发密文；完整形态含 WSS 隧道与推送） |

这一形态的核心价值：**拿到「全天候自主 agent」体验，但运行环境与数据都在用户自己的机器上**；服务端即使被攻破，也只能看到连接元数据与密文，不掌握任何内容或密钥（协议规范 [e2e-encryption.md](docs/spec/e2e-encryption.md) 的零知识边界在此场景下价值最大）。

### 可能应用场景（展望）

| 场景 | 受控端（PC 上常驻 agent） | 控制端（用户触达） |
| --- | --- | --- |
| 全天候研发助手 | 持续运行 DSH：修 bug、跑测试、管项目、盯 CI | 手机实时看进度、下新任务、审批关键操作 |
| 个人情报 / 日报 | 定时抓取 RSS/邮件/行情，汇总成简报 | 推送摘要、按需看全文 |
| 长期项目管家 | 维护跨会话任务队列与记忆，自动推进 | 查看任务看板、调整优先级 |
| 定时运维 / 巡检 | 定时检查服务/磁盘/日志，异常自愈 | 收告警通知、确认处置 |
| 待办与决策外包 | 把「订票 / 比价 / 整理资料」拆成多步任务执行 | 发目标、中途确认、收结果 |
| 多设备一致会话 | 同一 agent 身份与记忆，多台 PC / 多控制端共享 | 换设备无缝接续 |

### 相对当前协议的能力缺口

按「已具备 / 规范已定义未实现 / 需新增」三档：

| 能力 | 状态 |
| --- | --- |
| 常驻、多控制端、E2EE、离线排队、工具 / 审批 | ✅ 已具备（L0 / L1） |
| 受控端模型列表上报、prompt 指定模型 | ✅ 已具备（心跳 `models` + `session.prompt.model`） |
| 项目文件浏览 / 阅读 / 上传 / 下载 | ✅ 已具备（`file.*` + 独立 `/v1/transfers` 数据面，不经邮箱；48 KiB/块、≤8 MiB、sha256 校验） |
| 实时流、实时对话（L1 降级） | ✅ 已具备（非平滑的一次性提交 + 摘要轮询；等待期间显示任务状态变化；真流式仍需 L2 隧道） |
| 任务生命周期（进度 / 产物 / 取消） | ✅ 已具备（L1 降级：粗粒度 `queued→running→done/error/cancelled`，无逐段进度/产物；协议见 [field-dictionary.md](docs/spec/field-dictionary.md) §7） |
| 调度 / 触发器（cron 类） | ✅ 已具备（L1 降级：受控端本地 5 段 cron，最小 1 分钟、错过不补跑；触发器支持手动与任务完成） |
| 跨会话记忆 | ✅ 已具备（L1 降级：`memory.search` 在摘要窗口内做子串匹配；向量索引与全量历史属 L2） |
| 附件 / 文件（大文件与二进制直传） | ⚠️ 项目文件读写已具备；超出 8 MiB 或需直传的附件仍依赖 [architecture.md](docs/spec/architecture.md) 预留的 v2 分块 + 隧道 |

### 演进路径

1. **M2 实时化**：实现 L2 隧道（WSS + Noise IK + mux），把「L1 降级」的实时流 / 实时对话升级为逐 token 流式与事件推送——这是从「远程控制台」到「个人助理」的分水岭。
2. **M3 任务化**：把已实现的 `task.*` / `schedule.*` / `trigger.*` / `memory.*`（L1 降级版）升级为完整版：逐段进度、产物引用、错过补跑、向量记忆索引（协议见 [field-dictionary.md](docs/spec/field-dictionary.md) §7）。
3. **M4 体验化**：服务端 Web Push、控制端通知 UI、附件分块（v2）。
4. 全程保持能力协商：Lite 继续可部署，控制端 / 受控端按 `features`（`tunnel` / `long_poll` / `push`）自动降级（见 [server-design.md](docs/spec/server-design.md)、[plugin-framework.md](docs/spec/plugin-framework.md)）。

### 形态边界与代价

- **PC 常驻 ≠ 云端 24/7**：关机 / 睡眠 / 断电会中断。已有 keep-awake，可再加 WoL / 定时开关，但可靠性仍低于托管 VM——这是自托管的固有取舍。
- **服务端需升级**：Lite 只能承载 L1；「完整形态」需 Hybrid / Full Relay（外挂常驻数据面做隧道与推送），受限托管环境无法胜任，需具备常驻数据面的环境。
- **权限仍以本地授权为准**：个人助理形态会放大「自主执行」的风险面，`scope`、`allowedRoots`、本地确认 / 审批瀑布（见 [agent-plugin.md](docs/spec/agent-plugin.md)）比在远程编码场景更关键。

## License

MIT
