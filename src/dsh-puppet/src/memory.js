/**
 * 跨会话记忆检索（L1 降级实现）。
 *
 * 没有向量索引、没有持久化倒排：只对「最近一次会话摘要窗口」做大小写不敏感的
 * 子串匹配（n 个会话 × 每会话 m 条消息，默认 10×20）。因此：
 * - 召回范围 = 摘要窗口，更早的历史不可见；
 * - 结果按会话更新时间、再按消息序号排序；
 * - 命中片段 ≤ 240 字符，避免把 64 KiB 结果信封撑满。
 */
const SNIPPET = 240

function snippet(text, query) {
  const source = String(text ?? '').replace(/\s+/gu, ' ').trim()
  const index = source.toLowerCase().indexOf(query.toLowerCase())
  if (index <= 0) return source.slice(0, SNIPPET)
  const start = Math.max(0, index - 40)
  return (start > 0 ? '…' : '') + source.slice(start, start + SNIPPET)
}

/**
 * @param {Array<{session_id:string,title:string,updatedAt:number,role:string,text:string}>} rows
 * @param {string} query
 * @param {number} limit
 */
export function searchMemory(rows, query, limit = 20) {
  const q = String(query ?? '').trim()
  if (q === '') return []
  const matches = []
  for (const row of rows || []) {
    const title = String(row.title ?? '')
    const text = String(row.text ?? '')
    const haystack = `${title}\n${text}`.toLowerCase()
    if (!haystack.includes(q.toLowerCase())) continue
    matches.push({
      session_id: row.session_id,
      title,
      role: row.role,
      updated_at: row.updatedAt ?? null,
      snippet: snippet(text || title, q),
    })
  }
  matches.sort((a, b) => (Number(b.updated_at) || 0) - (Number(a.updated_at) || 0))
  return matches.slice(0, Math.max(1, Math.min(50, limit)))
}
