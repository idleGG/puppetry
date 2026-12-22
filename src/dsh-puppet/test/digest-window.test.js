import test from 'node:test'
import assert from 'node:assert/strict'
import { selectDigestWindow } from '../src/remote-agent.js'

const root = (id, updatedAt) => ({ id, origin: 'root', updatedAt })
const sub = (id, updatedAt, parentId) => ({ id, origin: 'subagent', updatedAt, parentId })

test('摘要窗口：子代理会话不占顶层会话名额（DSH 0.3 list() 会返回子代理）', () => {
  const sessions = [
    sub('s1', 9, 'r1'), sub('s2', 8, 'r1'), sub('s3', 7, 'r1'),
    root('r1', 6), root('r2', 5), root('r3', 4),
  ]
  assert.deepEqual(selectDigestWindow(sessions, 3).map((s) => s.id), ['r1', 'r2', 'r3'])
})

test('摘要窗口：保留原顺序、限制数量；缺省 origin 视为顶层，空输入返回空', () => {
  const sessions = [{ id: 'a', updatedAt: 3 }, root('b', 2), root('c', 1), root('d', 0)]
  assert.deepEqual(selectDigestWindow(sessions, 2).map((s) => s.id), ['a', 'b'])
  assert.deepEqual(selectDigestWindow([], 10), [])
  assert.deepEqual(selectDigestWindow(null, 10), [])
})

test('摘要窗口：side 会话同样不占顶层名额', () => {
  const sessions = [{ id: 'side1', origin: 'side', updatedAt: 9 }, root('r1', 8)]
  assert.deepEqual(selectDigestWindow(sessions, 2).map((s) => s.id), ['r1'])
})
