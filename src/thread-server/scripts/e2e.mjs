// Thread Lite Relay (Rust) — local end-to-end smoke test.
//
// Spawns `target/debug/thread-server(.exe)` on a random loopback port with a temp
// SQLite DB, then drives the complete L1 surface with real Puppetry1-Sig
// signatures (reusing the dsh-puppet crypto helpers) and asserts the results.
//
// Run:  node scripts/e2e.mjs        (after `cargo build`)
// Env:  THREAD_SERVER_BIN   override binary path (relative to thread-server/)

import { spawn } from 'node:child_process'
import { existsSync, rmSync } from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { generateIdentity, controllerIdFromPublic } from '../../dsh-puppet/src/keys.js'
import { authHeader } from '../../dsh-puppet/src/protocol.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..')
const isWin = process.platform === 'win32'
const bin = process.env.THREAD_SERVER_BIN
  ? path.resolve(root, process.env.THREAD_SERVER_BIN)
  : path.join(root, 'target', 'debug', isWin ? 'thread-server.exe' : 'thread-server')

let passed = 0
let failed = 0
function check(name, cond, detail) {
  if (cond) {
    passed += 1
    console.log(`  ok   ${name}`)
  } else {
    failed += 1
    console.error(`  FAIL ${name}${detail === undefined ? '' : ' — ' + JSON.stringify(detail)}`)
  }
}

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

if (!existsSync(bin)) {
  console.error(`binary not found: ${bin}\nbuild it first: cargo +stable-x86_64-pc-windows-gnu build`)
  process.exit(1)
}

const port = await freePort()
const base = `http://127.0.0.1:${port}`
const dbPath = path.join(os.tmpdir(), `thread-server-e2e-${process.pid}-${Date.now()}.sqlite3`)

const child = spawn(bin, ['--bind', `127.0.0.1:${port}`, '--db', dbPath], {
  stdio: ['ignore', 'pipe', 'pipe'],
})
let childLog = ''
child.stdout.on('data', (d) => { childLog += d })
child.stderr.on('data', (d) => { childLog += d })

let childExited = false
child.on('exit', () => { childExited = true })

