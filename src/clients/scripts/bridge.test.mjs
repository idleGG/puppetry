// 注入桥的 DOM 级自测（jsdom）：验证 App 化样式注入、blob 下载拦截与消息格式。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'

const bridge = readFileSync(fileURLToPath(new URL('../shared/puppetry-bridge.js', import.meta.url)), 'utf8')

const HTML = `<!doctype html><html><head></head><body>
  <div class="site-shell"><div class="container">
    <header class="topbar"></header>
    <section class="panel section"></section>
    <section id="puppetry-app" class="section"></section>
    <footer class="footer"></footer>
  </div></div>
</body></html>`

function createWindow(fetchImpl) {
  const dom = new JSDOM(HTML, {
    url: 'https://un-halt.com/thread/controller.html',
    runScripts: 'outside-only',
  })
  const { window } = dom
  const posted = []
  window.PuppetryNative = { postMessage: (text) => posted.push(JSON.parse(text)) }
  if (fetchImpl) window.fetch = fetchImpl(window)
  window.eval(bridge)
  return { window, posted }
}

function waitFor(predicate, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const start = Date.now()
    ;(function poll() {
      const value = predicate()
      if (value) { resolve(value); return }
      if (Date.now() - start > timeoutMs) { reject(new Error('waitFor timeout')); return }
      setTimeout(poll, 10)
    })()
  })
}

test('注入 App 化样式并发送 ready 消息', () => {
  const { window, posted } = createWindow()
  const style = window.document.getElementById('puppetry-native-style')
  assert.ok(style, 'style element injected')
  assert.match(style.textContent, /header\.topbar/)
  assert.match(style.textContent, /footer\.footer/)
  assert.equal(posted.length, 1)
  assert.equal(posted[0].type, 'ready')
  assert.equal(posted[0].url, 'https://un-halt.com/thread/controller.html')
})

test('拦截 blob: 下载并把内容以 base64 交给原生', async () => {
  const { window, posted } = createWindow((win) => () => Promise.resolve({
    blob: () => Promise.resolve(new win.Blob([new Uint8Array([104, 101, 108, 108, 111])], { type: 'text/plain' })),
  }))
  const a = window.document.createElement('a')
  a.setAttribute('download', 'hello.txt')
  a.setAttribute('href', 'blob:fake-1')
  window.document.body.appendChild(a)
  a.click()
  const msg = await waitFor(() => posted.find((m) => m.type === 'saveFile'))
  assert.equal(msg.name, 'hello.txt')
  assert.equal(msg.mime, 'text/plain')
  assert.equal(Buffer.from(msg.base64, 'base64').toString(), 'hello')
})

test('不拦截普通链接，也不拦截没有 download 属性的链接', () => {
  let fetchCalled = false
  const { window, posted } = createWindow(() => () => { fetchCalled = true; return Promise.reject(new Error('x')) })
  const a = window.document.createElement('a')
  a.setAttribute('href', 'https://example.com/page')
  a.textContent = 'link'
  window.document.body.appendChild(a)
  a.click()
  assert.equal(fetchCalled, false)
  assert.equal(posted.filter((m) => m.type === 'saveFile').length, 0)
})

test('读 blob 失败时发 toast 消息', async () => {
  const { window, posted } = createWindow((win) => () => Promise.resolve({
    blob: () => Promise.resolve(new win.Blob(['x'], { type: 'application/octet-stream' })),
  }))
  const a = window.document.createElement('a')
  a.setAttribute('download', 'broken.bin')
  a.setAttribute('href', 'blob:broken')
  window.document.body.appendChild(a)
  // 让 FileReader 读不到数据：删除 blob 类型（仍会读出内容，因此改用 fetch reject 路径）
  window.fetch = () => Promise.reject(new Error('network down'))
  a.click()
  const msg = await waitFor(() => posted.find((m) => m.type === 'toast'))
  assert.match(msg.message, /下载失败/)
})

test('重复注入是幂等的（不会重复注册监听/再次发 ready）', () => {
  const { window, posted } = createWindow()
  assert.equal(posted.length, 1)
  window.eval(bridge)
  assert.equal(posted.length, 1)
  assert.equal(window.__puppetryNativeBridge, true)
})
