import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { startServer } from './helpers/server.mjs'
import { tmpDir } from './helpers/tmp.mjs'

let server
before(async () => (server = await startServer()))
after(() => server?.stop())

test('server: an oversize POST is answered 413, not cut off', async () => {
  const res = await fetch(`${server.base}/api/rename`, { method: 'POST', headers: { 'content-type': 'application/json', origin: server.base }, body: JSON.stringify({ name: 'x'.repeat(4 * 1024 * 1024) }) })
  assert.equal(res.status, 413)
  assert.deepEqual(await res.json(), { error: 'body too large' })
})

test('server: a port already in use ends with one plain line, not a stack trace', () => {
  const home = tmpDir('zarvis-port-')
  const env = { ...process.env, HOME: home, USERPROFILE: home, ZARVIS_HOME: home, ZARVIS_DESKTOP_SESSIONS: home, ZARVIS_CLI_PROJECTS: home, ZARVIS_PORT: String(server.port), ZARVIS_DRY_OPEN: '1', ZARVIS_COSTS_WARM: '0', ZARVIS_SCM_POLL: '0' }
  const run = spawnSync(process.execPath, [fileURLToPath(new URL('../server.mjs', import.meta.url))], { env, encoding: 'utf8', timeout: 20_000 })
  assert.equal(run.status, 1)
  assert.equal(run.stderr.trim(), `Zarvis: port ${server.port} is already in use. Is Zarvis already running? Set ZARVIS_PORT to use another.`)
})

test('server: pages and API answers refuse to be framed', async () => {
  for (const p of ['/', '/api/tree', '/nope']) {
    const res = await fetch(server.base + p)
    assert.equal(res.headers.get('x-frame-options'), 'DENY', p)
    assert.equal(res.headers.get('content-security-policy'), "frame-ancestors 'none'", p)
  }
})

test('server: a change posted here shows in the tree at once, though the tree is served from the last scan', async () => {
  const id = 'aaaaaaaa-1111-4111-8111-00000000000a'
  const post = (path, body) => fetch(server.base + path, { method: 'POST', headers: { 'content-type': 'application/json', origin: server.base }, body: JSON.stringify(body) })
  assert.equal((await post('/api/classify', { sessionId: id, role: 'manager' })).status, 200)
  const tree = await (await fetch(`${server.base}/api/tree`)).json()
  assert.deepEqual(tree.managers.map((m) => m.sessionId), [id])
  assert.equal((await post('/api/rename', { sessionId: id, name: 'Renamed' })).status, 200)
  assert.equal((await (await fetch(`${server.base}/api/tree`)).json()).managers[0].name, 'Renamed')
})

test('server: a POST whose body is JSON but not an object is a 400, not a 500', async () => {
  for (const body of ['null', '7', '"x"', '[1]', '[]']) {
    const res = await fetch(`${server.base}/api/rename`, { method: 'POST', headers: { 'content-type': 'application/json', origin: server.base }, body })
    assert.equal(res.status, 400, body)
    assert.deepEqual(await res.json(), { error: 'request body must be a JSON object' })
  }
})

test('server: a POST that acts on a session needs a string sessionId, and writes nothing without one', async () => {
  const post = (path, body) => fetch(server.base + path, { method: 'POST', headers: { 'content-type': 'application/json', origin: server.base }, body: JSON.stringify(body) })
  const before = await (await fetch(`${server.base}/api/tree`)).text()
  for (const path of ['/api/open', '/api/open-link', '/api/classify', '/api/rename', '/api/park', '/api/unpark', '/api/done', '/api/ack']) {
    for (const body of [{}, { sessionId: '' }, { sessionId: 7 }, { sessionId: ['a'] }]) {
      const res = await post(path, body)
      assert.equal(res.status, 400, `${path} ${JSON.stringify(body)}`)
      assert.deepEqual(await res.json(), { error: 'sessionId is required' })
    }
  }
  assert.equal(await (await fetch(`${server.base}/api/tree`)).text(), before)
})
