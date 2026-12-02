import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FileService, resolveFileLimits } from '../src/files.js'
import { isInsideRoots, normalizeRoots, resolvePathInRoots } from '../src/paths.js'

function sha256(value) {
  return createHash('sha256').update(value).digest('hex')
}

describe('paths guard', () => {
  let root

  before(() => {
    root = mkdtempSync(join(tmpdir(), 'puppet-paths-'))
    mkdirSync(join(root, 'a'), { recursive: true })
    mkdirSync(join(root, 'bc'), { recursive: true })
  })

  after(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('normalizes configured roots and drops empty entries', () => {
    const roots = normalizeRoots([root, '', '  '])
    assert.equal(roots.length, 1)
    assert.equal(roots[0], root)
  })

  it('matches a root exactly and by directory boundary only', () => {
    const roots = normalizeRoots([join(root, 'a')])
    assert.equal(isInsideRoots(join(root, 'a'), roots), true)
    assert.equal(isInsideRoots(join(root, 'a', 'b'), roots), true)
    assert.equal(isInsideRoots(join(root, 'bc'), roots), false)
  })

  it('rejects relative and empty paths as bad requests', () => {
    assert.throws(() => resolvePathInRoots('a/b', normalizeRoots([root])), /absolute/i)
    assert.throws(() => resolvePathInRoots('', normalizeRoots([root])), /required/i)
  })

  it('rejects paths outside the allowlist', () => {
    const outside = mkdtempSync(join(tmpdir(), 'puppet-outside-'))
    try {
      assert.throws(
        () => resolvePathInRoots(join(outside, 'x.md'), normalizeRoots([root])),
        (error) => error.code === 'policy_denied',
      )
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  })

  it('denies everything when the allowlist is empty unless explicitly allowed', () => {
    assert.throws(
      () => resolvePathInRoots(join(root, 'a'), [], {}),
      (error) => error.code === 'policy_denied',
    )
    assert.equal(resolvePathInRoots(join(root, 'a'), [], { denyWhenEmpty: false }), join(root, 'a'))
  })

  it('reports not_found for missing paths unless allowMissing is set', () => {
    const missing = join(root, 'missing.md')
    assert.throws(
      () => resolvePathInRoots(missing, normalizeRoots([root])),
      (error) => error.code === 'not_found',
    )
    assert.equal(resolvePathInRoots(missing, normalizeRoots([root]), { allowMissing: true }), missing)
  })

  it('blocks symlink escapes when the platform allows creating them', (t) => {
    const link = join(root, 'a', 'escape')
    const outside = mkdtempSync(join(tmpdir(), 'puppet-link-'))
    try {
      writeFileSync(join(outside, 'secret.md'), 'secret')
      try {
        symlinkSync(outside, link)
      } catch {
        t.skip('symlink creation is not permitted on this platform')
        return
      }
      // 文件经链接存在；前缀校验通过，realpath 校验拒绝。
      assert.throws(
        () => resolvePathInRoots(join(link, 'secret.md'), normalizeRoots([root])),
        (error) => error.code === 'policy_denied',
      )
      // 新建路径经链接目录：父目录 realpath 校验拒绝。
      assert.throws(
        () => resolvePathInRoots(join(link, 'new.md'), normalizeRoots([root]), { allowMissing: true }),
        (error) => error.code === 'policy_denied',
      )
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  })
})

describe('file service', () => {
  let root
  let outside
  let service
  let clock

  before(() => {
    root = mkdtempSync(join(tmpdir(), 'puppet-files-'))
    outside = mkdtempSync(join(tmpdir(), 'puppet-files-out-'))
    mkdirSync(join(root, 'docs', 'nested'), { recursive: true })
    writeFileSync(join(root, 'docs', 'readme.md'), '# Title\n\nhello 中文\n')
    writeFileSync(join(root, 'docs', 'binary.bin'), Buffer.from([0x00, 0x01, 0xff, 0xfe]))
    writeFileSync(join(root, 'docs', 'nested', 'deep.md'), 'deep')
    clock = { value: Date.now() }
    service = new FileService({
      config: {
        allowRemoteFiles: true,
        allowedRoots: [root],
        files: { previewBytes: 1024, writeBytes: 2048, chunkBytes: 4096, maxBytes: 8388608, listLimit: 50 },
      },
      now: () => clock.value,
    })
  })

  after(() => {
    rmSync(root, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  })

  it('refuses every operation when file access is disabled', () => {
    const disabled = new FileService({ config: { allowRemoteFiles: false, allowedRoots: [root] } })
    assert.throws(() => disabled.list({ path: root }), (error) => error.code === 'policy_denied')
  })

  it('refuses every operation when allowedRoots is empty', () => {
    const empty = new FileService({ config: { allowRemoteFiles: true, allowedRoots: [] } })
    assert.throws(() => empty.list({ path: root }), (error) => error.code === 'policy_denied')
  })

  it('lists directories first, skipping hidden entries, and honors the limit', () => {
    mkdirSync(join(root, 'zz-dir'))
    writeFileSync(join(root, '.hidden'), 'x')
    const page = service.list({ path: join(root, 'docs') })
    assert.equal(page.entries[0].type, 'dir')
    assert.equal(page.entries[0].name, 'nested')
    assert.deepEqual(page.entries.map((entry) => entry.type), ['dir', 'file', 'file'])
    assert.equal(page.truncated, false)

    const limited = service.list({ path: join(root, 'docs'), limit: 1 })
    assert.equal(limited.entries.length, 1)
    assert.equal(limited.truncated, true)

    const hidden = service.list({ path: root, includeHidden: true })
    assert.ok(hidden.entries.some((entry) => entry.name === '.hidden'))
  })

  it('rejects listing a file path', () => {
    assert.throws(
      () => service.list({ path: join(root, 'docs', 'readme.md') }),
      (error) => error.code === 'not_a_directory',
    )
  })

  it('reads utf-8 text with a whole-file sha256', () => {
    const result = service.read({ path: join(root, 'docs', 'readme.md') })
    assert.equal(result.encoding, 'utf-8')
    assert.match(result.content, /中文/u)
    assert.equal(result.next_offset, null)
    assert.equal(result.truncated, false)
    assert.equal(result.sha256, sha256(readFileSync(join(root, 'docs', 'readme.md'))))
  })

  it('falls back to base64 for binary content', () => {
    const result = service.read({ path: join(root, 'docs', 'binary.bin') })
    assert.equal(result.encoding, 'base64')
    assert.deepEqual(Buffer.from(result.content, 'base64'), Buffer.from([0x00, 0x01, 0xff, 0xfe]))
  })

  it('pages large files through next_offset without splitting utf-8 characters', () => {
    const large = '汉'.repeat(400) // 1200 bytes > readBytes(1024)
    writeFileSync(join(root, 'docs', 'large.txt'), large)
    const first = service.read({ path: join(root, 'docs', 'large.txt') })
    assert.ok(first.next_offset > 0)
    assert.equal(first.truncated, true)
    assert.equal(first.encoding, 'utf-8')
    const second = service.read({ path: join(root, 'docs', 'large.txt'), offset: first.next_offset })
    assert.equal(second.next_offset, null)
    assert.equal(first.content + second.content, large)
  })

  it('rejects directory reads and files above max_bytes', () => {
    assert.throws(
      () => service.read({ path: join(root, 'docs') }),
      (error) => error.code === 'is_a_directory',
    )
    const tiny = new FileService({
      config: { allowRemoteFiles: true, allowedRoots: [root], files: { maxBytes: 65536 } },
    })
    writeFileSync(join(root, 'docs', 'big.md'), Buffer.alloc(70000, 0x61))
    assert.throws(() => tiny.read({ path: join(root, 'docs', 'big.md') }), /max_bytes/)
  })

  it('writes new files atomically and refuses silent overwrite', () => {
    const target = join(root, 'docs', 'new.md')
    const receipt = service.write({ path: target, data: 'hello', overwrite: false })
    assert.equal(receipt.size, 5)
    assert.equal(receipt.sha256, sha256('hello'))
    assert.equal(readFileSync(target, 'utf8'), 'hello')

    assert.throws(
      () => service.write({ path: target, data: 'again' }),
      (error) => error.code === 'file_exists',
    )
    service.write({ path: target, data: 'again', overwrite: true })
    assert.equal(readFileSync(target, 'utf8'), 'again')

    const leftovers = readdirSync(join(root, 'docs')).filter((name) => name.includes('.tmp-'))
    assert.deepEqual(leftovers, [])
  })

  it('enforces the single-write size limit', () => {
    assert.throws(
      () => service.write({ path: join(root, 'docs', 'too-big.md'), data: 'x'.repeat(3000) }),
      (error) => error.code === 'payload_too_large',
    )
  })

  it('creates nested directories and rejects conflicts with files', () => {
    const target = join(root, 'docs', 'made', 'child')
    assert.deepEqual(service.mkdir({ path: target }), { path: target.replace(/\\/gu, '/') })
    assert.ok(readdirSync(join(root, 'docs', 'made')).length >= 1)
    assert.throws(
      () => service.mkdir({ path: join(root, 'docs', 'readme.md') }),
      (error) => error.code === 'file_exists',
    )
  })

  it('uploads in chunks, verifies sha256 and lands atomically', () => {
    const payload = Buffer.alloc(10000, 0x41)
    const target = join(root, 'docs', 'uploaded.bin')
    const begin = service.begin({ path: target, size: payload.length, sha256: sha256(payload) })
    assert.equal(begin.chunk_size, 4096)

    for (let seq = 0; seq * begin.chunk_size < payload.length; seq += 1) {
      const slice = payload.subarray(seq * begin.chunk_size, (seq + 1) * begin.chunk_size)
      const result = service.chunk({ uploadId: begin.upload_id, seq, data: slice.toString('base64') })
      assert.equal(result.next_seq, seq + 1)
    }
    // 重复投递同一块是幂等操作。
    service.chunk({ uploadId: begin.upload_id, seq: 0, data: payload.subarray(0, 4096).toString('base64') })

    const receipt = service.commit({ uploadId: begin.upload_id })
    assert.equal(receipt.size, payload.length)
    assert.deepEqual(readFileSync(target), payload)
    assert.deepEqual(readdirSync(join(root, 'docs')).filter((name) => name.includes('.part-')), [])
  })

  it('rejects incomplete or corrupt uploads without touching the target', () => {
    const target = join(root, 'docs', 'keep.md')
    writeFileSync(target, 'original')
    const payload = Buffer.alloc(6000, 0x42)

    const missing = service.begin({ path: target, size: payload.length, sha256: sha256(payload), overwrite: true })
    service.chunk({ uploadId: missing.upload_id, seq: 0, data: payload.subarray(0, 4096).toString('base64') })
    assert.throws(
      () => service.commit({ uploadId: missing.upload_id }),
      (error) => error.code === 'integrity_mismatch',
    )
    assert.equal(readFileSync(target, 'utf8'), 'original')

    const corrupt = service.begin({ path: target, size: payload.length, sha256: sha256('other'), overwrite: true })
    for (let seq = 0; seq * 4096 < payload.length; seq += 1) {
      service.chunk({
        uploadId: corrupt.upload_id,
        seq,
        data: payload.subarray(seq * 4096, (seq + 1) * 4096).toString('base64'),
      })
    }
    assert.throws(
      () => service.commit({ uploadId: corrupt.upload_id }),
      (error) => error.code === 'integrity_mismatch',
    )
    assert.equal(readFileSync(target, 'utf8'), 'original')
  })

  it('rejects uploads that would overwrite without permission and oversized chunks', () => {
    const target = join(root, 'docs', 'readme.md')
    assert.throws(
      () => service.begin({ path: target, size: 4, sha256: sha256('abcd') }),
      (error) => error.code === 'file_exists',
    )
    const begin = service.begin({ path: join(root, 'docs', 'chunk-limit.bin'), size: 10000, sha256: sha256('x') })
    assert.throws(
      () => service.chunk({ uploadId: begin.upload_id, seq: 0, data: 'A'.repeat(6000) }),
      (error) => error.code === 'payload_too_large',
    )
    assert.throws(
      () => service.chunk({ uploadId: 'up_missing', seq: 0, data: 'AA==' }),
      (error) => error.code === 'upload_not_found',
    )
    service.abort({ uploadId: begin.upload_id })
    assert.throws(
      () => service.commit({ uploadId: begin.upload_id }),
      (error) => error.code === 'upload_not_found',
    )
  })

  it('expires idle upload sessions and cleans their temp files', () => {
    const payload = Buffer.alloc(4096, 0x43)
    const begin = service.begin({ path: join(root, 'docs', 'idle.bin'), size: payload.length, sha256: sha256(payload) })
    assert.ok(readdirSync(join(root, 'docs')).some((name) => name.includes('.part-')))
    clock.value += 11 * 60 * 1000
    service.sweepUploads()
    assert.deepEqual(readdirSync(join(root, 'docs')).filter((name) => name.includes('.part-')), [])
    assert.throws(
      () => service.commit({ uploadId: begin.upload_id }),
      (error) => error.code === 'upload_not_found',
    )
  })

  it('never reaches outside the allowlist for reads or writes', () => {
    const target = join(outside, 'secret.md')
    writeFileSync(target, 'secret')
    assert.throws(() => service.read({ path: target }), (error) => error.code === 'policy_denied')
    assert.throws(
      () => service.write({ path: join(outside, 'new.md'), data: 'x' }),
      (error) => error.code === 'policy_denied',
    )
  })

  it('clamps invalid configured limits to safe defaults or bounds', () => {
    const limits = resolveFileLimits({ files: { previewBytes: 10, writeBytes: 999999, chunkBytes: -1 } })
    assert.equal(limits.previewBytes, 1024)
    assert.equal(limits.writeBytes, 262144)
    assert.equal(limits.chunkBytes, 4096)
    assert.equal(limits.maxBytes, 8388608)
  })
})
