/**
 * 调度与触发器（L1 降级实现）。
 *
 * - 调度：受控端本地 5 段 cron（分 时 日 月 周），最小粒度 1 分钟，精度取决于心跳
 *   tick（默认 30s，最多晚 30s 触发）；不做「错过补跑」，PC 睡眠期间的调度会跳过，
 *   仅在 UI 标注 last_run。
 * - 触发器：`task.done`（任务完成后链式执行）与 `manual`（控制端手动 fire）；
 *   为避免递归，`kind='trigger'` 的任务不再触发 `task.done`。
 *
 * 持久化：`~/.dsh/puppet/schedules.json`、`triggers.json`。
 */
import { randomToken } from './util.js'

const FIELD_RANGES = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 7],
]

const MAX_ITEMS = 30
const MAX_TEXT = 4000

function cronError(message) {
  return Object.assign(new Error(message), { code: 'bad_request' })
}

function parseFieldToken(token, [min, max]) {
  const values = new Set()
  for (const part of String(token).split(',')) {
    if (part === '') throw cronError('empty cron field segment')
    let rangePart = part
    let step = 1
    const slash = part.split('/')
    if (slash.length === 2) {
      rangePart = slash[0]
      step = Number(slash[1])
      if (!Number.isInteger(step) || step <= 0) throw cronError(`invalid cron step: ${part}`)
    } else if (slash.length > 2) {
      throw cronError(`invalid cron field: ${part}`)
    }
    let from
    let to
    if (rangePart === '*') {
      from = min
      to = max
    } else if (/^\d+-\d+$/u.test(rangePart)) {
      const [a, b] = rangePart.split('-').map(Number)
      from = Math.min(a, b)
      to = Math.max(a, b)
    } else if (/^\d+$/u.test(rangePart)) {
      from = Number(rangePart)
      to = Number(rangePart)
    } else {
      throw cronError(`invalid cron field: ${part}`)
    }
    if (from < min || to > max || from > to) throw cronError(`cron field out of range: ${part}`)
    for (let value = from; value <= to; value += step) values.add(value)
  }
  return values
}

/** 解析 5 段 cron，返回 [minSet, hourSet, domSet, monthSet, dowSet]。 */
export function parseCron(expr) {
  const parts = String(expr ?? '').trim().split(/\s+/u)
  if (parts.length !== 5) throw cronError('cron must have 5 fields: minute hour day month weekday')
  return parts.map((part, index) => parseFieldToken(part, FIELD_RANGES[index]))
}

/** 判断 cron 是否匹配给定时刻（本地时间，周 0=周日）。 */
export function cronMatches(expr, date = new Date()) {
  let fields
  try {
    fields = parseCron(expr)
  } catch {
    return false
  }
  const [minute, hour, dom, month, dow] = fields
  return minute.has(date.getMinutes())
    && hour.has(date.getHours())
    && dom.has(date.getDate())
    && month.has(date.getMonth() + 1)
    && dow.has(date.getDay())
}

