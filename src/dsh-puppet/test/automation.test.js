import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { TaskRegistry } from '../src/tasks.js'
import { ScheduleStore, TriggerStore, cronMatches, parseCron } from '../src/automation.js'
import { searchMemory } from '../src/memory.js'

function fakeStore(seed = {}) {
  const files = { ...seed }
  return {
    files,
    readExtra: (name, fallback) => (name in files ? JSON.parse(JSON.stringify(files[name])) : fallback),
    writeExtra: (name, value) => {
      files[name] = JSON.parse(JSON.stringify(value))
    },
  }
}

describe('cron parsing', () => {
  it('matches minute, hour, day, month and weekday', () => {
    const date = new Date(2026, 11, 3, 9, 5) // 2026-12-03 09:05, 周四
    assert.equal(cronMatches('5 9 * * *', date), true)
    assert.equal(cronMatches('5 10 * * *', date), false)
    assert.equal(cronMatches('*/5 * * * *', date), true)
    assert.equal(cronMatches('0,5,10 * * * *', date), true)
    assert.equal(cronMatches('5 9 3 12 4', date), true)
    assert.equal(cronMatches('5 9 3 12 1', date), false)
    assert.equal(cronMatches('5 9 1-5 * *', date), true)
  })

  it('rejects malformed expressions', () => {
    assert.throws(() => parseCron('* * * *'), /5 fields/)
    assert.throws(() => parseCron('61 * * * *'), /out of range/)
    assert.throws(() => parseCron('*/0 * * * *'), /invalid cron step/)
    assert.equal(cronMatches('not-a-cron', new Date()), false)
  })
})

describe('task registry', () => {
  it('creates tasks in queued state and lists newest first', () => {
    const registry = new TaskRegistry({ store: fakeStore(), log: { warn: () => {} } })
    const first = registry.create({ sessionId: 'ses_1', title: 'hello', kind: 'prompt' })
    const second = registry.create({ sessionId: 'ses_2', title: 'later', kind: 'schedule' })
    assert.equal(first.state, 'queued')
    assert.equal(registry.list().length, 2)
    assert.equal(registry.list()[0].task_id, second.task_id)
  })

  it('tracks queued → running → done through session sync', () => {
    const registry = new TaskRegistry({ store: fakeStore(), log: { warn: () => {} } })
    const task = registry.create({ sessionId: 'ses_1', title: 'work', kind: 'prompt' })
    registry.sync([{ id: 'ses_1', running: true }])
    assert.equal(registry.get(task.task_id).state, 'running')
    const completed = registry.sync([{ id: 'ses_1', running: false }])
    assert.equal(completed.length, 1)
    assert.equal(registry.get(task.task_id).state, 'done')
  })

  it('cancels tasks and keeps them out of further transitions', () => {
    const registry = new TaskRegistry({ store: fakeStore(), log: { warn: () => {} } })
    const task = registry.create({ sessionId: 'ses_1', title: 'x', kind: 'prompt' })
    registry.cancel(task.task_id)
    assert.equal(registry.sync([{ id: 'ses_1', running: false }]).length, 0)
    assert.equal(registry.get(task.task_id).state, 'cancelled')
  })

  it('persists tasks and reloads them', () => {
    const store = fakeStore()
    const registry = new TaskRegistry({ store, log: { warn: () => {} } })
    registry.create({ sessionId: 'ses_1', title: 'persisted', kind: 'prompt' })
    const reloaded = new TaskRegistry({ store, log: { warn: () => {} } })
    assert.equal(reloaded.list().length, 1)
    assert.equal(reloaded.list()[0].title, 'persisted')
  })
})

