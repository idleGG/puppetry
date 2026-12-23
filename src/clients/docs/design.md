# 客户端 UI 设计与原生壳规格

三端共用同一套设计语言：**站点已有的 Puppetry 视觉**（主色 `#154AA5`、深主色 `#103A82`、
背景 `#EFEFEF`、文字 `#171717`、次级文字 `#6A6A6A`）做原生应用栏与状态页，正文沿用
Web 控制端的组件（会话树、消息、文件、自动化页签），在其上注入 App 化样式。

## 1. 信息架构

```
Puppetry（应用栏）
├── 刷新（↻）
├── 设置（⚙）
│   ├── 控制端页面地址（文本输入）
│   ├── 保存并加载 / 取消
│   ├── 清除本地数据
│   └── 关于
└── 内容区（WebView）
    ├── 受控端卡片（配对入口：粘贴 token）
    ├── 会话树（受控端 / 工作区 / 会话）
    ├── 主区页签：会话 ｜ 文件 ｜ 自动化
    └── 消息框（模型选择、发送、任务状态提示）
```

内容区完全由 Web 控制端驱动，三端的区别只在原生壳的外观细节（iOS 用 SF Symbols / 系统
返回手势；Android 用文字按钮；鸿蒙用 ArkUI Button）。

## 2. 线框

```
┌────────────────────────────────┐
│ Puppetry                ↻  ⚙  │ ← 原生应用栏（#154AA5，白字，高 50~52）
├────────────────────────────────┤
│                                │
│         （Web 控制端内容）        │ ← WebView（站点 chrome 已隐藏）
│   受控端卡片 / 会话树 / 消息区      │
│   文件 / 自动化页签               │
│                                │
│                                │
└────────────────────────────────┘
         ↕ 设置为原生弹层 / Sheet

┌────────────────────────────────┐
│ 设置                     取消   │
├────────────────────────────────┤
│ 控制端页面地址                    │
│ ┌────────────────────────────┐ │
│ │ https://…/thread/controller.html │
│ └────────────────────────────┘ │
│ 默认指向 un-halt.com 的 Web 控制端… │
│ ［保存并加载］                    │
│ ［清除本地数据］                  │
│ 关于：Puppetry Client 0.1.0      │
└────────────────────────────────┘
```

## 3. 视觉规范

| 令牌 | 值 | 用途 |
| --- | --- | --- |
| `brand` | `#154AA5` | 应用栏背景、主按钮 |
| `brandDark` | `#103A82` | 状态栏区域（Android 根背景） |
| `background` | `#EFEFEF` | 内容区背景、系统栏下方 |
| `text` | `#171717` | 普通文字（Web 内） |
| `muted` | `#6A6A6A` | 说明文字、占位 |
| 应用栏高度 | 52dp（iOS 50pt） | 与站点 topbar 视觉一致 |
| 品牌字 | "Puppetry"，19sp，加粗 | 应用栏标题 |
| 按钮 | 透明底、白字（应用栏内）；主色实底（错误重试） | — |
| 圆角 | 14~16dp（设置卡片） | 呼应站点 `--unhalt-radius-md` |

## 4. 状态与交互

| 状态 | 表现 |
| --- | --- |
| 首次进入 | 显示 WebView 加载进度（Android 顶部 ProgressBar；iOS 居中 ProgressView；鸿蒙 LoadingProgress） |
| 加载完成 | 隐藏进度；注入 `puppetry-bridge.js`（App 化样式 + 下载桥） |
| 加载失败（主框架） | 居中错误文案「无法加载控制端页面…」+「重试」按钮（Android 为居中面板；iOS 由 PF 处理） |
| 设置 | Android AlertDialog；iOS Sheet（NavigationView + Form）；鸿蒙全屏半透明遮罩 + 白卡片 |
| 保存 URL | 校验必须是 http/https 且带 host，否则 toast/错误提示；保存后立即加载 |
| 清除本地数据 | 二次确认（Android）→ 清 IndexedDB/localStorage/Cookie → 重新加载 → 需重新配对 |
| 下载完成 | Android Toast「已保存：下载/xxx」；iOS Alert「已保存到 文件 App → PuppetryClient → Downloads」；鸿蒙 Toast「已保存：沙箱路径」 |
| 下载失败 | 错误 Toast（来自桥 `toast` 消息 / 原生异常） |
| 文件上传 | 系统文件选择器，单选（Web 端 `<input type=file>` 触发） |
| 外链 | 系统浏览器打开（仅同 host 在 WebView 内） |
| 返回 | WebView 可回退则回退，否则退出（iOS 用边缘手势） |

