// 浏览器级功能冒烟：在真实 Chromium 内核（本机 Edge / Chrome headless）里加载 Web 控制端，
// 验证客户端共用的核心逻辑：页面初始化 + WebCrypto Ed25519/X25519 身份生成 + IndexedDB +
// 注入桥（blob 下载 → base64 → Native.postMessage）。
//
// 用法：node scripts/browser-smoke.mjs
// 依赖：Rust thread-server 的 debug 二进制（src/thread-server/target/debug/thread-server[.exe]）、
//       Windows 上的 Edge（或设 CHROME_PATH），以及 serve-local.mjs。
// 找不到二进制/浏览器时打印 SKIP 并退出 0（不视为失败）。

import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const clientsDir = path.resolve(here, '..')
const parentDir = path.resolve(clientsDir, '..')
const serverDir = path.join(parentDir, 'thread-server')
const isWin = process.platform === 'win32'
const serverBin = process.env.THREAD_SERVER_BIN ?? path.join(serverDir, 'target', 'debug', isWin ? 'thread-server.exe' : 'thread-server')
const bridgePath = path.join(clientsDir, 'shared', 'puppetry-bridge.js')

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer()
    s.once('error', reject)
    s.listen(0, '127.0.0.1', () => {
      const port = s.address().port
      s.close(() => resolve(port))
    })
  })
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function findBrowser() {
  if (process.env.CHROME_PATH && existsSync(process.env.CHROME_PATH)) return process.env.CHROME_PATH
  const candidates = isWin
    ? [
        'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
        'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
        'C:/Program Files/Google/Chrome/Application/chrome.exe',
        'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
      ]
    : [
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
        '/usr/bin/google-chrome',
        '/usr/bin/chromium',
        '/usr/bin/chromium-browser',
      ]
  return candidates.find((p) => existsSync(p)) ?? null
}

if (!existsSync(serverBin)) {
  console.log(`SKIP: thread-server binary not found: ${serverBin}\nbuild it: cd src/thread-server && cargo build`)
  process.exit(0)
}
const browser = findBrowser()
if (!browser) {
  console.log('SKIP: no Chromium-based browser found (set CHROME_PATH)')
  process.exit(0)
}

let passed = 0
let failed = 0
function check(name, cond, detail) {
  if (cond) { passed += 1; console.log(`  ok   ${name}`) }
  else { failed += 1; console.error(`  FAIL ${name}${detail === undefined ? '' : ' — ' + JSON.stringify(detail).slice(0, 400)}`) }
}

const tmp = mkdtempSync(path.join(os.tmpdir(), 'puppetry-browser-smoke-'))
const dbPath = path.join(tmp, 'thread.sqlite3')
const profileDir = path.join(tmp, 'browser-profile')
const apiPort = await freePort()
const webPort = await freePort()
const cdpPort = await freePort()
const children = []
let childLog = ''
function spawnChild(cmd, args, opts = {}) {
  const c = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], ...opts })
  c.stdout.on('data', (d) => { childLog += d })
  c.stderr.on('data', (d) => { childLog += d })
  children.push(c)
  return c
}
function cleanup() {
  for (const c of children) { try { c.kill() } catch { /* ignore */ } }
  try { rmSync(tmp, { recursive: true, force: true }) } catch { /* ignore */ }
}

