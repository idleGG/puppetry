# 多端客户端（Android / iOS / HarmonyOS）

Puppetry 的移动控制端（Puppeteer）三端客户端，与 `src/dsh-puppet`（受控端）和
`src/thread-server` / `src/un-halt.com/thread`（服务端）配套，代码与受控端、服务端并列存放。

## 架构结论（先看这里）

三端都采用 **「原生壳 + Web 控制端（WebView）」** 的混合架构：

```
┌──────────────────── 原生壳（每端各一份） ────────────────────┐
│ 标题栏（Puppetry · 刷新 · 设置）                             │
│ 加载 / 错误重试                                              │
│ 设置：控制端 URL、清除本地数据                               │
│ 文件选择（<input type=file> 上传）                           │
│ 下载落盘（拦截 blob: 下载 → 原生文件保存）                    │
│ 返回键 / 外链交给系统浏览器                                   │
│                                                              │
│  ┌──────────── WebView：现有 Web 控制端 ────────────────┐    │
│  │ controller.html + controller.js + puppetry-crypto.js │    │
│  │ 身份（IndexedDB）、配对、E2EE、会话/文件/自动化       │    │
│  └──────────────────────────────────────────────────────┘    │
└──────────────────────────────────────────────────────────────┘
```

- **业务逻辑只维护一份**：三端都加载 Web 控制端（默认
  `https://un-halt.com/thread/controller.html`），配对、E2EE（HPKE / ChaCha20）、会话、文件、
  自动化等功能与浏览器版完全一致，无需在三端各移植一套密码学。
- 原生壳只负责 WebView 做不了或做不好的部分：应用栏、设置、文件选择、blob 下载落盘、
  返回键、外链、加载/重试态。
- 三端共用同一份注入脚本 [`shared/puppetry-bridge.js`](shared/puppetry-bridge.js)
  （App 化样式 + blob 下载桥 + 就绪通知），由各端复制到自己的资源目录。

> 取舍详见 [docs/research.md](docs/research.md)（为什么不是原生 UI + 原生协议栈，也不是 Flutter）。
> 界面规范见 [docs/design.md](docs/design.md)。

## 目录

```text
src/clients/
  README.md
  shared/puppetry-bridge.js     # 三端共用的注入桥（唯一来源）
  scripts/sync-bridge.mjs       # 把 shared 的桥同步到三端资源目录
  docs/
    research.md                 # 方案调研与决策
    design.md                   # UI / 交互 / 原生壳设计
    build-install-test.md       # 打包 / 安装 / 测试 详细指南（从零装环境、签名、adb/hdc/simctl、验收清单、排障）
  android/                      # Kotlin，Gradle（AGP 8.7.3, compileSdk 35, minSdk 24）
  ios/                          # SwiftUI + WKWebView（XcodeGen 工程描述）
    PuppetryCore/               # 可跨平台跑的 Swift 纯逻辑包（swift test）
  harmonyos/                    # ArkTS + ArkWeb（Stage 模型，API 12）
  scripts/serve-local.mjs       # 本地联调：静态托管 Web 控制端 + 反代 /thread/v1 到 Rust 服务端
```

> **打包、安装、测试的完整步骤见 [docs/build-install-test.md](docs/build-install-test.md)**：
> 环境从零安装、release 签名（Android keystore / iOS Archive+IPA / 鸿蒙 signingConfigs）、
> `adb` / `xcrun simctl` / `hdc` 安装、测试命令、三端共用验收清单、常见问题排障、本地联调。

## 共享注入桥与自测

- 唯一来源：`shared/puppetry-bridge.js`。修改后运行：

  ```bash
  cd src/clients
  node scripts/sync-bridge.mjs     # 同步到 Android assets / iOS Resources / 鸿蒙 rawfile
  npm install                      # 仅 jsdom 一个 devDependency
  npm test                         # jsdom DOM 级测试（node --test scripts/bridge.test.mjs）
  ```

- jsdom 测试覆盖：App 化样式注入 + `ready` 消息、blob 下载拦截 → base64 → `saveFile`、
  普通/无 `download` 链接不拦截、读 blob 失败发 `toast`、重复注入幂等（**5 项**）。
