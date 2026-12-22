import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { startServer } from './helpers/server.mjs'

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
  const server = await startServer()
  try {
    for (const bad of ['//', '//?x=1', '///', '//[']) assert.equal((await get(server.port, bad)).status, 400, bad)
    assert.equal((await get(server.port, '/api/version')).status, 200)
  } finally {
    await server.stop()
  }
})
