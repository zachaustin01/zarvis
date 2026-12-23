import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const scripts = fileURLToPath(new URL('../scripts/', import.meta.url))

test('every CLI answers --help with its usage, exits 0 and writes nothing', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zarvis-help-'))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home, ZARVIS_HOME: path.join(home, '.zarvis') }
  await Promise.all(
    fs.readdirSync(scripts).map(async (script) => {
      const r = await new Promise((resolve) => {
        execFile(process.execPath, [path.join(scripts, script), '--help'], { env, cwd: home }, (err, stdout, stderr) => resolve({ code: err?.code ?? 0, stdout, stderr }))
      })
      assert.equal(r.code, 0, `${script}: ${r.stderr}`)
      assert.match(r.stdout, /^usage: npm run /, script)
      assert.equal(r.stderr, '', script)
    }),
  )
  assert.deepEqual(fs.readdirSync(home), [])
})
