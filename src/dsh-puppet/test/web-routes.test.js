import test from 'node:test'
import assert from 'node:assert/strict'
import { registerRoutes } from '../src/web.js'

test('setup 路由显式声明 anonymous（DSH 0.3 起 WebRoute.auth 默认 required 会 401）', () => {
  const routes = []
  const ctx = { webServer: { register: (route) => { routes.push(route); return () => {} } } }
  const dispose = registerRoutes({ ctx, store: {}, agent: {}, wake: {}, log: {}, applyWakeMode: () => {} })
  assert.equal(typeof dispose, 'function')
  assert.equal(routes.length, 1)
  assert.equal(routes[0].kind, 'prefix')
  assert.equal(routes[0].path, '/puppet')
  assert.equal(routes[0].auth, 'anonymous')
  assert.equal(typeof routes[0].handler, 'function')
})
