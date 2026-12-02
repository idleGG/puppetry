/**
 * 受控端文件能力：白名单根目录内的列举、读取、写入与分块上传。
 *
 * 安全边界（对应 docs/spec/field-dictionary.md §8）：
 * - allowedRoots 为空即拒绝（默认拒绝）；
 * - 所有路径经 resolvePathInRoots 做 realpath 校验，禁止越界与符号链接逃逸；
 * - 单次读/写、单块、整文件四层大小上限；
 * - 写入与提交都先写临时文件，校验 sha256 后再替换目标。
 *
 * 所有方法抛出带 code 的错误，由 remote-agent 的 execute 统一封装成结果信封。
 */
import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { displayPath, normalizeRoots, resolvePathInRoots } from './paths.js'

const DEFAULT_LIMITS = {
  previewBytes: 16384,
  writeBytes: 16384,
  chunkBytes: 49152,
  maxBytes: 8388608,
  listLimit: 200,
}

// 控制目录：默认不列出，避免把 VCS/依赖目录暴露给控制端。
const SKIP_DIRS = new Set(['.git', '.agents', '.ssh', 'node_modules'])

const UPLOAD_IDLE_MS = 10 * 60 * 1000
const SHA_CACHE_MAX = 32

function fail(code, message) {
  return Object.assign(new Error(message), { code })
}

function clampInt(value, min, max, fallback) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, Math.round(number)))
}

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

/** 解析配置里的文件限额（缺省值见 DEFAULT_LIMITS）。 */
export function resolveFileLimits(config) {
  const source = (config && config.files) || {}
  return {
    // previewBytes 为 file.read 的预览窗口；兼容旧配置键 readBytes。
    previewBytes: clampInt(source.previewBytes !== undefined ? source.previewBytes : source.readBytes, 1024, 262144, DEFAULT_LIMITS.previewBytes),
    writeBytes: clampInt(source.writeBytes, 1024, 262144, DEFAULT_LIMITS.writeBytes),
    chunkBytes: clampInt(source.chunkBytes, 4096, 131072, DEFAULT_LIMITS.chunkBytes),
    maxBytes: clampInt(source.maxBytes, 65536, 67108864, DEFAULT_LIMITS.maxBytes),
    listLimit: clampInt(source.listLimit, 20, 500, DEFAULT_LIMITS.listLimit),
  }
}

function decodePayload(data, encoding) {
  const text = typeof data === 'string' ? data : ''
  if (encoding === 'base64') return Buffer.from(text, 'base64')
  return Buffer.from(text, 'utf8')
}

/**
 * 判断窗口是否为可打印 UTF-8；边界截断的多字节字符通过回退最多 3 字节消除。
 * 不可解码（二进制或出现替换字符）时返回 null，由调用方改走 base64。
 */
function decodeUtf8Window(buf, allowTrim) {
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const maxTrim = allowTrim ? Math.min(3, buf.length - 1) : 0
  for (let trim = 0; trim <= maxTrim; trim += 1) {
    const slice = trim === 0 ? buf : buf.subarray(0, buf.length - trim)
    try {
      return { text: decoder.decode(slice), length: slice.length }
    } catch {
      // 末尾是被窗口截断的多字节字符，回退后重试。
    }
  }
  return null
}

export class FileService {
  /**
   * @param {{config?: object, getConfig?: () => object, log?: object, audit?: (action: string, meta?: object) => void}} options
   */
  constructor(options = {}) {
    this.getConfigFn = typeof options.getConfig === 'function' ? options.getConfig : () => options.config || {}
    this.log = options.log
    this.auditFn = typeof options.audit === 'function' ? options.audit : () => {}
    this.uploads = new Map()
    this.shaCache = new Map()
    this.now = typeof options.now === 'function' ? options.now : () => Date.now()
  }

  get config() {
    return this.getConfigFn() || {}
  }

  get limits() {
    return resolveFileLimits(this.config)
  }

  get enabled() {
    return this.config.allowRemoteFiles !== false
  }

  get roots() {
    return normalizeRoots(this.config.allowedRoots)
  }

  assertUsable() {
    if (!this.enabled) throw fail('policy_denied', 'remote file access is disabled on this agent')
    if (this.roots.length === 0) {
      throw fail('policy_denied', 'allowedRoots is empty; configure allowedRoots to enable file access')
    }
  }

  guard(target, options = {}) {
    this.assertUsable()
    return resolvePathInRoots(target, this.roots, { denyWhenEmpty: true, ...options })
  }

  audit(action, meta) {
    try {
      this.auditFn(action, meta)
    } catch {
      // 审计失败不影响主流程。
    }
  }

