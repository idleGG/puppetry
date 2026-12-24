# 打包 · 安装 · 测试指南（Android / iOS / HarmonyOS）

本文面向「拿到 `src/clients/` 代码、想在三端构建、打包、装到设备上并测试」的人。
架构与实现见 [../README.md](../README.md)、[design.md](design.md)、[research.md](research.md)。

> 快速定位：Android → [§2](#2-android)；iOS → [§3](#3-ios)；HarmonyOS → [§4](#4-harmonyos)；
> 三端通用验收清单 → [§5](#5-三端共用验收清单)；环境故障 → 各端「常见问题」。

---

## 0. 通用前提

| 项 | 说明 |
| --- | --- |
| 仓库 | 本仓库（`src/clients/`、`src/dsh-puppet/`、`src/thread-server/`、`src/un-halt.com/`） |
| Node.js ≥ 20 | 只用于 `src/clients/scripts/*` 与桥的 jsdom 测试（`npm install` / `npm test`） |
| 服务端 | 默认 Web 控制端地址 `https://un-halt.com/thread/controller.html`（线上）；也可本地联调（§0.2） |
| 受控端 | PC 上跑着 `dsh-puppet`，本地设置页 `/puppet/setup` 能生成配对 token |
| 构建工具链 | **各机器本地安装，不进仓库**（本文给出安装命令） |
| 客户端配置 | 三端应用内「设置」都能改「控制端页面地址」，默认值就是线上地址 |

### 0.1 一条链路要通，三件事必须对

1. **Web 控制端页面可访问**：`/thread/controller.html`（App 用它当 UI）。
2. **API 与页面同源**：`controller.js` 的 `BASE = location.pathname.replace(/\/controller\.\w+$/, '')`，
   请求发往 `BASE + '/v1/...'`（即 `/thread/v1/...`）——页面和 API 必须同一个 host。
3. **安全上下文**：Web 控制端用 `crypto.subtle` 的 Ed25519 + X25519。
   必须是 **https**，或 **http://localhost / 127.0.0.1**（Chromium 视为可信来源）。
   局域网 `http://192.168.x.x` **不是**安全上下文 → 生成身份会失败。

### 0.2 本地联调（把客户端指向本地服务端）

本地 Rust `thread-server` 只提供 API，不托管 Web 页面；所以用一种「静态站点 + 反代」
的小服务把两者凑到同源：`scripts/serve-local.mjs`。

```powershell
# 终端 1：Rust 服务端（注意 --base-path /thread）
cd src\thread-server
cargo +stable-x86_64-pc-windows-gnu build --release     # 首次构建；Linux/macOS 直接 cargo build --release
.\target\release\thread-server.exe --bind 127.0.0.1:8787 --db thread.sqlite3 --base-path /thread

# 终端 2：静态托管 src/un-halt.com + 把 /thread/v1/* 代理到 8787
cd src\clients
npm install                     # 只装 jsdom（第一次）
node scripts\serve-local.mjs --port 8080 --upstream http://127.0.0.1:8787
```

浏览器验证：打开 `http://127.0.0.1:8080/thread/controller.html` 应看到控制端（显示「正在初始化…」后
加载出配对界面）。命令行验证：

```powershell
curl.exe -s http://127.0.0.1:8080/thread/v1/health
# {"ok":true,...,"db":"ok"}   ← 反代生效
```

**设备上的 localhost 指向设备自己**，按端做端口反转后客户端设置里填 localhost 地址：

| 端 | 端口反转 | 设置里填的地址 |
| --- | --- | --- |
| Android（模拟器/真机 USB） | `adb reverse tcp:8080 tcp:8080` | `http://localhost:8080/thread/controller.html` |
| iOS 模拟器 | 不用（模拟器 localhost = Mac） | `http://localhost:8080/thread/controller.html` |
| HarmonyOS（模拟器/真机） | `hdc rport tcp:8080 tcp:8080` | `http://localhost:8080/thread/controller.html` |

> `serve-local.mjs` 只用于本地开发；不要把 `--upstream` 指向公网或暴露到外网。
> 本地联调还需要先在本地 `thread-server` 上重新配对（线上绑定与本地库不互通）。

---

## 1. 速查

| 端 | 最小构建命令 | 产物 | 自动测试 |
| --- | --- | --- | --- |
| Android | `cd src/clients/android && .\gradlew.bat assembleDebug` | `app/build/outputs/apk/debug/app-debug.apk` | `.\gradlew.bat testDebugUnitTest`（9 项） |
| iOS（macOS） | `cd src/clients/ios && xcodegen generate` → Xcode Run | `PuppetryClient.app`（DerivedData） | `cd PuppetryCore && swift test` |
| HarmonyOS | `cd src/clients/harmonyos && hvigorw assembleHap --mode module -p product=default -p module=entry@default` | `entry/build/default/outputs/default/entry-default-unsigned.hap` | 无（手动验收 §5） |
| 共享桥 | `cd src/clients && npm test` | — | jsdom 5 项 |

---

## 2. Android

### 2.1 环境准备（一次性）

```powershell
# 1) JDK 17（AGP 8.7 requires JDK 17）
winget install --id EclipseAdoptium.Temurin.17.JDK
#    或下载 Temurin 17 zip 解压，设置 JAVA_HOME 指向解压目录

# 2) Android SDK 命令行工具
#    下载 commandlinetools-win-*_latest.zip
#    解压后放到 <sdk>\cmdline-tools\latest\（注意 latest 这一层目录名）

# 3) 安装 SDK 组件（在 cmd.exe 里运行；PowerShell 会把分号当命令分隔符）
cmd /c sdkmanager "platform-tools" "platforms;android-35" "build-tools;35.0.0"
```

然后设置环境变量（**每次新开终端都要设**，或用 Android Studio 的「Project Structure」）：

```powershell
$env:JAVA_HOME    = 'C:\Users\lfgsu\devtools\jdk17\jdk-17.0.21.1+2'
$env:ANDROID_HOME = 'C:\Users\lfgsu\devtools\android-sdk'
```

（也可在 `src/clients/android/local.properties` 写 `sdk.dir=C\:\\Users\\...\\android-sdk`；该文件已在
`.gitignore` 中，**不要提交**。）

本机（2026-12-24）实际用的组合：JDK 17.0.21.1、Android SDK platform-tools 37.0.3、
platforms;android-35、build-tools 35.0.0、Gradle wrapper 8.11.1、AGP 8.7.3、Kotlin 2.0.21。

### 2.2 构建（debug）

```powershell
cd src\clients\android
.\gradlew.bat assembleDebug
# 产物：app\build\outputs\apk\debug\app-debug.apk
```

- 第一次会下载 Gradle 8.11.1 和依赖（需要访问 `services.gradle.org`、`repo.maven.apache.org`、
  `dl.google.com`）。
- 这是 debug 签名（`~/.android/debug.keystore` 自动生成）的 APK，**只适合开发测试**。
- 不需要额外权限：Manifest 只有 `android.permission.INTERNET`。
- `minSdk 24` / `targetSdk 35` / `compileSdk 35`。

### 2.3 打包发布版（release，需要签名）

**A. 用 Gradle 签名（推荐，一次配置）**

```powershell
# 1) 生成自己的 keystore（保管好；丢了就不能升级已发布应用）
keytool -genkeypair -v -keystore puppetry-release.jks -alias puppetry `
  -keyalg RSA -keysize 2048 -validity 10000 -storetype PKCS12

# 2) 写 src/clients/android/keystore.properties（已 gitignore）
@'
storeFile=puppetry-release.jks
storePassword=你的store密码
keyAlias=puppetry
keyPassword=你的key密码
'@ | Set-Content keystore.properties -Encoding UTF8
```

在 `app/build.gradle.kts` 的 `plugins { }` 之后加：

```kotlin
val keystorePropertiesFile = rootProject.file("keystore.properties")
val keystoreProperties = java.util.Properties()
if (keystorePropertiesFile.exists()) {
    keystorePropertiesFile.inputStream().use { keystoreProperties.load(it) }
}
```

在 `android { }` 里补 `signingConfigs` 和 `buildTypes.release`：

```kotlin
signingConfigs {
    create("release") {
        storeFile = file(keystoreProperties["storeFile"] as String)
        storePassword = keystoreProperties["storePassword"] as String
        keyAlias = keystoreProperties["keyAlias"] as String
        keyPassword = keystoreProperties["keyPassword"] as String
    }
}
buildTypes {
    release {
        signingConfig = signingConfigs.getByName("release")
        isMinifyEnabled = false
    }
}
```

```powershell
.\gradlew.bat assembleRelease
# 产物：app\build\outputs\apk\release\app-release.apk
.\gradlew.bat bundleRelease
# 产物：app\build\outputs\bundle\release\app-release.aab（Google Play 用）
```

**B. 不改 Gradle，手工签名**

```powershell
.\gradlew.bat assembleRelease     # → app\build\outputs\apk\release\app-release-unsigned.apk
$bt = "$env:ANDROID_HOME\build-tools\35.0.0"
& "$bt\zipalign.exe" -p -f 4 app\build\outputs\apk\release\app-release-unsigned.apk aligned.apk
& "$bt\apksigner.bat" sign --ks puppetry-release.jks --ks-key-alias puppetry `
   --ks-pass pass:你的store密码 --key-pass pass:你的key密码 --out app-release.apk aligned.apk
& "$bt\apksigner.bat" verify --print-certs app-release.apk
```

也可以直接在 Android Studio 里 `Build → Generate Signed App Bundle / APK…`（Open 选
`src/clients/android` 即可）。

### 2.4 安装

**设备**（手机开了「开发者选项 → USB 调试」，连电脑并允许调试）：

```powershell
adb devices                                 # 看到设备序列号及 device 状态
adb install -r app\build\outputs\apk\debug\app-debug.apk
adb shell am start -n com.puppetry.client/.MainActivity
```

- 多设备：`adb -s <serial> install -r ...`。
- 也可以用手机文件管理器直接打开 APK 安装（需允许「安装未知应用」）。
- 卸载：`adb uninstall com.puppetry.client`；清数据：`adb shell pm clear com.puppetry.client`。
- 安装报 `INSTALL_FAILED_UPDATE_INCOMPATIBLE` → 先卸载旧版本（签名不同不能覆盖）。

**模拟器**：需要 `emulator` 与系统镜像（`sdkmanager "emulator" "system-images;android-35;google_apis;x86_64"`，
然后 `avdmanager create avd ...` 或 Android Studio Device Manager）。**要求 CPU 虚拟化开启**
（本机 `VirtualizationFirmwareEnabled: False`，所以没在模拟器里跑）。没有模拟器时用真机。

### 2.5 测试

```powershell
.\gradlew.bat testDebugUnitTest
# 报告：app\build\reports\tests\testDebugUnitTest\index.html
```

现有 **9 项 JVM 单测**：`ClientConfigTest`（URL 校验/同源判断，5）+ `NativeBridgeTest`
（saveFile/ready/toast 解析、文件名清洗防穿越，4），共 9。另有 jsdom 桥测试 5 项（§5.1）。

**手动验收**：按下文 §5 的三端共用验收清单走一遍。三端 UI 完全一样，所以清单共用。

**调试**

- debug 构建默认开启 `WebView.setWebContentsDebuggingEnabled(true)`：Chrome 打开
  `chrome://inspect` → 能看到 `com.puppetry.client` 的 WebView → inspect 控制台/网络。
- 日志：`adb logcat | Select-String -Pattern "chromium|console"`；
- WebView 版本：`adb shell dumpsys webviewupdate | Select-String "Current WebView package"`（要求 ≥ 113）；
- 抓包/接口：`chrome://inspect` 的 Network 面板（`/thread/v1/...` 的签名请求）。

### 2.6 常见问题

| 现象 | 原因 / 处理 |
| --- | --- |
| `SDK location not found` | 设 `ANDROID_HOME` 或写 `local.properties` 的 `sdk.dir` |
| `Unsupported class file major version` / `invalid source release` | JDK 不是 17；重新设 `JAVA_HOME` |
| `Could not resolve com.android.tools.build:gradle` | 网络不通 Google Maven；检查代理/网络 |
| 页面显示 `WebCrypto 不可用` / 生成身份失败 | Android System WebView < 113（去 Play 商店更新），或用了非 https 非 localhost 的 http 地址 |
| 页面空白/设置打不开 | 检查设置里的控制端 URL；用 Chrome `chrome://inspect` 看错误；离线会显示「无法加载控制端页面」 |
| 下载文件没反应 | 看 toast；确认 Web 端是 blob 下载（注入桥生效）。debug 构建可在控制台看 `__puppetryNativeBridge` |
| 下载保存路径 | Android 10+ → 「下载」目录（MediaStore，Toast 显示「下载/xxx」）；Android 9 及以下 → 应用专属目录（Toast 显示绝对路径） |

---

## 3. iOS

> **只能 macOS + Xcode 构建。** Windows 上无法 build（本仓库只提交源码 + `project.yml`）。
> 本机没有 macOS 环境 → 以下步骤**未实测**；首次在 Mac 上打开可能需要修少量编译错误。

### 3.1 环境准备

```bash
xcode-select --install          # 若未装 Command Line Tools
brew install xcodegen            # 由 project.yml 生成 .xcodeproj
xcodebuild -version              # 需要 Xcode 15+（部署目标 iOS 17.0）
```

依赖：无第三方包（SwiftUI + WebKit + UniformTypeIdentifiers + PuppetryCore 源码内联）。

### 3.2 生成工程并构建

```bash
cd src/clients/ios
xcodegen generate                # → PuppetryClient.xcodeproj
open PuppetryClient.xcodeproj    # Xcode 里选模拟器，⌘R 运行
```

- 真机需要在 Xcode → Target → Signing & Capabilities 选自己的 **Team**（免费 Apple ID 的
  Personal Team 即可开发用，7 天有效期）。若 bundle id 冲突，把 `project.yml` 里的
  `PRODUCT_BUNDLE_IDENTIFIER: com.puppetry.client` 改成你自己的（如 `com.你的名字.puppetry`），
  再 `xcodegen generate`。
- 命令行构建（模拟器）：

```bash
xcodebuild -project PuppetryClient.xcodeproj -scheme PuppetryClient \
  -configuration Debug -sdk iphonesimulator \
  -destination 'platform=iOS Simulator,name=iPhone 16' build
```

### 3.3 安装到模拟器 / 真机

```bash
xcrun simctl list devices available        # 找到可用模拟器名字
xcrun simctl boot "iPhone 16"              # 启动模拟器（已在跑可忽略）
open -a Simulator
APP=$(find ~/Library/Developer/Xcode/DerivedData -name 'PuppetryClient.app' -path '*iphonesimulator*' | head -1)
xcrun simctl install booted "$APP"
xcrun simctl launch booted com.puppetry.client
```

真机：连上 Mac → 信任此电脑 → iPhone「设置 → 隐私与安全性 → 开发者模式」打开（iOS 16+）→
Xcode 顶部选该设备 → Run（首次会要求信任开发者证书）。命令行装真机可用
`xcrun devicectl device install app --device <udid> <PuppetryClient.app>` 或 `ios-deploy`。

### 3.4 打包 IPA（需要 Apple Developer 账号）

**Xcode 图形**：Product → Archive → Organizer → Distribute App → 选分发方式 →
Export（Ad Hoc / Development）或上传 App Store Connect（TestFlight）。

**命令行**：

```bash
xcodebuild -project PuppetryClient.xcodeproj -scheme PuppetryClient -configuration Release \
  -destination 'generic/platform=iOS' -archivePath build/PuppetryClient.xcarchive archive
# 写 ExportOptions.plist（method: development|ad-hoc|app-store-connect；teamID 必填）
xcodebuild -exportArchive -archivePath build/PuppetryClient.xcarchive \
  -exportPath build/ipa -exportOptionsPlist ExportOptions.plist
```

`ExportOptions.plist` 示例：

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>method</key><string>development</string>
  <key>teamID</key><string>你的TeamID</string>
  <key>signingStyle</key><string>automatic</string>
  <key>stripSwiftSymbols</key><true/>
  <key>compileBitcode</key><false/>
</dict></plist>
```

Xcode 会自动处理 provisioning profile（要登录 Apple ID/团队）。没有付费开发者账号时，可以
用免费 Personal Team 直接在模拟器/自己 7 天设备调试，但不能用于分发。

### 3.5 测试

```bash
cd src/clients/ios/PuppetryCore
swift test          # 纯逻辑 SwiftPM 包：ClientConfigTests + BridgeMessageTests
```

- 纯逻辑包（`ClientConfig` / `BridgeMessage`）**不依赖 UIKit**，任何有 Swift 5.9+ 的机器
  （包括 macOS）都能 `swift test`。
- SwiftUI/WKWebView 部分没有自动化测试 target（可在 Xcode 里加 UI Test，非必需）。
- 手动验收走 §5。Web 调试：Safari → 开发（Develop）→ 选择 Simulator → 控制端页面 → 检查器。
  需先在 Safari 设置里开启「显示网页开发者功能」。

### 3.6 常见问题

| 现象 | 处理 |
| --- | --- |
| `xcodegen: command not found` | `brew install xcodegen` |
| `Signing for "PuppetryClient" requires a development team` | Xcode → Signing & Capabilities → Team 选个人账号 |
| `Cannot find 'ClientConfig' in scope` | 确认 `project.yml` 的 sources 含 `PuppetryCore/Sources/PuppetryCore`，重新 `xcodegen generate` |
| `The operation couldn't be completed. Unable to log in with account...` / 设备无法运行 | 检查开发者模式已开、Xcode 已登录 Apple ID、设备已信任 |
| 页面加载不出来 | 看 Console；ATS 已放开（`NSAllowsArbitraryLoads=true`），但 WebCrypto 需 https 或 localhost；iOS 需 17+ |
| 下载没保存 | 看是否弹出「已保存」提示；文件在 文件 App → PuppetryClient → Downloads（需 `UIFileSharingEnabled` / `LSSupportsOpeningDocumentsInPlace`，Info.plist 已加） |

---

## 4. HarmonyOS

### 4.1 环境准备

两种方式任选：

- **DevEco Studio 5.x**（推荐，自带 hvigor / ohpm / SDK / 模拟器 / 签名向导）；
- **Command Line Tools**（命令行构建，无 IDE）。本机用 `5.0.5.200`（含 hvigor 5.0.5、ohpm 5.0.10、
  node 18.20.1、SDK API 13）实际构建通过；官方下载需登录华为账号，社区有公开镜像。

**CLI 环境（Windows PowerShell）**：

```powershell
$c = 'C:\Users\lfgsu\devtools\harmonyos-cli\command-line-tools'
$env:DEVECO_SDK_HOME = "$c\sdk"
$env:DEVECO_NODE_HOME = "$c\tool\node"
$env:JAVA_HOME = 'C:\Users\lfgsu\devtools\jdk17\jdk-17.0.21.1+2'   # 打包阶段会 spawn java
$env:Path = "$c\bin;$c\tool\node;$env:JAVA_HOME\bin;$env:Path"
```

### 4.2 构建（未签名）

```powershell
cd src\clients\harmonyos
hvigorw assembleHap --mode module -p product=default -p module=entry@default
# 产物：entry\build\default\outputs\default\entry-default-unsigned.hap
```

**注意（踩过的坑，已修在代码里）**：

- hvigor 5.0.5 只接受 `modelVersion: "5.0.2"`，`hvigor/hvigor-config.json5` 与根 `oh-package.json5`
  必须写成同一个值，否则报 `modelVersion ... need to be consistent` / `Unsupported modelVersion`。
- `PackageHap` 阶段会 `spawn java`：必须设 `JAVA_HOME` 并把 `%JAVA_HOME%\bin` 放进 `PATH`；
  如果 hvigor 守护进程是在没有 JAVA_HOME 的环境里启动的，先 `hvigorw --stop-daemon-all` 再构建。
- DevEco Studio 中：`File → Open` 选 `src/clients/harmonyos`（等 sync 完成）→ Build → Build Hap(s)/APP(s)。

### 4.3 签名（真机/模拟器安装必需）

**方式 A（推荐）**：DevEco Studio → `File → Project Structure → Signing Configs` →
勾选 `Automatically generate signature`（登录华为账号；HarmonyOS NEXT 真机/模拟器要求开发者账号
实名认证）→ OK。DevEco 会往 `build-profile.json5` 写入 `signingConfigs`（含证书、p7b、密码），
之后 Build 即产出 `entry-default-signed.hap`。

**方式 B（手动）**：在 AppGallery Connect 创建证书/Profile 后，在 `build-profile.json5` 写：

```json5
"signingConfigs": [
  {
    "name": "default",
    "type": "HarmonyOS",
    "material": {
      "certpath": "C:/Users/you/.ohos/config/xxx.cer",
      "storePassword": "***",
      "keyAlias": "debugKey",
      "keyPassword": "***",
      "profile": "C:/Users/you/.ohos/config/xxx.p7b",
      "signAlg": "SHA256withECDSA",
      "storeFile": "C:/Users/you/.ohos/config/xxx.p12"
    }
  }
]
```

产品需引用它（本仓库 `build-profile.json5` 的 product 已写 `"signingConfig": "default"`）。
⚠️ `build-profile.json5` 是入库文件，**不要把真实签名密码提交到 git**；用自动签名后把
改动留在本地（或仅提交不含密码的示例）。

重新构建后产物：`entry/build/default/outputs/default/entry-default-signed.hap`。

### 4.4 安装

```powershell
# hdc 位于 <tools>\sdk\default\openharmony\toolchains\hdc.exe；可加入 PATH
hdc list targets                        # 设备已连接（开开发者模式 + USB 调试）
hdc install -r entry\build\default\outputs\default\entry-default-signed.hap
hdc shell aa start -a EntryAbility -b com.puppetry.client
hdc shell hilog | Select-String Puppetry   # 查看日志
hdc uninstall com.puppetry.client
```

- **模拟器**：DevEco → Device Manager → Local Emulator → 新建一台手机模拟器（需要登录华为账号）
  → Start；`hdc list targets` 能看到它。本机无 HarmonyOS 设备，所以**未实测真机/模拟器**。
- 也可以用 DevEco 的 Run ▶ 直接安装到设备/模拟器。
- `hdc rport tcp:8080 tcp:8080` 可做本地端口反转（§0.2 本地联调）。

### 4.5 测试

- 项目目前**没有 ArkTS 单元测试**（未接 `@ohos/hypium`）；只有 ArkTS 编译器类型检查（构建时）+ 手动验收。
- 手动验收走 §5。
- 调试：`hdc shell hilog | Select-String Puppetry`；或 DevEco 的日志面板；
  ArkWeb 调试可用 DevEco 的 Web 调试能力（需在模拟器/真机上）。

### 4.6 常见问题

| 现象 | 处理 |
| --- | --- |
| `modelVersion ... need to be consistent` | 两处 modelVersion 一致（5.0.2） |
| `Unsupported modelVersion of Hvigor 5.0.5` | 改为 5.0.2（见 §4.2） |
| `spawn java ENOENT` | 设 JAVA_HOME + PATH，`hvigorw --stop-daemon-all` 后重试 |
| `ArkTS:ERROR ... Property 'handleFileList' does not exist` | API 12+ 用 `event.result.handleFileList()`；`clearCache` → `removeCache(true)` + `webview.WebStorage.deleteAllData()`（代码里已改） |
| `The SDK is not found` | 设 `DEVECO_SDK_HOME=<tools>\sdk` |
| 安装失败/签名错误 | 未签名 / 签名与设备不匹配 → 按 §4.3 签名 |
| 页面加载失败或 WebCrypto 不可用 | 检查网络；https 或 localhost 安全上下文；ArkWeb 内核版本需支持 Ed25519/X25519（HarmonyOS 5+） |

---

## 5. 三端共用验收清单

### 5.1 自动测试（无需设备）

```powershell
# 共享注入桥（jsdom）
cd src\clients
npm install
npm test                       # 5 项

# 浏览器级冒烟（真实 Chromium 内核；需 thread-server 的 debug 二进制 + 本机 Edge/Chrome）
npm run test:browser           # 12 项

# Android
cd android
.\gradlew.bat testDebugUnitTest   # 9 项

# iOS（macOS）
cd ../ios/PuppetryCore
swift test                     # ClientConfig / BridgeMessage
```

> PowerShell 若提示「无法加载 npm.ps1，因为在此系统上禁止运行脚本」：改用 `npm.cmd`
> （本机就是这种情况）；或执行 `Set-ExecutionPolicy -Scope Process Bypass` 后再用 `npm`。

### 5.2 手动验收（三端相同，每端都要跑一遍）

| # | 步骤 | 预期 |
| --- | --- | --- |
| 1 | 首次启动 | 出现应用栏（Puppetry / 刷新 / 设置）；Web 内容加载，站点 topbar/footer 不显示 |
| 2 | 设置 → 填入非法 URL（如 `ftp://x`）→ 保存 | 提示地址不合法，不加载 |
| 3 | 设置 → 填入正确 URL → 保存并重启 App | 重启后地址仍是该 URL |
| 4 | 在 PC 的 `/puppet/setup` 生成 token → 控制端配对区粘贴 → 配对 | 配对成功，受控端卡片出现（在线） |
| 5 | 展开受控端 → 选会话 | 会话树（工作区/会话）；消息显示、Markdown 渲染 |
| 6 | 发一条 prompt | 任务状态提示（排队 → 运行 → 完成），回复出现 |
| 7 | 模型下拉、长消息折叠、消息框全屏 | 与 Web 版本一致 |
| 8 | 文件页签：列表 → 预览 → 下载 | 浏览器级下载：Android 存「下载」；iOS 存 文件 App/PuppetryClient/Downloads；鸿蒙存沙箱 `files/downloads`；Toast/Alert 提示；sha256 应等于受控端文件 |
| 9 | 文件上传（选一个小文件） | 系统文件选择器弹出，上传成功并可在文件列表看到 |
| 10 | 自动化页签 | 任务/调度/触发器/记忆检索可见可操作（受控端 caps 含 automation） |
| 11 | 点击外链 | 交给系统浏览器，不覆盖 WebView |
| 12 | 返回键/手势 | WebView 能回退就回退，否则退出 App |
| 13 | 设置 → 清除本地数据 | 清除后回到未配对状态（需重新配对） |
| 14 | debug 构建 `chrome://inspect` / Safari 调试 | 能看到 WebView 页面（用于排查） |

### 5.3 本机（2026-12-24）实际验证记录

| 项 | 结果 |
| --- | --- |
| Android `gradlew.bat assembleDebug` | ✅ 成功，`app-debug.apk` 836,114 字节，aapt2 校验包名/权限通过 |
| Android `gradlew.bat testDebugUnitTest` | ✅ 9/9 |
| `npm test`（jsdom 桥测试） | ✅ 5/5 |
| `npm run test:browser`（headless Edge + 本地 Rust server + serve-local） | ✅ 12/12（真实 Chromium：页面加载、WebCrypto Ed25519/X25519、IndexedDB、注入桥 blob 下载 → base64） |
| `node scripts/sync-bridge.mjs` | ✅ 三端拷贝一致（4350 字节） |
| HarmonyOS `hvigorw assembleHap` | ✅ BUILD SUCCESSFUL，`entry-default-unsigned.hap` 59,051 字节（未签名） |
| `node scripts/serve-local.mjs` + Rust server | ✅ 静态 200、`/thread/v1/health` 200 反代、未签名 API 401 正确 |
| iOS 构建 / `swift test` | ❌ 未执行（本机无 macOS/Xcode；Swift for Windows 安装包下载未完成） |
| 真机/模拟器 UI 与交互（三端） | ❌ 未执行（本机无设备；Android 虚拟化固件关闭） |

未执行的项 = 「没验证过」，不是「验证失败」；请按 §5.2 在真机/模拟器上补齐。
