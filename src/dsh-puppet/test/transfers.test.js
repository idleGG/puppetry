import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FileService } from '../src/files.js'
import { TransferManager, openJsonWithKey, sealJsonWithKey } from '../src/transfers.js'
import { b64u } from '../src/util.js'

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

function metaKey() {
  return randomBytes(32)
}

/** 记录调用并回答数据面请求的假 agent。 */
function fakeAgent(chunksByTransfer = {}) {
  const calls = []
  return {
    agentId: 'ag_test',
    calls,
    async request(method, path, body) {
      calls.push({ method, path, body })
      const chunkMatch = /\/v1\/transfers\/([^/]+)\/chunks\?after_seq=(-?\d+)/u.exec(path)
      if (method === 'GET' && chunkMatch) {
        const id = chunkMatch[1]
        const after = Number(chunkMatch[2])
        const all = chunksByTransfer[id] || []
        return {
          transfer_id: id,
          state: 'open',
          total_chunks: all.length,
          chunks: all.filter((chunk) => chunk.seq > after).slice(0, 8),
        }
      }
      return { ok: true }
    },
  }
}

describe('transfer sealing', () => {
  it('round-trips JSON payloads bound to their AAD', () => {
    const key = metaKey()
    const blob = sealJsonWithKey(key, 'transfer|tr_x|0', { seq: 0, data: 'hello' })
    assert.deepEqual(openJsonWithKey(key, 'transfer|tr_x|0', blob), { seq: 0, data: 'hello' })
  })

  it('rejects blobs opened with the wrong context or key', () => {
    const key = metaKey()
    const blob = sealJsonWithKey(key, 'transfer|tr_x|0', { seq: 0 })
    assert.throws(() => openJsonWithKey(key, 'transfer|tr_x|1', blob))
    assert.throws(() => openJsonWithKey(metaKey(), 'transfer|tr_x|0', blob))
    assert.throws(() => openJsonWithKey(key, 'transfer|tr_x|0', b64u(Buffer.alloc(8))))
  })
})