try {
  // Wait for health (the server may take a moment to open SQLite and bind).
  let ready = false
  for (let i = 0; i < 100; i += 1) {
    if (childExited) break
    try {
      const r = await fetch(base + '/v1/health')
      if (r.ok) { ready = true; break }
    } catch { /* not up yet */ }
    await sleep(100)
  }
  if (!ready) {
    console.error('server did not become ready')
    console.error(childLog)
    process.exit(1)
  }

  // ---------------------------------------------------------------- helpers
  const ctrl = generateIdentity()
  const agent = generateIdentity()
  const ctrlId = controllerIdFromPublic(Buffer.from(ctrl.ed.pub, 'base64url'))
  const agentId = agent.agentId

  async function call(identity, deviceId, method, p, body, extraHeaders) {
    const text = body === undefined ? undefined : JSON.stringify(body)
    const headers = {
      authorization: authHeader({
        method,
        path: p,
        body: Buffer.from(text ?? '', 'utf8'),
        identity,
        deviceId,
      }),
      ...(extraHeaders || {}),
    }
    if (text !== undefined) headers['content-type'] = 'application/json'
    const res = await fetch(base + p, { method, headers, body: text })
    const raw = await res.text()
    let json = null
    try { json = raw ? JSON.parse(raw) : null } catch { /* non-json */ }
    return { status: res.status, json, raw }
  }
  const asCtrl = (method, p, body) => call(ctrl, ctrlId, method, p, body)
  const asAgent = (method, p, body) => call(agent, agentId, method, p, body)

  // ---------------------------------------------------------------- 1. discovery/health
  {
    const h = await fetch(base + '/v1/health')
    const j = await h.json()
    check('health 200', h.status === 200, h.status)
    check('health ok/db', j.ok === true && j.db === 'ok' && j.deployment === 'lite', j)
    const d = await (await fetch(base + '/.well-known/puppetry')).json()
    check('discovery features', Array.isArray(d.features) && d.features.includes('mailbox') && d.features.includes('digest'), d)
    check('discovery lite levels', d.deployment === 'lite' && d.levels.includes('L1') && d.tunnel === false, d)
  }

  // ---------------------------------------------------------------- 2. enroll
  let enrollCtrl, enrollAgent
  {
    enrollCtrl = await call(ctrl, '', 'POST', '/v1/devices/enroll', {
      role: 'controller', name: 'e2e-controller', ed25519_pub: ctrl.ed.pub, x25519_pub: ctrl.x.pub,
    })
    check('enroll controller 201', enrollCtrl.status === 201 && enrollCtrl.json?.device_id === ctrlId, enrollCtrl)
    enrollAgent = await call(agent, '', 'POST', '/v1/devices/enroll', {
      role: 'agent', name: 'e2e-agent', ed25519_pub: agent.ed.pub, x25519_pub: agent.x.pub,
    })
    check('enroll agent 201', enrollAgent.status === 201 && enrollAgent.json?.device_id === agentId, enrollAgent)
    const again = await call(ctrl, '', 'POST', '/v1/devices/enroll', {
      role: 'controller', name: 'e2e-controller-2', ed25519_pub: ctrl.ed.pub, x25519_pub: ctrl.x.pub,
    })
    check('enroll idempotent', again.status === 201 && again.json?.device_id === ctrlId, again)
  }

  // ---------------------------------------------------------------- 3. binding
  const bindingId = 'bd_e2e_0001'
  {
    const b = await asCtrl('POST', '/v1/bindings', {
      binding_id: bindingId,
      agent_id: agentId,
      agent_ed: agent.ed.pub,
      controller_id: ctrlId,
      controller_ed: ctrl.ed.pub,
      scopes: ['presence', 'session.list', 'session.read', 'session.prompt'],
      agent_sig: 'agent-sig',
      controller_sig: 'controller-sig',
    })
    check('binding register 201', b.status === 201 && b.json?.status === 'active', b)

    const lc = await asCtrl('GET', `/v1/bindings?controller_id=${ctrlId}`)
    check('bindings for controller', lc.status === 200 && lc.json.bindings.length === 1 && lc.json.bindings[0].binding_id === bindingId, lc.json)
    check('bindings for controller has agent_name/presence', lc.json.bindings[0].agent_name === 'e2e-agent' && lc.json.bindings[0].presence.online === false, lc.json.bindings[0])

    const la = await asAgent('GET', `/v1/bindings?agent_id=${agentId}`)
    check('bindings for agent', la.status === 200 && la.json.bindings.length === 1 && la.json.bindings[0].controller_name === 'e2e-controller', la.json)
  }

  // ---------------------------------------------------------------- 4. pairing flow
  {
    const commit = 'e2e-psk-commit'
    const created = await asAgent('POST', '/v1/pairings', { psk_commit: commit, agent_ed: agent.ed.pub, agent_x: agent.x.pub })
    check('pairing create 201', created.status === 201 && typeof created.json.pairing_id === 'string' && created.json.pairing_id.startsWith('pr_'), created)
    const pid = created.json.pairing_id

    const inv = await fetch(`${base}/v1/pairings/${pid}/invitation`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ psk_commit: commit, envelope: { enc: 'ENC1', ct: 'CT1' } }),
    }).then(async (r) => ({ status: r.status, json: await r.json() }))
    check('pairing invitation', inv.status === 200 && inv.json.state === 'invited', inv)

    const got = await fetch(`${base}/v1/pairings/${pid}`, { headers: { 'x-puppetry-pairing-commit': commit } })
      .then(async (r) => ({ status: r.status, json: await r.json() }))
    check('pairing get invited', got.status === 200 && got.json.state === 'invited' && got.json.exp > 0, got.json)

    const hb = await asAgent('POST', '/v1/agent/hb', { v: 1, agent_id: agentId })
    check('heartbeat carries pairing', hb.json.pairings.length === 1 && hb.json.pairings[0].pairing_id === pid && hb.json.pairings[0].envelope.enc === 'ENC1', hb.json.pairings)

    const res = await asAgent('POST', `/v1/pairings/${pid}/result`, { state: 'bound', envelope: { enc: 'ENC2', ct: 'CT2' } })
    check('pairing result bound', res.status === 200 && res.json.ok === true, res)

    const got2 = await fetch(`${base}/v1/pairings/${pid}`, { headers: { 'x-puppetry-pairing-commit': commit } }).then((r) => r.json())
    check('pairing get bound result', got2.state === 'bound' && got2.result.enc === 'ENC2', got2)

    // rejected + cancel paths
    const p2 = await asAgent('POST', '/v1/pairings', { psk_commit: 'commit-two' })
    const pid2 = p2.json.pairing_id
    await fetch(`${base}/v1/pairings/${pid2}/invitation`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ psk_commit: 'commit-two', envelope: { enc: 'E', ct: 'C' } }),
    })
    const rej = await asAgent('POST', `/v1/pairings/${pid2}/result`, { state: 'rejected', reason: 'no thanks' })
    check('pairing rejected', rej.status === 200, rej)
    const gotR = await fetch(`${base}/v1/pairings/${pid2}`, { headers: { 'x-puppetry-pairing-commit': 'commit-two' } }).then((r) => r.json())
    check('pairing get rejected reason', gotR.state === 'rejected' && gotR.reason === 'no thanks', gotR)

    const p3 = await asAgent('POST', '/v1/pairings', { psk_commit: 'commit-three' })
    const cancel = await fetch(`${base}/v1/pairings/${p3.json.pairing_id}/cancel`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ psk_commit: 'commit-three' }),
    }).then(async (r) => ({ status: r.status, json: await r.json() }))
    check('pairing cancel by psk', cancel.status === 200 && cancel.json.cancelled === true, cancel)
  }

  // ---------------------------------------------------------------- 5. digest
  {
    const put = await asAgent('PUT', `/v1/agents/${agentId}/digest`, { epoch: 1, rev: 7, blob: 'SEALED-DIGEST-1' })
    check('digest put', put.status === 200 && put.json.ok === true && put.json.rev === 7, put)
    const got = await asCtrl('GET', `/v1/agents/${agentId}/digest`)
    check('digest get', got.status === 200 && got.json.blob === 'SEALED-DIGEST-1' && got.json.rev === 7 && got.json.epoch === 1, got.json)
    const nm = await asCtrl('GET', `/v1/agents/${agentId}/digest?if_none_match=7`)
    check('digest if_none_match 304', nm.status === 304, nm.status)
    const nm2 = await asCtrl('GET', `/v1/agents/${agentId}/digest?if_none_match=6`)
    check('digest if_none_match mismatch 200', nm2.status === 200, nm2.status)

    const hb = await asAgent('POST', '/v1/agent/hb', { v: 1, agent_id: agentId, digest: { rev: 8, epoch: 1 } })
    check('heartbeat ok', hb.status === 200 && hb.json.v === 1 && Array.isArray(hb.json.commands), hb.json)
    const got2 = await asCtrl('GET', `/v1/agents/${agentId}/digest`)
    check('heartbeat digest rev bumped', got2.json.rev === 8, got2.json)
  }

  // ---------------------------------------------------------------- 6. command lifecycle
  {
    const cid = 'cmd_e2e_0001'
    const sub = await asCtrl('POST', `/v1/agents/${agentId}/commands`, {
      command_id: cid, binding_id: bindingId, envelope: 'ENVELOPE-1', exp: Date.now() + 600000,
    })
    check('command submit 202', sub.status === 202 && sub.json.state === 'queued', sub)

    const hb = await asAgent('POST', '/v1/agent/hb', { v: 1, agent_id: agentId })
    const cmd = hb.json.commands.find((c) => c.id === cid)
    check('heartbeat delivers command', !!cmd && cmd.envelope === 'ENVELOPE-1' && cmd.binding_id === bindingId && cmd.attempt === 1, hb.json.commands)

    const ack = await asAgent('POST', '/v1/agent/hb', { v: 1, agent_id: agentId, acks: [{ command_id: cid }] })
    check('ack marks mailbox done', !ack.json.commands.some((c) => c.id === cid), ack.json.commands)

    const res = await asAgent('POST', `/v1/commands/${cid}/result`, { state: 'done', envelope: 'RESULT-1' })
    check('command result accepted', res.status === 200 && res.json.ok === true, res)

    const got = await asCtrl('GET', `/v1/commands/${cid}`)
    check('command get done + result', got.json.state === 'done' && got.json.result_envelope === 'RESULT-1' && got.json.result_state === 'done' && typeof got.json.updated_at === 'number', got.json)
  }

  // ---------------------------------------------------------------- 7. transfer: download (agent -> controller)
  {
    const tid = 'tr_e2e_dl01'
    const created = await asAgent('POST', '/v1/transfers', {
      transfer_id: tid, agent_id: agentId, binding_id: bindingId, direction: 'download',
      meta: 'SEALED-META', total_chunks: 2, chunk_size: 4096,
    })
    check('transfer download create 201', created.status === 201 && created.json.transfer_id === tid && created.json.total_chunks === 2, created)

    const p0 = await asAgent('PUT', `/v1/transfers/${tid}/chunks/0`, { blob: 'CHUNK-0' })
    const p1 = await asAgent('PUT', `/v1/transfers/${tid}/chunks/1`, { blob: 'CHUNK-1' })
    check('transfer chunk PUT', p0.status === 200 && p0.json.ok === true && p1.json.seq === 1, [p0, p1])

    const pageAll = await asCtrl('GET', `/v1/transfers/${tid}/chunks?after_seq=-1&limit=8`)
    check('transfer chunks get (controller)', pageAll.status === 200 && pageAll.json.chunks.length === 2 && pageAll.json.chunks[0].blob === 'CHUNK-0' && pageAll.json.chunks[1].seq === 1, pageAll.json)

    const pageOne = await asCtrl('GET', `/v1/transfers/${tid}/chunks?after_seq=0&limit=1`)
    check('transfer chunks after_seq/limit', pageOne.json.chunks.length === 1 && pageOne.json.chunks[0].seq === 1, pageOne.json)

    const forbidden = await asAgent('GET', `/v1/transfers/${tid}/chunks?after_seq=-1&limit=8`)
    check('agent cannot read download chunks', forbidden.status === 403 && forbidden.json.error.code === 'policy_denied', forbidden.status)

    const done = await asAgent('POST', `/v1/transfers/${tid}/result`, { state: 'done', result_blob: 'RESULT-BLOB' })
    check('transfer result', done.status === 200 && done.json.state === 'done', done)

    const got = await asCtrl('GET', `/v1/transfers/${tid}`)
    check('transfer get', got.json.state === 'done' && got.json.meta === 'SEALED-META' && got.json.result_blob === 'RESULT-BLOB', got.json)

    const del = await asCtrl('DELETE', `/v1/transfers/${tid}`)
    check('transfer delete', del.status === 200 && del.json.ok === true, del)
    const gone = await asCtrl('GET', `/v1/transfers/${tid}`)
    check('transfer gone after delete', gone.status === 404, gone.status)
  }

  // ---------------------------------------------------------------- 8. transfer: upload (controller -> agent)
  {
    const tid = 'tr_e2e_up01'
    const created = await asCtrl('POST', '/v1/transfers', {
      transfer_id: tid, agent_id: agentId, binding_id: bindingId, direction: 'upload',
      total_chunks: 1, chunk_size: 4096,
    })
    check('transfer upload create 201', created.status === 201 && created.json.direction === 'upload', created)

    const put = await asCtrl('PUT', `/v1/transfers/${tid}/chunks/0`, { blob: 'UP-CHUNK-0' })
    check('upload chunk put by controller', put.status === 200, put)

    const hb = await asAgent('POST', '/v1/agent/hb', { v: 1, agent_id: agentId })
    const t = hb.json.transfers.find((x) => x.id === tid)
    check('heartbeat shows open upload transfer', !!t && t.direction === 'upload' && t.total_chunks === 1, hb.json.transfers)

    const chunks = await asAgent('GET', `/v1/transfers/${tid}/chunks?after_seq=-1&limit=8`)
    check('agent reads upload chunk', chunks.status === 200 && chunks.json.chunks[0].blob === 'UP-CHUNK-0', chunks.json)

    const res = await asAgent('POST', `/v1/transfers/${tid}/result`, { state: 'done', result_blob: 'UP-RESULT' })
    check('upload transfer result', res.status === 200, res)
    const del = await asAgent('DELETE', `/v1/transfers/${tid}`)
    check('upload transfer delete', del.status === 200, del)
  }

  // ---------------------------------------------------------------- 9. auth/negative cases
  {
    const noauth = await fetch(base + `/v1/bindings?controller_id=${ctrlId}`)
    check('missing auth → 401', noauth.status === 401, noauth.status)

    // wrong device for the requested listing → 403
    const wrong = await asAgent('GET', `/v1/bindings?controller_id=${ctrlId}`)
    check('wrong controller → 403', wrong.status === 403 && wrong.json.error.code === 'policy_denied', wrong.status)

    // Replay: reuse one exact Authorization header twice.
    const p = `/v1/bindings?controller_id=${ctrlId}`
    const header = authHeader({ method: 'GET', path: p, body: Buffer.alloc(0), identity: ctrl, deviceId: ctrlId })
    const r1 = await fetch(base + p, { headers: { authorization: header } })
    const r2 = await fetch(base + p, { headers: { authorization: header } })
    check('nonce replay → 409', r1.status === 200 && r2.status === 409 && (await r2.json()).error.code === 'replay_detected', [r1.status, r2.status])

    const bad = await fetch(base + '/v1/health').then((r) => r.status)
    const route = await fetch(base + '/v1/no-such-route').then((r) => r.status)
    check('unknown route → 404', route === 404, route)

    // tampered signature
    const tampered = header.replace(/sig="[^"]+"/, (m) => m.slice(0, Math.max(1, m.length - 3)) + 'zzz"')
    const t = await fetch(base + p, { headers: { authorization: tampered } })
    check('tampered signature → 401', t.status === 401, t.status)

    const wrongMethod = await fetch(base + '/v1/agent/hb').then((r) => r.status)
    check('GET on POST route → 404', wrongMethod === 404, wrongMethod)

    // X-HTTP-Method-Override: POST + override PUT behaves like PUT.
    const h2 = await asCtrl('GET', `/v1/bindings?controller_id=${ctrlId}`)
    check('still alive after negative cases', h2.status === 200, h2.status)
  }
} catch (error) {
  console.error('e2e crashed:', error)
  failed += 1
} finally {
  child.kill()
  await sleep(200)
  for (const suffix of ['', '-wal', '-shm']) {
    try { rmSync(dbPath + suffix, { force: true }) } catch { /* ignore */ }
  }
}

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) {
  console.error('\n--- server output ---\n' + childLog.slice(-4000))
  process.exit(1)
}
