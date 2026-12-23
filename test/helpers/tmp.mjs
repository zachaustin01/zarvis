// Temp directories that go away with the test process: `node --test` runs each file in its own.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const made = []
process.on('exit', () => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
})

/** A new empty directory under TMPDIR, removed when this process exits. */
export function tmpDir(prefix = 'zarvis-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  made.push(dir)
  return dir
}