  /** 目录列举（单层）。 */
  list(input = {}) {
    const target = this.guard(input.path)
    let stat
    try {
      stat = statSync(target)
    } catch {
      throw fail('not_found', `not found: ${input.path}`)
    }
    if (!stat.isDirectory()) throw fail('not_a_directory', `${displayPath(target)} is not a directory`)

    const limit = clampInt(input.limit, 1, 500, this.limits.listLimit)
    const includeHidden = Boolean(input.includeHidden)
    let dirents
    try {
      dirents = readdirSync(target, { withFileTypes: true })
    } catch (error) {
      throw fail('bad_request', `cannot list directory: ${error.message}`)
    }

    const entries = []
    for (const dirent of dirents) {
      const name = dirent.name
      if (!includeHidden && (name.startsWith('.') || SKIP_DIRS.has(name))) continue
      const full = join(target, name)
      let info
      try {
        info = statSync(full)
      } catch {
        continue // 断链/无权限条目直接跳过
      }
      entries.push({
        name,
        path: displayPath(full),
        type: info.isDirectory() ? 'dir' : 'file',
        size: info.isDirectory() ? 0 : info.size,
        mtime: info.mtime.toISOString(),
      })
    }
    entries.sort((a, b) => {
      if (a.type !== b.type) return a.type === 'dir' ? -1 : 1
      return a.name.localeCompare(b.name, 'zh-CN')
    })

    this.audit('file-list', { path: displayPath(target), count: entries.length })
    return {
      path: displayPath(target),
      entries: entries.slice(0, limit),
      truncated: entries.length > limit,
    }
  }

  /** 读取文件窗口（默认 64 KiB，下一页由 next_offset 指示）。 */
  read(input = {}) {
    const target = this.guard(input.path)
    let stat
    try {
      stat = statSync(target)
    } catch {
      throw fail('not_found', `not found: ${input.path}`)
    }
    if (stat.isDirectory()) throw fail('is_a_directory', `${displayPath(target)} is a directory`)

    const limits = this.limits
    if (stat.size > limits.maxBytes) {
      throw fail('payload_too_large', `file exceeds max_bytes (${limits.maxBytes})`)
    }
    const offset = clampInt(input.offset, 0, stat.size, 0)
    const maxBytes = clampInt(input.maxBytes, 1, limits.previewBytes, limits.previewBytes)
    const length = Math.max(0, Math.min(maxBytes, stat.size - offset))

    let buf = Buffer.alloc(length)
    if (length > 0) {
      const fd = openSync(target, 'r')
      try {
        readSync(fd, buf, 0, length, offset)
      } finally {
        closeSync(fd)
      }
    }

    const isLast = offset + length >= stat.size
    const decoded = decodeUtf8Window(buf, !isLast && length > 0)
    let encoding = 'utf-8'
    let content = ''
    let consumed = length
    if (decoded) {
      encoding = 'utf-8'
      content = decoded.text
      consumed = decoded.length
      buf = buf.subarray(0, consumed)
    } else {
      encoding = 'base64'
      content = buf.toString('base64')
    }

    const nextOffset = offset + consumed >= stat.size ? null : offset + consumed
    this.audit('file-read', { path: displayPath(target), offset, bytes: consumed })

    return {
      path: displayPath(target),
      size: stat.size,
      mtime: stat.mtime.toISOString(),
      sha256: this.sha256OfFile(target, stat),
      encoding,
      content,
      next_offset: nextOffset,
      truncated: nextOffset !== null,
    }
  }

  /** 读取整文件（供下载传输使用）；超过 maxBytes 直接拒绝，不截断。 */
  readAll(input = {}) {
    const target = this.guard(input.path)
    let stat
    try {
      stat = statSync(target)
    } catch {
      throw fail('not_found', `not found: ${input.path}`)
    }
    if (stat.isDirectory()) throw fail('is_a_directory', `${displayPath(target)} is a directory`)
    const limits = this.limits
    if (stat.size > limits.maxBytes) {
      throw fail('payload_too_large', `file exceeds max_bytes (${limits.maxBytes})`)
    }
    const buffer = readFileSync(target)
    this.audit('file-download-read', { path: displayPath(target), bytes: buffer.length })
    return {
      path: displayPath(target),
      size: buffer.length,
      mtime: stat.mtime.toISOString(),
      sha256: sha256(buffer),
      buffer,
    }
  }

