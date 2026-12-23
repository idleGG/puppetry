# 客户端方案调研与决策

> 目标：在本地（Windows）组织 Android / iOS / HarmonyOS 三端「Puppetry 控制端（Puppeteer）」的开发。

## 1. 问题的真实边界

控制端要做的事，Web 控制端（`src/un-halt.com/thread/controller.html` + `controller.js`）已经全部实现：

- 身份生成（Ed25519 + X25519），存 IndexedDB；配对（粘贴 token）走 HPKE Auth；
- 与 Thread 服务端的所有接口签名（Puppetry1-Sig）与加密（HPKE Auth / ChaCha20-Poly1305）；
- 会话列表 / 对话 / 发 prompt / 模型选择 / 长消息折叠；
- 文件浏览、预览、上传、下载（`/v1/transfers` 数据面）；
- 自动化（任务 / 调度 / 触发器 / 记忆检索）、无感刷新（区域化渲染）。

因此「写三端客户端」的核心问题不是"再写三份协议实现"，而是：**选一种能在三端复用这套
Web 资产、又补上移动端缺失能力的形态**。

## 2. 候选方案

| 方案 | 优点 | 缺点 | 结论 |
| --- | --- | --- | --- |
| **A. 纯原生 UI + 原生协议栈**（Kotlin/Compose、SwiftUI、ArkTS） | 最佳性能与原生体验 | 要在 Kotlin / Swift / ArkTS 各实现一遍 HPKE Auth(X25519+ChaCha20-Poly1305)、Ed25519 签名、数据面加解密、全部 25+ 端点——三份密码学实现、三份 bug；工作量和风险最大；iOS 本机无法编译 | 不选 |
| **B. Flutter 一套 Dart 代码** | 一套 UI 跑 Android/iOS；性能好 | HarmonyOS 需社区版 Flutter-OHOS 分支（非官方、兼容性不确定）；仍需完整移植协议栈；iOS 仍需 macOS | 不选 |
| **C. React Native / Capacitor** | JS 栈 | iOS 仍需 macOS；HarmonyOS 支持不确定；WebView 壳与 D 重叠 | 不选 |
| **D. WebView 壳（本地打包 Web 资产）** | 无需联网即可打开；可控 | 资产要与网站同步发布（构建链复杂）；仍需自己的本地 http server 以保持同源；证书/更新问题 | 不选 |
| **E. 原生壳 + 远程 Web 控制端（WebView）** | 协议/业务只维护 Web 一份，三端能力自动一致；本机可完成 Android 工程与单测；iOS/HarmonyOS 壳层很薄 | 依赖站点在线；非原生 UI；WebView 限制（blob 下载 / 文件选择 / 弹窗 / 同源导航）需要壳层补 | **选 E** |

## 3. 为什么是 E

1. **信息水平与长期成本**：Web 控制端已是协议正确性的唯一事实源。再写三份原生 = 4 份
   逻辑要同步改；E 方案只有 1 份。
2. **能力对齐**：Web 端刚做完的自动化、文件数据面、无感刷新等能力移动端立刻可用，无需逐个移植。
3. **可验证性**：Android 端能真实 `gradlew assembleDebug` + JVM 单测；壳层越薄，风险越小。
4. **平台限制**：Windows 上无法装 Xcode、无法编译 iOS App。把该端做成薄 SwiftUI 工程 +
   可跨平台跑的纯逻辑 SwiftPM 包，是能做到的最强验证。

## 4. 已知的 WebView 差距与桥接设计

| WebView 差距 | 桥接处理 |
| --- | --- |
| `a[download]` 的 `blob:` 链接在 WebView 里不下载 | 注入 `shared/puppetry-bridge.js`，捕获阶段拦截，读取 blob→base64→ `window.PuppetryNative.postMessage` → 原生落盘 |
| `<input type=file>` 需要原生选择器 | Android `onShowFileChooser` + `onActivityResult`；iOS `WKUIDelegate.runOpenPanelWith` + `UIDocumentPickerViewController`；鸿蒙 `onShowFileSelector` + `DocumentViewPicker` |
| `window.alert` / `confirm` 默认不弹 | iOS 实现 `WKUIDelegate` 的 Alert/Confirm panel；Android / 鸿蒙 WebView 默认支持 |
| 站点 topbar/footer/hero 在手机上是多余「壳」 | 注入 CSS 隐藏，只显示 `#puppetry-app`；移动端断点（≤980px）本来就会变成单列流式 |
| 纯浏览器没有可配置的服务器地址 | 原生设置页：控制端 URL + 清除本地数据；Android/iOS/鸿蒙各用自己的持久化 |
| 在外部站点链接会跳走 | 原生导航策略：同 host 才在 WebView 内打开，其它交给系统浏览器 |
| http 本地联调 | Android `usesCleartextTraffic=true`、iOS ATS 允许任意加载、鸿蒙不限制 |

## 5. 本机环境与验证结论（2026-12-24）

| 平台 | 工具链 | 本地验证 |
| --- | --- | --- |
| Android | JDK 17.0.21.1（Temurin）、Android SDK（platform-tools 37.0.3、platforms;android-35、build-tools 35.0.0）、Gradle 8.11.1、AGP 8.7.3、Kotlin 2.0.21 | ✅ `assembleDebug` 成功（836 KB APK）；✅ `testDebugUnitTest` 9/9；桥的 jsdom 测试 5/5 |
| iOS | 无 macOS/Xcode；Swift for Windows 安装包（2.1 GB）下载未完成 | ❌ 未编译；`PuppetryCore` 与 SwiftUI 源码只做人工审阅 |
| HarmonyOS | HarmonyOS Command Line Tools 5.0.5.200（公开镜像，官方需华为账号；含 hvigor/ohpm/SDK API 13） | ✅ `hvigorw assembleHap` 成功 → `entry-default-unsigned.hap` 59 KB（未签名）；❌ 无真机验证 |

> 详细实测结果以仓库 `src/clients/README.md` 为准；本文件只记录方案与环境事实。

## 6. 风险与后续

- 站点（un-halt.com）不可达时客户端不可用 → 后续可把 Web 控制端资源打包进 App 并用
  `WKURLSchemeHandler` / 本地 asset loader 提供同源页面（方案 D）。
- WebView 版本差异（旧 Android WebView 对 ES2020+ 支持不足）→ 需要的最低 WebView 版本待真机验证。
- iOS 首次在 Mac 上构建需修少量编译错误 + 签名配置。
- 原生推送 / 后台刷新尚未实现（Web 控制端 30s 轮询刷新）。
