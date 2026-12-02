/**
 * 路径白名单校验（受控端共享）：把用户给出的绝对路径约束在 allowedRoots 内。
 *
 * 安全要点：
 * - 只接受绝对路径；
 * - 已存在路径用 realpath 解析，借此识别符号链接逃逸；
 * - 目录边界按分隔符比较，避免 /a/bc 命中根 /a/b；
 * - 文件能力采用「空白名单即拒绝」，指向不存在的父目录时拒绝（避免 mkdir 越界）。
 *
 * 语义与 src/adapter.js 的会话创建校验一致，差别只在 denyWhenEmpty。
 */
import { existsSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'

function compareKey(value) {
  const normalized = String(value).replace(/\\/gu, '/').replace(/\/+$/u, '')
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

/** 把配置里的根目录归一化（存在则取 realpath，否则取绝对路径）。 */
export function normalizeRoots(roots) {
  if (!Array.isArray(roots)) return []
  return roots
    .map((root) => String(root ?? '').trim())
    .filter(Boolean)
    .map((root) => {
      const absolute = isAbsolute(root) ? root : resolve(root)
      try {
        return realpathSync(absolute)
      } catch {
        return absolute
      }
    })
}

/** 判断 target 是否位于某个根目录内（按目录边界比较）。 */
export function isInsideRoots(target, roots) {
  const candidate = compareKey(target)
  return roots.some((root) => {
    const base = compareKey(root)
    if (!base) return false
    return candidate === base || candidate.startsWith(`${base}/`)
  })
}

/**
 * 解析并校验路径。
 * @param {string} target 绝对路径
 * @param {string[]} roots normalizeRoots() 的结果
 * @param {{denyWhenEmpty?: boolean, allowMissing?: boolean}} options
 * @returns {string} 规范化后的绝对路径（供 fs 使用）
 */
export function resolvePathInRoots(target, roots, options = {}) {
  const { denyWhenEmpty = true, allowMissing = false } = options
  const requested = String(target ?? '').trim()
  if (!requested) {
    throw Object.assign(new Error('path is required'), { code: 'bad_request' })
  }
  if (!isAbsolute(requested)) {
    throw Object.assign(new Error('path must be an absolute path'), { code: 'bad_request' })
  }

  const resolved = resolve(requested)
  if (!roots.length) {
    if (denyWhenEmpty) {
      throw Object.assign(new Error('allowedRoots is empty; file access is disabled'), {
        code: 'policy_denied',
      })
    }
    return resolved
  }

  // 1) 先按前缀拒绝根目录之外的路径：不做文件系统探测，避免泄露「外部文件是否存在」。
  if (!isInsideRoots(resolved, roots)) {
    throw Object.assign(new Error(`path is outside allowedRoots: ${requested}`), { code: 'policy_denied' })
  }

  // 2) 已存在则再校验真实路径，识别符号链接逃逸。
  if (existsSync(resolved)) {
    let real = resolved
    try {
      real = realpathSync(resolved)
    } catch {
      real = resolved
    }
    if (!isInsideRoots(real, roots)) {
      throw Object.assign(new Error(`path escapes allowedRoots via symlink: ${requested}`), { code: 'policy_denied' })
    }
    return resolved
  }

  if (!allowMissing) {
    throw Object.assign(new Error(`file or directory not found: ${requested}`), { code: 'not_found' })
  }

  // 3) 新建路径：用父目录的真实路径判断，防止经符号链接目录写入根目录之外。
  const parent = dirname(resolved)
  if (existsSync(parent)) {
    let realParent = parent
    try {
      realParent = realpathSync(parent)
    } catch {
      realParent = parent
    }
    if (!isInsideRoots(join(realParent, basename(resolved)), roots)) {
      throw Object.assign(new Error(`path escapes allowedRoots via symlink: ${requested}`), { code: 'policy_denied' })
    }
  }
  return resolved
}

/** 控制端可见的路径形式（统一斜杠，避免 Windows 反斜杠混用）。 */
export function displayPath(value) {
  return String(value ?? '').replace(/\\/gu, '/')
}

/** 供上层拼接展示用的根目录分隔符常量。 */
export const PATH_SEP = sep