  /** 单次原子写入（默认上限 16 KiB）。 */
  write(input = {}) {
    const limits = this.limits
    const target = this.guard(input.path, { allowMissing: true })
    const buf = decodePayload(input.data, input.encoding)
    if (buf.length > limits.writeBytes) {
      throw fail('payload_too_large', `write exceeds max_bytes (${limits.writeBytes})`)
    }
    const overwrite = Boolean(input.overwrite)
    if (existsSync(target) && !overwrite) throw fail('file_exists', `${displayPath(target)} already exists`)
    if (!existsSync(dirname(target))) throw fail('not_found', `parent directory does not exist: ${displayPath(dirname(target))}`)

    const digest = sha256(buf)
    this.atomicWrite(target, buf)
    this.audit('file-write', { path: displayPath(target), bytes: buf.length })
    return { path: displayPath(target), size: buf.length, sha256: digest }
  }

  mkdir(input = {}) {
    const target = this.guard(input.path, { allowMissing: true })
    if (existsSync(target)) {
      if (!statSync(target).isDirectory()) throw fail('file_exists', `${displayPath(target)} is a file`)
      return { path: displayPath(target) }
    }
    try {
      mkdirSync(target, { recursive: true })
    } catch (error) {
      throw fail('bad_request', `cannot create directory: ${error.message}`)
    }
    this.audit('file-mkdir', { path: displayPath(target) })
    return { path: displayPath(target) }
  }

  /** 开启分块上传会话。 */
  begin(input = {}) {
    const limits = this.limits
    const target = this.guard(input.path, { allowMissing: true })
    const size = Number(input.size)
    if (!Number.isInteger(size) || size <= 0) throw fail('bad_request', 'size must be a positive integer')
    if (size > limits.maxBytes) throw fail('payload_too_large', `file exceeds max_bytes (${limits.maxBytes})`)
    if (!/^[0-9a-f]{64}$/u.test(String(input.sha256 || ''))) {
      throw fail('bad_request', 'sha256 must be a 64-character lowercase hex digest')
    }
    if (!existsSync(dirname(target))) throw fail('not_found', `parent directory does not exist: ${displayPath(dirname(target))}`)
    const overwrite = Boolean(input.overwrite)
    if (existsSync(target) && !overwrite) throw fail('file_exists', `${displayPath(target)} already exists`)

    this.sweepUploads()
    const requestedId = String(input.uploadId || '').trim()
    const uploadId = requestedId || `up_${randomUUID().replace(/-/gu, '').slice(0, 24)}`
    if (!/^[A-Za-z0-9_-]{8,64}$/u.test(uploadId)) throw fail('bad_request', 'invalid upload id')
    if (this.uploads.has(uploadId)) throw fail('conflict', 'upload id already in progress')
    const tmpPath = join(dirname(target), `.${basename(target)}.part-${uploadId}`)
    const fd = openSync(tmpPath, 'w+')
    const record = {
      id: uploadId,
      target,
      tmpPath,
      fd,
      size,
      sha256: String(input.sha256),
      overwrite,
      chunkBytes: limits.chunkBytes,
      touchedAt: this.now(),
      seen: new Map(),
      covered: 0,
    }
    this.uploads.set(uploadId, record)
    this.audit('file-upload-begin', { path: displayPath(target), bytes: size })
    return {
      upload_id: uploadId,
      chunk_size: limits.chunkBytes,
      expires_at: new Date(this.now() + UPLOAD_IDLE_MS).toISOString(),
    }
  }

  /** 写入第 seq 块；同一 seq 重复投递覆盖，天然幂等。 */
  chunk(input = {}) {
    this.sweepUploads()
    const record = this.uploads.get(String(input.uploadId || input.upload_id || ''))
    if (!record) throw fail('upload_not_found', 'upload session is missing or expired')

    const seq = Number(input.seq)
    if (!Number.isInteger(seq) || seq < 0) throw fail('bad_request', 'seq must be a non-negative integer')

    const buf = decodePayload(input.data, input.encoding ?? 'base64')
    if (buf.length === 0) throw fail('bad_request', 'chunk data must not be empty')
    if (buf.length > record.chunkBytes) throw fail('payload_too_large', `chunk exceeds ${record.chunkBytes} bytes`)

    const offset = seq * record.chunkBytes
    if (offset + buf.length > record.size) {
      throw fail('payload_too_large', 'chunk exceeds declared file size')
    }
    writeSync(record.fd, buf, 0, buf.length, offset)
    if (!record.seen.has(seq)) {
      record.seen.set(seq, buf.length)
      record.covered += buf.length
    } else {
      const previous = record.seen.get(seq)
      record.covered += buf.length - previous
      record.seen.set(seq, buf.length)
    }
    record.touchedAt = this.now()
    return { received: buf.length, next_seq: seq + 1 }
  }

