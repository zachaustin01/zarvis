import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { findAntigravityTitleSync, readAntigravityCwdsSync, MISS_TTL_MS } from '../lib/sessions.mjs'

const ID = '44444444-4444-4444-8444-444444444444'

test('an Antigravity session found on disk has the workspace directory from the summary store', async () => {
  // The store is looked up under the home directory read at import, so the scan runs in its own process.
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'zarvis-agyscan-'))
  try {
    const agy = path.join(home, '.gemini', 'antigravity')
    const logs = path.join(agy, 'brain', ID, '.system_generated', 'logs')
    await fsp.mkdir(logs, { recursive: true })
    await fsp.writeFile(path.join(logs, 'transcript.jsonl'), '{}\n')
    const uri = Buffer.from('file:///work/repo')
    await fsp.writeFile(path.join(agy, 'agyhub_summaries_proto.pb'), Buffer.concat([Buffer.from(`${ID}:`), Buffer.from([uri.length]), uri]))

    const env = { ...process.env, HOME: home, USERPROFILE: home }
    delete env.ANTIGRAVITY_HOME
    const lib = new URL('../lib/sessions.mjs', import.meta.url).href
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', `import { scanAntigravitySessions } from '${lib}'; console.log(JSON.stringify(await scanAntigravitySessions()))`], { env, encoding: 'utf8' })
    assert.deepEqual(JSON.parse(out).map((s) => [s.sessionId, s.cwd]), [[ID, '/work/repo']])
  } finally {
    await fsp.rm(home, { recursive: true, force: true })
  }
})

test('Antigravity title lookups: a miss is not retried for a while, and a changed file is reread', async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'zarvis-agytitle-'))
  const prior = process.env.ANTIGRAVITY_HOME
  process.env.ANTIGRAVITY_HOME = dir
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  try {
    const id = '55555555-5555-4555-8555-555555555555'
    const file = path.join(dir, 'annotations', `${id}.pbtxt`)
    assert.equal(findAntigravityTitleSync(id), '')
    await fsp.mkdir(path.dirname(file), { recursive: true })
    await fsp.writeFile(file, 'title:"First"')
    assert.equal(findAntigravityTitleSync(id), '', 'the miss is remembered')
    t.mock.timers.tick(MISS_TTL_MS)
    assert.equal(findAntigravityTitleSync(id), 'First')
    await fsp.writeFile(file, 'title:"Renamed"')
    assert.equal(findAntigravityTitleSync(id), 'Renamed')
  } finally {
    if (prior === undefined) delete process.env.ANTIGRAVITY_HOME
    else process.env.ANTIGRAVITY_HOME = prior
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

test('Antigravity summary store: read from ANTIGRAVITY_HOME, long and percent-encoded workspace paths included', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'zarvis-agysummary-'))
  const prior = process.env.ANTIGRAVITY_HOME
  process.env.ANTIGRAVITY_HOME = dir
  try {
    const id = '66666666-6666-4666-8666-666666666666'
    const uri = Buffer.from(`file:///work/My%20Projects/${'deep/'.repeat(30)}repo`)
    assert.ok(uri.length > 127, 'needs a two-byte length')
    await fsp.writeFile(path.join(dir, 'agyhub_summaries_proto.pb'), Buffer.concat([Buffer.from(`${id}:`), Buffer.from([(uri.length & 0x7f) | 0x80, uri.length >> 7]), uri]))
    assert.equal(readAntigravityCwdsSync().get(id), `/work/My Projects/${'deep/'.repeat(30)}repo`)
  } finally {
    if (prior === undefined) delete process.env.ANTIGRAVITY_HOME
    else process.env.ANTIGRAVITY_HOME = prior
    await fsp.rm(dir, { recursive: true, force: true })
  }
})
