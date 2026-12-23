import { test } from 'node:test'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { transcriptMeta } from '../lib/sessions.mjs'

test('transcriptMeta is cached by mtime and size: an unchanged transcript is not reread, a changed one is', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'zarvis-meta-'))
  try {
    const file = path.join(dir, 't.jsonl')
    const at = new Date('2026-01-01T00:00:00Z')
    const write = async (title) => {
      await fsp.writeFile(file, JSON.stringify({ type: 'user', cwd: '/r', message: { content: title } }) + '\n')
      await fsp.utimes(file, at, at)
    }
    await write('first')
    assert.equal((await transcriptMeta(file)).title, 'first')
    await write('other') // same size, same mtime
    assert.equal((await transcriptMeta(file)).title, 'first')
    await write('a longer title')
    assert.equal((await transcriptMeta(file)).title, 'a longer title')
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
})