describe('schedules', () => {
  it('creates, validates and removes schedules', () => {
    const store = fakeStore()
    const schedules = new ScheduleStore({ store, run: async () => ({ task_id: 'tk_x' }), log: { warn: () => {} } })
    const item = schedules.create({ cron: '*/5 * * * *', session_id: 'ses_1', text: 'ping' })
    assert.equal(item.enabled, true)
    assert.throws(() => schedules.create({ cron: 'bad', session_id: 's', text: 'x' }), /5 fields/)
    assert.throws(() => schedules.create({ cron: '* * * * *', session_id: 's', text: '  ' }), /text is required/)
    schedules.update({ schedule_id: item.schedule_id, enabled: false })
    assert.equal(schedules.list()[0].enabled, false)
    schedules.remove(item.schedule_id)
    assert.equal(schedules.list().length, 0)
    assert.throws(() => schedules.remove(item.schedule_id), /not found/)
  })

  it('fires at most once per matching minute and skips disabled items', async () => {
    const store = fakeStore()
    const runs = []
    const schedules = new ScheduleStore({
      store,
      run: async (input) => {
        runs.push(input)
        return { task_id: `tk_${runs.length}` }
      },
      log: { warn: () => {} },
    })
    const item = schedules.create({ cron: '* * * * *', session_id: 'ses_1', text: 'tick' })
    const date = new Date(2026, 11, 3, 10, 0, 5)
    assert.deepEqual(await schedules.tick(date), ['tk_1'])
    assert.deepEqual(await schedules.tick(new Date(2026, 11, 3, 10, 0, 45)), [])
    assert.deepEqual(await schedules.tick(new Date(2026, 11, 3, 10, 1, 5)), ['tk_2'])

    schedules.update({ schedule_id: item.schedule_id, enabled: false })
    assert.deepEqual(await schedules.tick(new Date(2026, 11, 3, 10, 2, 5)), [])
    assert.equal(runs.length, 2)
  })

  it('persists schedules across instances', () => {
    const store = fakeStore()
    const first = new ScheduleStore({ store, run: async () => ({ task_id: 't' }), log: { warn: () => {} } })
    first.create({ cron: '0 9 * * *', session_id: 'ses_1', text: 'daily' })
    const second = new ScheduleStore({ store, run: async () => ({ task_id: 't' }), log: { warn: () => {} } })
    assert.equal(second.list().length, 1)
    assert.equal(second.list()[0].cron, '0 9 * * *')
  })
})

describe('triggers', () => {
  it('fires manual triggers and records the run', async () => {
    const store = fakeStore()
    const runs = []
    const triggers = new TriggerStore({
      store,
      run: async (input) => {
        runs.push(input)
        return { task_id: 'tk_fire' }
      },
      log: { warn: () => {} },
    })
    const item = triggers.create({ on: 'manual', session_id: 'ses_1', text: 'go' })
    const result = await triggers.fire(item.trigger_id)
    assert.equal(result.task_id, 'tk_fire')
    assert.equal(runs[0].kind, 'trigger')
    assert.ok(triggers.list()[0].last_fired_at)
  })

  it('chains on task.done but never recurses on trigger tasks', async () => {
    const store = fakeStore()
    const runs = []
    const triggers = new TriggerStore({
      store,
      run: async (input) => {
        runs.push(input)
        return { task_id: `tk_${runs.length}` }
      },
      log: { warn: () => {} },
    })
    triggers.create({ on: 'task.done', session_id: 'ses_1', text: 'after' })
    await triggers.onTaskDone({ task_id: 'tk_a', session_id: 'ses_1', kind: 'prompt' })
    assert.equal(runs.length, 1)
    await triggers.onTaskDone({ task_id: 'tk_b', session_id: 'ses_1', kind: 'trigger' })
    assert.equal(runs.length, 1)
  })

  it('validates trigger definitions', () => {
    const triggers = new TriggerStore({ store: fakeStore(), run: async () => ({}), log: { warn: () => {} } })
    assert.throws(() => triggers.create({ on: 'unknown', session_id: 's', text: 'x' }), /task\.done or manual/)
    assert.throws(() => triggers.create({ on: 'manual', session_id: 's', text: '' }), /invalid text/)
  })
})

describe('cross-session memory search', () => {
  const rows = [
    { session_id: 's1', title: '部署脚本', updatedAt: 200, role: 'user', text: '帮我改一下 Nginx 配置' },
    { session_id: 's1', title: '部署脚本', updatedAt: 200, role: 'assistant', text: '已更新 nginx.conf，监听 443' },
    { session_id: 's2', title: '周报', updatedAt: 100, role: 'user', text: '整理本周进展' },
  ]

  it('matches case-insensitively and returns snippets with recency order', () => {
    const hits = searchMemory(rows, 'NGINX')
    assert.equal(hits.length, 2)
    assert.equal(hits[0].session_id, 's1')
    assert.match(hits[0].snippet, /Nginx|nginx/u)
  })

  it('returns nothing for empty or unmatched queries and clamps the limit', () => {
    assert.deepEqual(searchMemory(rows, '   '), [])
    assert.deepEqual(searchMemory(rows, '不存在的词'), [])
    assert.equal(searchMemory(rows, '进展', 1).length, 1)
  })
})