  /** 校验总量与 sha256 后原子落盘。 */
  commit(input = {}) {
    const uploadId = String(input.uploadId || input.upload_id || '')
    const record = this.uploads.get(uploadId)
    if (!record) throw fail('upload_not_found', 'upload session is missing or expired')

    try {
      closeSync(record.fd)
    } catch {
      // 已关闭或写失败，交给后续校验。
    }
    record.fd = -1

    const cleanup = () => {
      this.uploads.delete(uploadId)
      try {
        rmSync(record.tmpPath, { force: true })
      } catch {
        // 临时文件清理失败不改变结果。
      }
    }

    if (record.covered !== record.size) {
      cleanup()
      throw fail('integrity_mismatch', `received ${record.covered} of ${record.size} bytes`)
    }
    let actualSize
    try {
      actualSize = statSync(record.tmpPath).size
    } catch {
      cleanup()
      throw fail('integrity_mismatch', 'temporary upload file is missing')
    }
    if (actualSize !== record.size) {
      cleanup()
      throw fail('integrity_mismatch', `size mismatch: expected ${record.size}, got ${actualSize}`)
    }
    const digest = sha256FileSync(record.tmpPath)
    if (digest !== record.sha256) {
      cleanup()
      throw fail('integrity_mismatch', 'sha256 mismatch')
    }
    if (existsSync(record.target) && !record.overwrite) {
      cleanup()
      throw fail('file_exists', `${displayPath(record.target)} already exists`)
    }
    if (existsSync(record.target)) {
      try {
        rmSync(record.target, { force: true })
      } catch (error) {
        cleanup()
        throw fail('bad_request', `cannot replace target file: ${error.message}`)
      }
    }
    try {
      renameSync(record.tmpPath, record.target)
    } catch (error) {
      cleanup()
      throw fail('bad_request', `cannot finalize upload: ${error.message}`)
    }
    this.uploads.delete(uploadId)
    this.shaCache.delete(displayPath(record.target))
    this.audit('file-upload-commit', { path: displayPath(record.target), bytes: record.size })
    return { path: displayPath(record.target), size: record.size, sha256: digest }
  }

  abort(input = {}) {
    const uploadId = String(input.uploadId || input.upload_id || '')
    const record = this.uploads.get(uploadId)
    if (!record) return { aborted: true }
    if (record.fd >= 0) {
      try {
        closeSync(record.fd)
      } catch {
        // 忽略关闭失败。
      }
    }
    this.uploads.delete(uploadId)
    try {
      rmSync(record.tmpPath, { force: true })
    } catch {
      // 忽略清理失败。
    }
    this.audit('file-upload-abort', { path: displayPath(record.target) })
    return { aborted: true }
  }

  /** 清理超时上传会话（10 分钟无进展）。 */
  sweepUploads() {
    const now = this.now()
    for (const [id, record] of this.uploads) {
      if (now - record.touchedAt < UPLOAD_IDLE_MS) continue
      if (record.fd >= 0) {
        try {
          closeSync(record.fd)
        } catch {
          // 忽略。
        }
      }
      this.uploads.delete(id)
      try {
        rmSync(record.tmpPath, { force: true })
      } catch {
        // 忽略。
      }
    }
  }

  /** 整文件 sha256（按路径 + 大小 + mtime 缓存，避免分页读取时重复计算）。 */
  sha256OfFile(target, stat) {
    const key = `${displayPath(target)}|${stat.size}|${stat.mtimeMs}`
    const cached = this.shaCache.get(key)
    if (cached) return cached
    const digest = sha256FileSync(target)
    if (this.shaCache.size >= SHA_CACHE_MAX) {
      this.shaCache.delete(this.shaCache.keys().next().value)
    }
    this.shaCache.set(key, digest)
    return digest
  }

  /** 临时文件 + rename；overwrite 时先删目标（Windows 不支持覆盖式 rename）。 */
  atomicWrite(target, buf) {
    const tmpPath = join(dirname(target), `.${basename(target)}.tmp-${randomUUID().slice(0, 8)}`)
    const fd = openSync(tmpPath, 'w+')
    try {
      writeSync(fd, buf, 0, buf.length, 0)
    } finally {
      closeSync(fd)
    }
    if (existsSync(target)) {
      try {
        rmSync(target, { force: true })
      } catch (error) {
        rmSync(tmpPath, { force: true })
        throw fail('bad_request', `cannot replace target file: ${error.message}`)
      }
    }
    try {
      renameSync(tmpPath, target)
    } catch (error) {
      rmSync(tmpPath, { force: true })
      throw fail('bad_request', `cannot write target file: ${error.message}`)
    }
    this.shaCache.delete(displayPath(target))
  }
}

function sha256FileSync(path) {
  return sha256(readFileSync(path))
}
