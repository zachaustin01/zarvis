import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { spawnSync } from 'node:child_process'

const dir = new URL('../scripts/', import.meta.url)

// process.exit() right after writing drops whatever stdout has not flushed yet, so a piped
// `--json` larger than the pipe buffer (64-128 KB) came out cut off. The CLI entry points set
// process.exitCode instead and let Node exit once the output is written.
test('CLI entry points set process.exitCode instead of calling process.exit after their output', () => {
  const scripts = fs.readdirSync(dir).filter((f) => f.endsWith('.mjs') && f !== 'setup.mjs')
  assert.ok(scripts.length >= 10)
  for (const f of scripts) {
    const src = fs.readFileSync(new URL(f, dir), 'utf8')
    assert.doesNotMatch(src, /process\.exit\(await /, `${f} calls process.exit(await ...)`)
  }
})

test('an entry point that sets process.exitCode delivers piped output larger than the pipe buffer in full', () => {
  // The child builds the text itself: Linux refuses a single argument over 128 KB (E2BIG).
  const size = 400 * 1024
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', `process.stdout.write('x'.repeat(${size})); process.exitCode = 3`], { maxBuffer: 1024 * 1024 })
  assert.equal(r.status, 3)
  assert.equal(r.stdout.length, size)
})
