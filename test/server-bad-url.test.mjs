import test from 'node:test'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const SERVER = fileURLToPath(new URL('../server.mjs', import.meta.url))
const tmp = () => fsp.mkdtemp(path.join(os.tmpdir(), 'zarvis-url-'))

// node:http sends the path as given; fetch would normalise it (like curl without --path-as-is).
const get = (port, rawPath) =>
  new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: rawPath, agent: false }, (res) => {
      let body = ''
      res.on('data', (d) => (body += d))
      res.on('end', () => resolve({ status: res.statusCode, body }))
    }).on('error', reject)
  })

test('server: an unparseable request path gets a 400 and the server keeps serving', async () => {
  const home = await tmp()
  const port = 20000 + Math.floor(Math.random() * 20000)
  const p = spawn(process.execPath, [SERVER], {
    env: {
      ...process.env,
      HOME: home,
      ZARVIS_HOME: home,
      ZARVIS_PORT: String(port),
      ZARVIS_DESKTOP_SESSIONS: await tmp(),
      ZARVIS_DRY_OPEN: '1',
      ZARVIS_COSTS_WARM: '0',
      ZARVIS_SCM_POLL: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let err = ''
  p.stderr.on('data', (d) => (err += d))
  try {
    await new Promise((res, rej) => {
      p.stdout.on('data', (d) => /Zarvis →/.test(String(d)) && res())
      p.on('exit', () => rej(new Error(`server exited: ${err}`)))
    })
    for (const bad of ['//', '//?x=1', '///', '//[']) assert.equal((await get(port, bad)).status, 400, bad)
    assert.equal((await get(port, '/api/version')).status, 200)
    assert.equal(p.exitCode, null)
  } finally {
    p.kill()
  }
})
