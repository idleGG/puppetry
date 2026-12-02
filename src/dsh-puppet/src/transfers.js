/**
 * 文件数据面客户端（受控端）：/v1/transfers（字段字典 §8.2）。
 *
 * 硬性原则：文件字节不进入邮箱。控制指令只交换元数据；字节走这里：
 * - `upload`（控制端 → 受控端）：心跳只带 transfer 元数据，受控端用 1–2s 短轮询拉块，
 *   逐块解密后交给 FileService 的临时上传会话，最后 commit（校验 sha256 后原子落盘）。
 * - `download`（受控端 → 控制端）：受控端把整文件切成块、逐块加密后 PUT，控制端自行拉取。
 *
 * 加密：块与元数据都用绑定的 `meta_key` 做 ChaCha20-Poly1305 对称加密（mk 为双方共享），
 * AAD 绑定上下文（`transfer|<id>|<seq>`、`transfer-meta|<id>`、`transfer-result|<id>`），
 * 因此不需要 HPKE 计数器，也不会与指令 ctr 空间互相干扰。
 */
import { openSymmetric, sealSymmetric } from './crypto/hpke.js'
import { b64u, randomToken, unb64u } from './util.js'

const CHUNK_FETCH_LIMIT = 8

function aad(text) {
  return Buffer.from(text, 'utf8')
}

/** 用 mk 密封一段 JSON：输出 b64u(nonce(12) || ct)。 */
export function sealJsonWithKey(key, aadText, value) {
  const nonce = Buffer.from(randomToken(12), 'base64url').subarray(0, 12)
  const sealed = sealSymmetric(key, Buffer.from(JSON.stringify(value), 'utf8'), aad(aadText), nonce)
  return b64u(Buffer.concat([sealed.nonce, sealed.ct]))
}

/** 解开 b64u(nonce(12) || ct) 的 JSON。 */
export function openJsonWithKey(key, aadText, blob) {
  const raw = unb64u(String(blob || ''))
  if (raw.length <= 12) throw new Error('sealed blob is too short')
  const plain = openSymmetric(key, raw.subarray(0, 12), raw.subarray(12), aad(aadText))
  return JSON.parse(plain.toString('utf8'))
}

export class TransferManager {
  constructor({ agent, files, store, log }) {
    this.agent = agent
    this.files = files
    this.store = store
    this.log = log
    this.active = new Set()
  }

  keyFor(binding) {
    if (!binding || typeof binding.meta_key !== 'string' || binding.meta_key === '') {
      throw new Error('binding has no meta_key; cannot use the file plane')
    }
    return unb64u(binding.meta_key)
  }

  /**
   * 消费心跳里列出的传输（只处理 upload：受控端是接收方）。
   * @param {Array<{id:string,binding_id:string,direction:string,total_chunks:number}>} list
   */
  async consume(list) {
    for (const item of list || []) {
      if (item.direction !== 'upload') continue
      if (this.active.has(item.id)) continue
      this.active.add(item.id)
      try {
        await this.consumeOne(item)
      } catch (error) {
        this.log.warn(`[dsh-puppet] transfer ${item.id} failed: ${error.message}`)
        await this.reportError(item, error).catch(() => {})
      } finally {
        this.active.delete(item.id)
      }
    }
  }