- 浏览器级冒烟 `npm run test:browser`（**12 项**）：用本机 headless Edge/Chrome 加载真实的
  Web 控制端页面（配本地 Rust thread-server + serve-local），验证页面初始化、WebCrypto
  Ed25519/X25519、IndexedDB 身份库、注入桥安装与真实 blob 下载 → base64 → `saveFile` 全链路。
  需要 `src/thread-server` 的 debug 二进制；没有浏览器时打印 SKIP 并退出 0。

## 本地联调（把客户端指向本地服务端）

Rust `thread-server` 只提供 API；`scripts/serve-local.mjs` 静态托管 `src/un-halt.com` 并把
`/thread/v1/*` 反代到它，让页面与 API 同源：

```bash
# 终端1：Rust 服务端（必须 --base-path /thread）
cd src/thread-server && cargo build --release
./target/release/thread-server --bind 127.0.0.1:8787 --db thread.sqlite3 --base-path /thread
# 终端2：静态站点 + 反代
cd src/clients && node scripts/serve-local.mjs --port 8080 --upstream http://127.0.0.1:8787
# 浏览器： http://127.0.0.1:8080/thread/controller.html
# Android/iOS/鸿蒙 设备：做端口反转后设置里填 http://localhost:8080/thread/controller.html
```

