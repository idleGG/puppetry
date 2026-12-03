/**
 * 任务登记表（任务生命周期的 L1 降级实现）。
 *
 * 降级语义：一次远端提交（prompt / 调度 / 触发）= 一个任务；进度只有粗粒度状态
 * `queued → running → done / error / cancelled`，没有逐段进度与产物流水。
 * 状态来源是受控端对会话 running 标志的同步（见 TaskRegistry.sync）。
 *
 * 持久化：`~/.dsh/puppet/tasks.json`，最多保留 MAX_TASKS 条，避免无限增长。
 */
import { randomToken } from './util.js'

export const MAX_TASKS = 50

const STATES = new Set(['queued', 'running', 'done', 'error', 'cancelled'])

function nowIso() {
  return new Date().toISOString()
}

export class TaskRegistry {
  constructor({ store, log, now = () => Date.now() }) {
    this.store = store
    this.log = log
    this.now = now
    this.items = []
    const saved = store.readExtra ? store.readExtra('tasks', null) : null
    if (saved && Array.isArray(saved.tasks)) {
      this.items = saved.tasks.filter((task) => task && task.task_id && STATES.has(task.state)).slice(0, MAX_TASKS)
    }
  }

  persist() {
    if (!this.store.writeExtra) return
    try {
      this.store.writeExtra('tasks', { version: 1, tasks: this.items })
    } catch (error) {
      this.log?.warn?.(`[dsh-puppet] cannot persist tasks: ${error.message}`)
    }
  }

  create({ sessionId, title, kind }) {
    const task = {
      task_id: `tk_${randomToken(10)}`,
      session_id: sessionId,
      title: String(title || '').slice(0, 120),
      kind: kind || 'prompt',
      state: 'queued',
      created_at: nowIso(),
      updated_at: nowIso(),
    }
    this.items.unshift(task)
    if (this.items.length > MAX_TASKS) this.items.length = MAX_TASKS
    this.persist()
    return task
  }

  get(taskId) {
    return this.items.find((task) => task.task_id === taskId) || null
  }

  list(limit = 20) {
    return this.items.slice(0, Math.max(1, Math.min(MAX_TASKS, limit)))
  }

  update(taskId, patch) {
    const task = this.get(taskId)
    if (!task) return null
    Object.assign(task, patch, { updated_at: nowIso() })
    this.persist()
    return task
  }

  markRunning(taskId) {
    return this.update(taskId, { state: 'running', started_at: nowIso() })
  }

  finish(taskId, state = 'done') {
    return this.update(taskId, { state, finished_at: nowIso() })
  }

  cancel(taskId) {
    return this.update(taskId, { state: 'cancelled', finished_at: nowIso() })
  }

  /**
   * 用会话的 running 标志同步任务状态：running 的会话对应任务标 running；
   * 由 running 变 idle 的任务标 done 并返回，供触发器使用。
   * @returns {Array<object>} 本轮刚完成的任务
   */
  sync(sessions) {
    const runningBySession = new Map()
    for (const session of sessions || []) runningBySession.set(session.id, Boolean(session.running))
    const completed = []
    for (const task of this.items) {
      if (!task.session_id) continue
      if (task.state === 'cancelled' || task.state === 'error' || task.state === 'done') continue
      const running = runningBySession.get(task.session_id)
      if (running === undefined) continue // 会话不在窗口内，保持现状
      if (running && task.state !== 'running') {
        task.state = 'running'
        task.started_at = task.started_at || nowIso()
        task.updated_at = nowIso()
      } else if (!running && (task.state === 'running' || task.state === 'queued')) {
        task.state = 'done'
        task.finished_at = nowIso()
        task.updated_at = nowIso()
        completed.push(task)
      }
    }
    if (completed.length > 0) this.persist()
    return completed
  }

  summary(limit = 20) {
    // 摘要只带控制端渲染需要的最小字段，避免撑大会话摘要。
    return this.list(limit).map((task) => ({
      task_id: task.task_id,
      session_id: task.session_id,
      title: task.title,
      kind: task.kind,
      state: task.state,
      created_at: task.created_at,
      updated_at: task.updated_at,
    }))
  }
}