  async consumeOne(item) {
    const binding = this.store.bindingById(item.binding_id)
    const key = this.keyFor(binding)
    const total = Number(item.total_chunks) || 0
    let cursor = -1
    let idle = 0
    for (;;) {
      const page = await this.agent.request(
        'GET',
        `/v1/transfers/${encodeURIComponent(item.id)}/chunks?after_seq=${cursor}&limit=${CHUNK_FETCH_LIMIT}`,
      )
      const chunks = (page.chunks || [])
      if (chunks.length === 0) {
        // 发送方可能还在上传：已收齐就结束，否则短等一下再取。
        if (total > 0 && cursor >= total - 1) break
        idle += 1
        if (idle > 20) throw Object.assign(new Error('transfer stalled before all chunks arrived'), { code: 'timeout' })
        await new Promise((resolve) => setTimeout(resolve, 1200))
        continue
      }
      idle = 0
      for (const chunk of chunks) {
        const payload = openJsonWithKey(key, `transfer|${item.id}|${chunk.seq}`, chunk.blob)
        this.files.chunk({ uploadId: item.id, seq: chunk.seq, data: payload.data })
        cursor = Math.max(cursor, Number(chunk.seq))
      }
      if (total > 0 && cursor >= total - 1) break
    }

    // commit：校验总字节数与 sha256，成功后原子替换目标文件。
    const receipt = this.files.commit({ uploadId: item.id })
    const resultBlob = sealJsonWithKey(key, `transfer-result|${item.id}`, {
      ok: true,
      path: receipt.path,
      size: receipt.size,
      sha256: receipt.sha256,
    })
    await this.agent.request('POST', `/v1/transfers/${encodeURIComponent(item.id)}/result`, {
      state: 'done',
      result_blob: resultBlob,
    })
    this.store.audit('file-upload-complete', { transferId: item.id, path: receipt.path, bytes: receipt.size })
  }

  async reportError(item, error) {
    const binding = this.store.bindingById(item.binding_id)
    const key = this.keyFor(binding)
    const resultBlob = sealJsonWithKey(key, `transfer-result|${item.id}`, {
      ok: false,
      code: error?.code ?? 'internal',
      message: error instanceof Error ? error.message : String(error),
    })
    await this.agent.request('POST', `/v1/transfers/${encodeURIComponent(item.id)}/result`, {
      state: 'error',
      result_blob: resultBlob,
    })
  }

  /**
   * 生成一个 download 传输：读整文件 → 建传输 → 逐块加密 PUT → 提交 done。
   * @returns {{transfer_id:string,size:number,sha256:string,total_chunks:number,chunk_size:number}}
   */
  async produceDownload({ binding, path }) {
    if (this.store.config.allowRemoteFiles === false) {
      throw Object.assign(new Error('remote file access is disabled'), { code: 'policy_denied' })
    }
    const key = this.keyFor(binding)
    const info = this.files.readAll({ path })
    const chunkSize = this.files.limits.chunkBytes
    const total = Math.max(1, Math.ceil(info.size / chunkSize))
    const transferId = `tr_${randomToken(12)}`

    const meta = sealJsonWithKey(key, `transfer-meta|${transferId}`, {
      path: info.path,
      size: info.size,
      sha256: info.sha256,
      chunk_size: chunkSize,
      total_chunks: total,
    })
    await this.agent.request('POST', '/v1/transfers', {
      transfer_id: transferId,
      agent_id: this.agent.agentId,
      binding_id: binding.binding_id,
      direction: 'download',
      meta,
      total_chunks: total,
      chunk_size: chunkSize,
    })

    for (let seq = 0; seq < total; seq += 1) {
      const slice = info.buffer.subarray(seq * chunkSize, (seq + 1) * chunkSize)
      const blob = sealJsonWithKey(key, `transfer|${transferId}|${seq}`, {
        seq,
        data: slice.toString('base64'),
      })
      await this.agent.request('PUT', `/v1/transfers/${encodeURIComponent(transferId)}/chunks/${seq}`, { blob })
    }

    const resultBlob = sealJsonWithKey(key, `transfer-result|${transferId}`, {
      ok: true,
      path: info.path,
      size: info.size,
      sha256: info.sha256,
    })
    await this.agent.request('POST', `/v1/transfers/${encodeURIComponent(transferId)}/result`, {
      state: 'done',
      result_blob: resultBlob,
    })
    this.store.audit('file-download-produced', { transferId, path: info.path, bytes: info.size })

    return {
      transfer_id: transferId,
      size: info.size,
      sha256: info.sha256,
      total_chunks: total,
      chunk_size: chunkSize,
    }
  }
}