细节（端口反转命令、WebCrypto 安全上下文、重新配对）见
[docs/build-install-test.md §0.2](docs/build-install-test.md#02-本地联调把客户端指向本地服务端)。

## 各端构建

### Android（已在本地构建与单测验证）

```powershell
cd src/clients/android
.\gradlew.bat assembleDebug     # → app/build/outputs/apk/debug/app-debug.apk
.\gradlew.bat testDebugUnitTest # 9 项 JVM 单测
```

本机工具链（2026-12-24 安装，位于 `C:\Users\lfgsu\devtools`）：
JDK 17（Temurin 17.0.21.1）、Android SDK（platform-tools 37.0.3、platforms/android-35、
build-tools 35.0.0）、Gradle 8.11.1。环境变量：`JAVA_HOME`、`ANDROID_HOME`（详见交付说明）。

- 已通过：`gradlew assembleDebug` 构建出 APK（约 836 KB，debug 签名），`gradlew testDebugUnitTest`
  **9/9** 通过（`ClientConfigTest` 5 + `NativeBridgeTest` 4）。
- **未做**：真机 / 模拟器上的实际 WebView 渲染与交互自测（本机未装模拟器系统镜像）。

### iOS（工程已写好；Windows 上无法构建 iOS）

```bash
# 需要 macOS + Xcode 15+（iOS 17 部署目标）
brew install xcodegen     # 或直接使用已有的 XcodeGen
cd src/clients/ios
xcodegen generate         # 由 project.yml 生成 PuppetryClient.xcodeproj
open PuppetryClient.xcodeproj   # 选模拟器/真机运行（Team 自行选择）
```

纯逻辑（`ClientConfig` / `BridgeMessage`）是一个独立 SwiftPM 包，可在任何装有 Swift 的
机器上 `swift test`：

```bash
cd src/clients/ios/PuppetryCore
swift test
```

- Windows 上无法编译 SwiftUI/UIKit 部分（无 Xcode、无 iOS SDK、无 macOS）。
- 本机尝试安装 Swift for Windows（下载 2.1 GB 安装包）未完成，**没有**在 Windows 上跑过
  `swift test`；`PuppetryCore` 与 SwiftUI 部分只做了人工审阅，**没有**在 macOS 上真正 build
  —— 首次在 Mac 上打开可能需要修少量编译错误。Xcode 工程由 `project.yml` 经 XcodeGen 生成。

### HarmonyOS（Stage 模型，API 12）

```bash
# 需要 DevEco Studio 5.x（自带 hvigorw / ohpm / SDK），或安装 Command Line Tools
cd src/clients/harmonyos
hvigorw assembleHap --mode module -p product=default -p module=entry@default
```

本机用 **HarmonyOS Command Line Tools 5.0.5.200**（含 hvigor/ohpm/SDK API 13）实际构建通过：

- 环境：`DEVECO_SDK_HOME=<tools>/sdk`、`DEVECO_NODE_HOME=<tools>/tool/node`、`JAVA_HOME=<JDK17>`；
  `PATH` 加 `<tools>/bin` 与 `%JAVA_HOME%\bin`（打包阶段 `PackageHap` 需要 `java`）。
- 产物：`entry/build/default/outputs/default/entry-default-unsigned.hap`（约 59 KB，
  **未签名**——项目没有配置 signingConfigs，真机安装前需在 DevEco Studio 里配签名）。
- 踩到的坑：`hvigor 5.0.5` 只接受 **modelVersion `5.0.2`**（`hvigor/hvigor-config.json5` 与
  根 `oh-package.json5` 必须一致）；`OnShowFileSelectorEvent` 用 `event.result.handleFileList()`；
  `WebviewController` 没有 `clearCache()`（用 `removeCache(true)` + `webview.WebStorage.deleteAllData()`）。
- ArkTS 源码：`entry/src/main/ets/pages/Index.ets`（ArkWeb `Web` 组件 + `javaScriptProxy`
  桥 + `onShowFileSelector` 文件选择）。
- **未做**：真机 / 模拟器验证（无 HarmonyOS 设备），安装包也未签名。

## 共享行为（三端一致）

| 能力 | 实现 |
| --- | --- |
| 加载 Web 控制端 | WebView/WKWebView/ArkWeb，默认 `https://un-halt.com/thread/controller.html` |
| 设置控制端地址 | 持久化到 SharedPreferences / `@AppStorage` / `preferences` |
| 刷新 | 重新加载当前 URL（`reload` / `reloadID` / `loadUrl`） |
| 下载文件 | 注入脚本捕获 `a[download]` 的 blob/data URL → base64 → 原生保存（Android: MediaStore Downloads；iOS: 文件 App 的 `PuppetryClient/Downloads`；鸿蒙: 应用沙箱 `files/downloads`） |
| 上传文件 | WebView 文件选择器 → 系统文件选择器 |
| 外链 | 非控制端同源 → 系统浏览器 |
| 返回键 | WebView 可回退则回退，否则退出（iOS 用边缘右滑手势） |
| 清除本地数据 | 清除 IndexedDB / localStorage / Cookie（iOS 用 `WKWebsiteDataStore`） |

## 安全说明

- 控制端身份（Ed25519 / X25519）与配对记录保存在 WebView 的 IndexedDB 中（与原 Web 控制端一致），
  不上传服务端；清除数据后需要重新配对。
- 客户端只是 WebView 壳，不具备解密受控端以外数据的能力；E2EE 在 Web 端 JS 中完成。
- 注入桥只对同源页面生效（原生导航策略阻止跳转到其它 host）。
- 允许 http 地址是为了本机/局域网联调（Android `usesCleartextTraffic`、iOS ATS 任意加载、
  鸿蒙 `Web` 默认允许）；正式使用请使用 https 部署的控制端。

## 已知限制

- 三端都不是"原生 UI"，而是混合壳：离线缓冲、原生推送未实现，依赖 Web 控制端自身的
  30s 轮询刷新。
- Web 控制端本身依赖 WebCrypto 的 **Ed25519 + X25519**（`controller.js`）：要求
  Chromium ≥ 113 的 Android System WebView、Safari 17+（iOS 17 部署目标）、HarmonyOS 5
  ArkWeb。低版本 WebView 可能无法生成/导入身份。同时必须是 **https 安全上下文**（`localhost`
  例外，局域网 `http://192.168.x.x` 不是安全上下文，WebCrypto 不可用）。
- iOS 需要 macOS 才能构建；本仓库不包含 `.xcodeproj`（由 XcodeGen 的 `project.yml` 生成）。
- HarmonyOS 未在真机上验证。
- Android 未在模拟器/真机实跑 UI；只验证了编译与 JVM 单测。
- 下载是把整文件 base64 经 JS 桥传给原生（与 Web 控制端原先的 blob 下载等价），
  受 Web 控制端 8 MiB 文件上限约束。
- Web 控制端地址可被用户改为任意 http(s) 地址（设置里），这是有意的本地联调能力。
