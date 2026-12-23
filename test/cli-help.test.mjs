import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { tmpDir } from './helpers/tmp.mjs'

const scripts = fileURLToPath(new URL('../scripts/', import.meta.url))

test('every CLI answers --help with its usage, exits 0 and writes nothing', async (t) => {
  const home = tmpDir('zarvis-help-')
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
