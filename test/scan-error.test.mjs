import { test } from 'node:test'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { startServer } from './helpers/server.mjs'
import { tmpDir } from './helpers/tmp.mjs'

test('a failing scan reaches /api/queue and /api/tree, is logged once, and clears when it works again', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
  const desktop = tmpDir('zarvis-scanerr-')
  await fsp.chmod(desktop, 0o000)
  let log = ''
  const server = await startServer({ ZARVIS_DESKTOP_SESSIONS: desktop }, { onStderr: (d) => (log += d) })
  const get = async (route) => (await fetch(server.base + route)).json()
  try {
    const queue = await get('/api/queue')
    assert.match(queue.scanError, /EACCES.*scandir/)
    assert.deepEqual(queue.queue, [])
    await get('/api/queue')
    await new Promise((r) => setTimeout(r, 2200)) // two of the once-a-second scans
    assert.equal(log.match(/scan failed/g).length, 1, log)
    assert.doesNotMatch(log, /roster failed/)

    await fsp.chmod(desktop, 0o755)
    assert.equal((await get('/api/queue')).scanError, undefined)
    assert.equal((await get('/api/tree')).scanError, undefined)
    await fsp.chmod(desktop, 0o000)
    await get('/api/queue')
    const stale = await get('/api/tree')
    assert.match(stale.scanError, /EACCES/)
    assert.ok(Array.isArray(stale.managers), 'the last good tree comes with the reason')
  } finally {
    await fsp.chmod(desktop, 0o755)
    await server.stop()
  }
})
