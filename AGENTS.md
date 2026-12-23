# AGENTS.md — Puppetry 项目

本文件是 Puppetry 仓库的 agent 工作说明，描述项目结构、模块职责与维护约定。协议规范见 `docs/spec/`，受控端插件的说明见 `src/dsh-puppet/`。

## 项目概述

Puppetry 是 DeepSeek Harness（DSH）的远程控制方案，由三个可独立替换的角色构成：

- **控制端 Puppeteer**：Web / 移动 / CLI，持有用户设备密钥。
- **服务端 Thread**：公网零知识中继，只转发密文与元数据。
- **受控端 Puppet**：装在 PC 上 DSH 进程里的插件（即 `src/dsh-puppet`）。

协议规范、三端架构、E2EE 设计与安全边界见 [docs/spec/README.md](docs/spec/README.md)。

## 目录结构

```text
Puppetry/                    # 本仓库根（git 仓库）
  README.md                  # 项目总览 + 应用场景展望
  AGENTS.md                  # 本文件
  docs/
    spec/                    # 协议规范（拆分后的多份文档）
    designs/                 # 控制端（Puppeteer）UI 设计稿
  src/
    dsh-puppet/              # 受控端插件（Puppet，npm 包）
    thread-server/           # 服务端 Thread Lite Relay（Rust + SQLite）
    clients/                 # 移动控制端（Android Kotlin / iOS SwiftUI / HarmonyOS ArkTS）
```

## 关键约定

### 功能模块

- **`src/dsh-puppet/`** — 受控端插件。改动后需完全重启 DSH（HMR 不重新 import 插件模块）；更新/发布流程见 [src/dsh-puppet/docs/UPDATE-AND-PUBLISH.md](src/dsh-puppet/docs/UPDATE-AND-PUBLISH.md)。受控端插件只做出站连接，不需要公网 IP。
- **`src/thread-server/`** — Thread Lite Relay（L1）的 Rust 实现（axum + rusqlite/SQLite），与 `src/un-halt.com/thread` 的 PHP/MySQL 实现协议一致。改动后需 `cargo test` + `node scripts/e2e.mjs`（见其 README）。`target/` 与 `*.sqlite3` 不入库。
- **`src/clients/`** — 移动控制端 Android / iOS / HarmonyOS 的「原生壳 + Web 控制端（WebView）」实现。三端共用 `src/clients/shared/puppetry-bridge.js`（注入桥：App 化样式、blob 下载）；改它后运行 `node scripts/sync-bridge.mjs` 同步三端拷贝，`npm test` 跑 jsdom 桥测试。Android 用 `gradlew assembleDebug` / `gradlew testDebugUnitTest`；iOS 用 XcodeGen（`project.yml`）+ `PuppetryCore` SwiftPM 包；HarmonyOS 用 DevEco/hvigor（见各自 README）。构建产物（`build/`、`.gradle/`、`target/` 等）不入库。

### 规范文档

- 协议规范拆分在 `docs/spec/` 下（`architecture` / `identity-pairing` / `e2e-encryption` / `message-format` / `interaction-flow` / `field-dictionary` / `error-code` / `server-design` / 插件与安全等）。
- 修改协议时，同步更新 `docs/spec/README.md` 的目录与各文档内部的交叉引用。

## 代码约定（跨模块）

- 协议规范的规范性内容（[identity-pairing.md](docs/spec/identity-pairing.md)、[e2e-encryption.md](docs/spec/e2e-encryption.md)、[message-format.md](docs/spec/message-format.md)、[server-design.md](docs/spec/server-design.md)、[plugin-framework.md](docs/spec/plugin-framework.md)）实现方必须一致；[agent-plugin.md](docs/spec/agent-plugin.md)、[controller-plugin.md](docs/spec/controller-plugin.md) 为实现参考。
- 不提交密钥、日志、`node_modules`、构建产物到仓库。