function minuteKey(date) {
  const pad = (value) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function loadList(store, name, key) {
  const saved = store.readExtra ? store.readExtra(name, null) : null
  return saved && Array.isArray(saved[key]) ? saved[key].slice(0, MAX_ITEMS) : []
}

function persistList(store, name, key, items, log) {
  if (!store.writeExtra) return
  try {
    store.writeExtra(name, { version: 1, [key]: items })
  } catch (error) {
    log?.warn?.(`[dsh-puppet] cannot persist ${name}: ${error.message}`)
  }
}

export class ScheduleStore {
  constructor({ store, run, log, now = () => new Date() }) {
    this.store = store
    this.run = run
    this.log = log
    this.now = now
    this.items = loadList(store, 'schedules', 'schedules')
  }

  list() {
    return this.items.map((item) => ({ ...item }))
  }

  create(input = {}) {
    const cron = String(input.cron ?? '').trim()
    parseCron(cron)
    const text = String(input.text ?? '').trim()
    if (text === '') throw Object.assign(new Error('text is required'), { code: 'bad_request' })
    if (text.length > MAX_TEXT) throw Object.assign(new Error('text is too long'), { code: 'bad_request' })
    if (this.items.length >= MAX_ITEMS) throw Object.assign(new Error('too many schedules'), { code: 'bad_request' })
    const item = {
      schedule_id: `sc_${randomToken(10)}`,
      cron,
      session_id: String(input.session_id ?? '').trim(),
      text,
      enabled: input.enabled === false ? false : true,
      created_at: new Date().toISOString(),
      last_run_minute: null,
    }
    this.items.unshift(item)
    persistList(this.store, 'schedules', 'schedules', this.items, this.log)
    return { ...item }
  }

  update(input = {}) {
    const item = this.items.find((entry) => entry.schedule_id === String(input.schedule_id ?? ''))
    if (!item) throw Object.assign(new Error('schedule not found'), { code: 'not_found' })
    if (input.cron !== undefined) {
      parseCron(String(input.cron).trim())
      item.cron = String(input.cron).trim()
    }
    if (input.text !== undefined) {
      const text = String(input.text).trim()
      if (text === '' || text.length > MAX_TEXT) throw Object.assign(new Error('invalid text'), { code: 'bad_request' })
      item.text = text
    }
    if (input.session_id !== undefined) item.session_id = String(input.session_id).trim()
    if (input.enabled !== undefined) item.enabled = Boolean(input.enabled)
    persistList(this.store, 'schedules', 'schedules', this.items, this.log)
    return { ...item }
  }

  remove(scheduleId) {
    const before = this.items.length
    this.items = this.items.filter((item) => item.schedule_id !== String(scheduleId ?? ''))
    if (this.items.length === before) throw Object.assign(new Error('schedule not found'), { code: 'not_found' })
    persistList(this.store, 'schedules', 'schedules', this.items, this.log)
    return { removed: true }
  }

  /** 心跳 tick 调用：返回本轮触发的任务 id 列表。 */
  async tick(date = this.now()) {
    const key = minuteKey(date)
    const fired = []
    for (const item of this.items) {
      if (!item.enabled) continue
      if (item.last_run_minute === key) continue
      if (!cronMatches(item.cron, date)) continue
      item.last_run_minute = key
      try {
        const task = await this.run({ sessionId: item.session_id, text: item.text, kind: 'schedule', title: `cron ${item.cron}` })
        if (task?.task_id) fired.push(task.task_id)
      } catch (error) {
        this.log?.warn?.(`[dsh-puppet] schedule ${item.schedule_id} failed: ${error.message}`)
      }
    }
    if (fired.length > 0) persistList(this.store, 'schedules', 'schedules', this.items, this.log)
    return fired
  }
}

export class TriggerStore {
  constructor({ store, run, log }) {
    this.store = store
    this.run = run
    this.log = log
    this.items = loadList(store, 'triggers', 'triggers')
  }

  list() {
    return this.items.map((item) => ({ ...item }))
  }

  create(input = {}) {
    const on = String(input.on ?? 'manual')
    if (on !== 'task.done' && on !== 'manual') {
      throw Object.assign(new Error('on must be task.done or manual'), { code: 'bad_request' })
    }
    const text = String(input.text ?? '').trim()
    if (text === '' || text.length > MAX_TEXT) {
      throw Object.assign(new Error('invalid text'), { code: 'bad_request' })
    }
    if (this.items.length >= MAX_ITEMS) throw Object.assign(new Error('too many triggers'), { code: 'bad_request' })
    const item = {
      trigger_id: `tg_${randomToken(10)}`,
      on,
      session_id: String(input.session_id ?? '').trim(),
      text,
      enabled: input.enabled === false ? false : true,
      created_at: new Date().toISOString(),
      last_fired_at: null,
    }
    this.items.unshift(item)
    persistList(this.store, 'triggers', 'triggers', this.items, this.log)
    return { ...item }
  }

  remove(triggerId) {
    const before = this.items.length
    this.items = this.items.filter((item) => item.trigger_id !== String(triggerId ?? ''))
    if (this.items.length === before) throw Object.assign(new Error('trigger not found'), { code: 'not_found' })
    persistList(this.store, 'triggers', 'triggers', this.items, this.log)
    return { removed: true }
  }

  async fire(triggerId) {
    const item = this.items.find((entry) => entry.trigger_id === String(triggerId ?? ''))
    if (!item) throw Object.assign(new Error('trigger not found'), { code: 'not_found' })
    item.last_fired_at = new Date().toISOString()
    persistList(this.store, 'triggers', 'triggers', this.items, this.log)
    const task = await this.run({ sessionId: item.session_id, text: item.text, kind: 'trigger', title: `trigger ${item.trigger_id}` })
    return { fired: true, task_id: task?.task_id ?? null }
  }

  /** 任务完成后触发 on='task.done' 的触发器；trigger 任务自身不再触发，避免递归。 */
  async onTaskDone(task) {
    if (!task || task.kind === 'trigger') return []
    const fired = []
    for (const item of this.items) {
      if (!item.enabled || item.on !== 'task.done') continue
      try {
        const next = await this.run({
          sessionId: item.session_id || task.session_id,
          text: item.text,
          kind: 'trigger',
          title: `after ${task.task_id}`,
        })
        item.last_fired_at = new Date().toISOString()
        if (next?.task_id) fired.push(next.task_id)
      } catch (error) {
        this.log?.warn?.(`[dsh-puppet] trigger ${item.trigger_id} failed: ${error.message}`)
      }
    }
    if (fired.length > 0) persistList(this.store, 'triggers', 'triggers', this.items, this.log)
    return fired
  }
}