describe('upload transfers (agent consumes)', () => {
  let root
  let target
  let key
  let files
  let store
  let binding
  let payload
  let manager
  let agent
  let transferId

  before(() => {
    root = mkdtempSync(join(tmpdir(), 'puppet-transfer-up-'))
    mkdirSync(join(root, 'docs'), { recursive: true })
    target = join(root, 'docs', 'uploaded.bin')
    payload = randomBytes(9000)
    key = metaKey()
    binding = { binding_id: 'bd_1', controller_id: 'ct_1', meta_key: b64u(key) }
    store = {
      config: {
        allowRemoteFiles: true,
        allowedRoots: [root],
        files: { previewBytes: 4096, writeBytes: 2048, chunkBytes: 4096, maxBytes: 8388608, listLimit: 200 },
      },
      bindingById: (id) => (id === 'bd_1' ? binding : undefined),
      audit: () => {},
    }
    files = new FileService({ config: store.config })
    transferId = 'tr_upload_1'
    files.begin({ path: target, size: payload.length, sha256: sha256(payload), uploadId: transferId })
  })

  after(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('assembles sealed chunks over the data plane and lands the file', async () => {
    const chunkSize = 4096
    const chunks = []
    for (let seq = 0; seq * chunkSize < payload.length; seq += 1) {
      const slice = payload.subarray(seq * chunkSize, (seq + 1) * chunkSize)
      chunks.push({
        seq,
        blob: sealJsonWithKey(key, `transfer|${transferId}|${seq}`, { seq, data: slice.toString('base64') }),
      })
    }
    agent = fakeAgent({ [transferId]: chunks })
    manager = new TransferManager({ agent, files, store, log: { warn: () => {} } })

    await manager.consume([{ id: transferId, binding_id: 'bd_1', direction: 'upload', total_chunks: chunks.length }])

    assert.deepEqual(readFileSync(target), payload)
    const resultCall = agent.calls.find((call) => call.path.endsWith('/result'))
    assert.ok(resultCall, 'agent must report the transfer result')
    assert.equal(resultCall.body.state, 'done')
    const reported = openJsonWithKey(key, `transfer-result|${transferId}`, resultCall.body.result_blob)
    assert.equal(reported.sha256, sha256(payload))
    assert.equal(reported.size, payload.length)
  })

  it('reports an error result instead of writing a corrupt file', async () => {
    const other = join(root, 'docs', 'rejected.bin')
    const victim = randomBytes(4096)
    const id = 'tr_upload_bad'
    files.begin({ path: other, size: victim.length, sha256: sha256(victim), uploadId: id })
    const badAgent = fakeAgent({
      [id]: [{ seq: 0, blob: sealJsonWithKey(key, 'transfer|tr_other|0', { seq: 0, data: 'AAAA' }) }],
    })
    const badManager = new TransferManager({ agent: badAgent, files, store, log: { warn: () => {} } })

    await badManager.consume([{ id, binding_id: 'bd_1', direction: 'upload', total_chunks: 1 }])

    assert.equal(existsSync(other), false, 'target must not be created when a chunk fails')
    const resultCall = badAgent.calls.find((call) => call.path.endsWith('/result'))
    assert.equal(resultCall.body.state, 'error')
    const reported = openJsonWithKey(key, `transfer-result|${id}`, resultCall.body.result_blob)
    assert.equal(reported.ok, false)
  })
})

describe('download transfers (agent produces)', () => {
  let root
  let source
  let key
  let files
  let manager
  let agent
  let store
  let binding

  before(() => {
    root = mkdtempSync(join(tmpdir(), 'puppet-transfer-down-'))
    mkdirSync(join(root, 'docs'), { recursive: true })
    source = join(root, 'docs', 'report.md')
    writeFileSync(source, '# title\n\nhello world\n')
    key = metaKey()
    binding = { binding_id: 'bd_2', controller_id: 'ct_2', meta_key: b64u(key) }
    store = {
      config: {
        allowRemoteFiles: true,
        allowedRoots: [root],
        files: { previewBytes: 4096, writeBytes: 2048, chunkBytes: 4096, maxBytes: 8388608, listLimit: 200 },
      },
      bindingById: () => binding,
      audit: () => {},
    }
    files = new FileService({ config: store.config })
    agent = fakeAgent()
    manager = new TransferManager({ agent, files, store, log: { warn: () => {} } })
  })

  after(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('creates the transfer, seals chunks for the controller and reports done', async () => {
    const receipt = await manager.produceDownload({ binding, path: source })
    assert.equal(receipt.size, readFileSync(source).length)
    assert.equal(receipt.sha256, sha256(readFileSync(source)))

    const createCall = agent.calls.find((call) => call.method === 'POST' && call.path === '/v1/transfers')
    assert.ok(createCall, 'must create the transfer')
    assert.equal(createCall.body.direction, 'download')
    assert.equal(createCall.body.transfer_id, receipt.transfer_id)
    assert.equal(createCall.body.total_chunks, receipt.total_chunks)

    const meta = openJsonWithKey(key, `transfer-meta|${receipt.transfer_id}`, createCall.body.meta)
    assert.equal(meta.path, receipt.path ?? source.replace(/\\/gu, '/'))
    assert.equal(meta.total_chunks, receipt.total_chunks)
    assert.equal(meta.sha256, receipt.sha256)

    const putCalls = agent.calls.filter((call) => call.method === 'PUT')
    assert.equal(putCalls.length, receipt.total_chunks)

    // 控制端视角：用 mk 逐块解开并重组，校验 sha256。
    const assembled = Buffer.concat(
      putCalls.map((call) => {
        const seq = Number(call.path.split('/').pop())
        return Buffer.from(openJsonWithKey(key, `transfer|${receipt.transfer_id}|${seq}`, call.body.blob).data, 'base64')
      }),
    )
    assert.equal(sha256(assembled), receipt.sha256)

    const resultCall = agent.calls.find((call) => call.path.endsWith('/result'))
    assert.equal(resultCall.body.state, 'done')
  })

  it('refuses when file access is disabled', async () => {
    const disabledStore = { ...store, config: { ...store.config, allowRemoteFiles: false } }
    const disabledManager = new TransferManager({
      agent,
      files: new FileService({ config: disabledStore.config }),
      store: disabledStore,
      log: { warn: () => {} },
    })
    await assert.rejects(
      () => disabledManager.produceDownload({ binding, path: source }),
      (error) => error.code === 'policy_denied',
    )
  })
})