## 5. 原生 ↔ Web 注入桥协议（`shared/puppetry-bridge.js`）

注入时机：页面 `didFinish` / `onPageEnd` 后（Android `evaluateJavascript`、iOS
`evaluateJavaScript`、鸿蒙 `runJavaScript`）。

**JS → 原生**（`JSON.stringify` 后 `window.PuppetryNative.postMessage(text)`）：

| type | 字段 | 含义 |
| --- | --- | --- |
| `saveFile` | `name`, `mime`, `base64` | 保存一个由 Web 端 blob 下载触发的文件 |
| `toast` | `message` | 显示一条短提示（如下载失败） |
| `ready` | `url` | 注入完成、页面就绪（当前不消费，保留） |

**原生必须提供**：

- Android：`addJavascriptInterface(obj, "PuppetryNative")`，`@JavascriptInterface fun postMessage(raw: String?)`；
- iOS：`WKUserContentController.add(coordinator, name: "puppetry")`；bridge JS 走
  `window.webkit.messageHandlers.puppetry.postMessage`；
- 鸿蒙：`Web.javaScriptProxy({ object, name: 'PuppetryNative', methodList: ['postMessage'] })`。

**注入脚本做的三件事**：

1. 注入 `<style>`：隐藏 `.site-shell` 的 `header.topbar` / `footer.footer` /
   `section.panel.section`（hero），收掉 `.site-shell`、`.container` 的 padding，
   让 `#puppetry-app` 从屏幕顶开始。
2. 捕获阶段监听 `click`：命中 `a[download]` 且 `href` 为 `blob:`/`data:` 时
   `preventDefault()` → `fetch(href)` → `blob` → `FileReader.readAsDataURL` → 发
   `saveFile`。不走 WebView 原生下载（WebView 不支持 blob）。
3. 发送 `ready`。

## 6. 原生职责分工

| 关注点 | Android | iOS | 鸿蒙 |
| --- | --- | --- | --- |
| Web 容器 | `android.webkit.WebView` | `WKWebView`（UIViewRepresentable） | ArkWeb `Web` |
| 设置持久化 | SharedPreferences | `@AppStorage("controller_url")` | `preferences.getPreferencesSync` |
| 下载落盘 | MediaStore Downloads（API 29+）/ 应用目录（<29） | 文档目录 `Downloads/`（开启 `UIFileSharingEnabled`） | 沙箱 `filesDir/downloads` |
| 文件选择 | `onShowFileChooser` + `ACTION_GET_CONTENT` | `runOpenPanelWith` + `UIDocumentPickerViewController` | `onShowFileSelector` + `DocumentViewPicker` |
| 同源导航 | `shouldOverrideUrlLoading` | `decidePolicyFor` | （ArkWeb 默认外开或需 `onLoadIntercept`） |
| JS 弹窗 | 默认支持 | 实现 `WKUIDelegate` alert/confirm | 默认支持 |
| 返回 | `onBackPressed` → `goBack()` | 边缘手势 | `onBackPress` → `accessBackward/backward` |

## 7. 可访问性

- 工具栏按钮图标带 `accessibilityLabel`（iOS）或文字（Android / 鸿蒙）；
- 所有颜色对比度按站点调色板；正文跟随 Web 控制端（已支持 `prefers-reduced-motion` 等）。