let ws
try {
  // 1) Rust thread-server (base path /thread)
  spawnChild(serverBin, ['--bind', `127.0.0.1:${apiPort}`, '--db', dbPath, '--base-path', '/thread'])
  // 2) static site + proxy
  spawnChild(process.execPath, [path.join(here, 'serve-local.mjs'), '--port', String(webPort), '--upstream', `http://127.0.0.1:${apiPort}`], { cwd: clientsDir })
  // 3) headless Chromium
  spawnChild(browser, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--disable-extensions',
    `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profileDir}`, 'about:blank',
  ])

  // wait for the static server and API
  let ready = false
  for (let i = 0; i < 100; i += 1) {
    try {
      const h = await fetch(`http://127.0.0.1:${webPort}/thread/v1/health`)
      const page = await fetch(`http://127.0.0.1:${webPort}/thread/controller.html`)
      if (h.ok && page.ok) { ready = true; break }
    } catch { /* not ready */ }
    await sleep(200)
  }
  if (!ready) throw new Error('local servers did not become ready')

  // wait for CDP
  let wsUrl = null
  for (let i = 0; i < 100; i += 1) {
    try {
      const j = await (await fetch(`http://127.0.0.1:${cdpPort}/json/version`)).json()
      if (j.webSocketDebuggerUrl) { wsUrl = j.webSocketDebuggerUrl; break }
    } catch { /* not ready */ }
    await sleep(200)
  }
  if (!wsUrl) throw new Error('browser devtools endpoint did not become ready')

  // ---- minimal CDP client over the browser websocket (flat session)
  ws = new WebSocket(wsUrl)
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true })
    ws.addEventListener('error', () => reject(new Error('CDP websocket error')), { once: true })
  })
  let msgId = 0
  const pending = new Map()
  const events = []
  ws.addEventListener('message', (event) => {
    let msg
    try { msg = JSON.parse(typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString()) } catch { return }
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id)
      pending.delete(msg.id)
      if (msg.error) reject(new Error(`${msg.error.message} (${JSON.stringify(msg.error)})`))
      else resolve(msg.result)
    } else if (msg.method) {
      events.push(msg)
    }
  })
  function send(method, params = {}, sessionId) {
    const id = ++msgId
    ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))
    return new Promise((resolve, reject) => pending.set(id, { resolve, reject }))
  }

  const { targetId } = await send('Target.createTarget', { url: 'about:blank' })
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true })
  await send('Page.enable', {}, sessionId)
  await send('Runtime.enable', {}, sessionId)
  await send('Log.enable', {}, sessionId)

  const target = `http://127.0.0.1:${webPort}/thread/controller.html`
  await send('Page.navigate', { url: target }, sessionId)

  async function evaluate(expression) {
    const res = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId)
    if (res.exceptionDetails) {
      throw new Error('evaluate failed: ' + (res.exceptionDetails.exception?.description || res.exceptionDetails.text))
    }
    return res.result?.value
  }

  // wait for document complete, then give the controller time to generate its identity
  let state = ''
  for (let i = 0; i < 100; i += 1) {
    try { state = await evaluate('document.readyState'); if (state === 'complete') break } catch { /* navigating */ }
    await sleep(100)
  }
  await sleep(2500)

  const info = await evaluate(`(async () => ({
    title: document.title,
    text: (document.body && document.body.innerText || '').slice(0, 300),
    hasSubtle: !!(window.crypto && window.crypto.subtle),
    dbs: (indexedDB.databases ? (await indexedDB.databases()).map(d => d.name) : []),
    bridgeInstalled: !!window.__puppetryNativeBridge,
  }))()`)

  check('Web 控制端页面已加载（title 含 Puppeteer）', /Puppeteer/i.test(info.title || ''), info.title)
  check('页面初始化后出现控制端界面（正文包含「受控端」/「配对」）', /受控端|配对|Puppeteer/.test(info.text || ''), info.text)
  check('WebCrypto subtle 可用', info.hasSubtle === true)
  check('IndexedDB 中存在 puppetry-controller（控制端已生成/读取身份库）', (info.dbs || []).includes('puppetry-controller'), info.dbs)

  const cryptoCheck = await evaluate(`(async () => {
    try {
      const ed = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
      const x = await crypto.subtle.generateKey({ name: 'X25519' }, true, ['deriveBits']);
      const sig = await crypto.subtle.sign({ name: 'Ed25519' }, ed.privateKey, new TextEncoder().encode('hi'));
      return { ed: !!ed, x: !!x, sigLen: sig.byteLength };
    } catch (e) { return { error: String(e) } }
  })()`)
  check('WebCrypto Ed25519 / X25519 可用（身份生成前提）', cryptoCheck && cryptoCheck.ed === true && cryptoCheck.x === true && cryptoCheck.sigLen === 64, cryptoCheck)

  // ---- bridge in a real browser: install, intercept blob download, post saveFile base64
  await evaluate(`window.__captured = []; window.PuppetryNative = { postMessage: (s) => window.__captured.push(JSON.parse(s)) }; true`)
  await evaluate(readFileSync(bridgePath, 'utf8'))
  check('注入桥在页面中完成安装（样式 + 标记）', await evaluate(`!!(window.__puppetryNativeBridge && document.getElementById('puppetry-native-style'))`))

  await evaluate(`(function () {
    var blob = new Blob([new Uint8Array([104, 101, 108, 108, 111])], { type: 'text/plain' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.setAttribute('download', 'hello.txt');
    a.setAttribute('href', url);
    document.body.appendChild(a);
    a.click();
    return true;
  })()`)

  let saved = null
  for (let i = 0; i < 60 && !saved; i += 1) {
    saved = await evaluate(`window.__captured.find(m => m.type === 'saveFile') || null`)
    if (!saved) await sleep(100)
  }
  check('真实浏览器中 blob 下载被拦截并产生 saveFile 消息', !!saved, saved)
  if (saved) {
    check('saveFile.name 正确', saved.name === 'hello.txt', saved.name)
    check('saveFile.base64 内容正确（hello）', Buffer.from(saved.base64, 'base64').toString() === 'hello', saved.base64)
  }
  const readyMsgs = await evaluate(`window.__captured.filter(m => m.type === 'ready').length`)
  check('ready 消息已发送', readyMsgs >= 1, readyMsgs)

  const exceptions = events.filter((e) => e.method === 'Runtime.exceptionThrown')
  const errLogs = events.filter((e) => e.method === 'Log.entryAdded' && e.params?.entry?.level === 'error')
  const jsErrors = errLogs.filter((e) => !/favicon|404|Failed to load resource/i.test(e.params?.entry?.text || ''))
  check('页面无未捕获 JS 异常', exceptions.length === 0, exceptions.map((e) => e.params?.exceptionDetails?.text || e.params?.exceptionDetails?.exception?.description || '').slice(0, 3))
  check('页面无 JS 级 console error 日志', jsErrors.length === 0, jsErrors.map((e) => e.params?.entry?.text).slice(0, 3))
} catch (error) {
  console.error('browser smoke crashed:', error)
  failed += 1
} finally {
  try { ws?.close() } catch { /* ignore */ }
  cleanup()
}

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) {
  console.error('\n--- child log (tail) ---\n' + childLog.slice(-2000))
  process.exit(1)
}
