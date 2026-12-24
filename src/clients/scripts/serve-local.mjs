// 本地联调：静态托管 un-halt.com（提供 Web 控制端页面）+ 把 /thread/v1/* 反代到
// 本地 Rust thread-server（需以 --base-path /thread 启动）。
//
// 用法：node scripts/serve-local.mjs [--port 8080] [--upstream http://127.0.0.1:8787] [--root ../../un-halt.com]
//
// 浏览器打开 http://127.0.0.1:8080/thread/controller.html
// Android emulator/真机：adb reverse tcp:8080 tcp:8080 后客户端设置里填
//   http://localhost:8080/thread/controller.html
// iOS 模拟器：http://localhost:8080/thread/controller.html
// 鸿蒙：hdc rport tcp:8080 tcp:8080 后同样填 localhost 地址。

import http from 'node:http'
import { createReadStream, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const argv = process.argv.slice(2)
function arg(name, def) {
  const i = argv.indexOf('--' + name)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def
}

const port = Number(arg('port', '8080'))
const upstream = new URL(arg('upstream', 'http://127.0.0.1:8787'))
const siteRoot = path.resolve(here, arg('root', '../../un-halt.com'))

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json',
}

function proxy(req, res) {
  const target = new URL(req.url, upstream)
  const headers = { ...req.headers, host: upstream.host }
  const up = http.request(target, { method: req.method, headers }, (upRes) => {
    res.writeHead(upRes.statusCode || 502, upRes.headers)
    upRes.pipe(res)
  })
  up.on('error', (error) => {
    if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ error: { code: 'upstream_unreachable', message: String(error.message) } }))
  })
  req.pipe(up)
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://localhost')
  const p = url.pathname
  if (p.startsWith('/thread/v1/') || p === '/thread/v1' || p.startsWith('/thread/.well-known/')) {
    proxy(req, res)
    return
  }
  let decoded
  try { decoded = decodeURIComponent(p) } catch { decoded = p }
  if (decoded.endsWith('/')) decoded += 'index.html'
  const file = path.resolve(siteRoot, '.' + decoded)
  if (!(file === siteRoot || file.startsWith(siteRoot + path.sep))) {
    res.writeHead(403, { 'content-type': 'text/plain' })
    res.end('forbidden')
    return
  }
  try {
    const st = statSync(file)
    if (!st.isFile()) throw new Error('not a file')
    res.writeHead(200, {
      'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'cache-control': 'no-store',
    })
    createReadStream(file).pipe(res)
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('not found: ' + decoded)
  }
})

server.listen(port, '127.0.0.1', () => {
  console.log(`static : http://127.0.0.1:${port}/thread/controller.html  (root ${siteRoot})`)
  console.log(`proxy  : /thread/v1/* -> ${upstream.origin}  (start thread-server with --base-path /thread)`)
  console.log('Android/iOS/鸿蒙 本地联调请用 localhost 地址（WebCrypto 需要安全上下文）')
})
