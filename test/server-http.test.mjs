import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { startServer } from './helpers/server.mjs'

let server
before(async () => (server = await startServer()))
after(() => server?.stop())

test('server: an oversize POST is answered 413, not cut off', async () => {
  const res = await fetch(`${server.base}/api/rename`, { method: 'POST', headers: { 'content-type': 'application/json', origin: server.base }, body: JSON.stringify({ name: 'x'.repeat(4 * 1024 * 1024) }) })
  assert.equal(res.status, 413)
  assert.deepEqual(await res.json(), { error: 'body too large' })
})
