import { test } from 'node:test'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { scanDesktopRecords } from '../lib/sessions.mjs'

test('a sessions folder that cannot be read is an error, a missing one is just empty', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'zarvis-unreadable-'))
  const org = path.join(root, 'account', 'org')
  try {
    assert.deepEqual((await scanDesktopRecords(path.join(root, 'nope'))).records, [])
    await fsp.mkdir(org, { recursive: true })
    for (const dir of [org, root]) {
      await fsp.chmod(dir, 0o000)
      await assert.rejects(scanDesktopRecords(root), { code: 'EACCES' })
      await fsp.chmod(dir, 0o755)
    }
  } finally {
    await fsp.chmod(root, 0o755)
    await fsp.chmod(org, 0o755).catch(() => {})
    await fsp.rm(root, { recursive: true, force: true })
  }
})
