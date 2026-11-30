import test from 'node:test'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { addCue, readCues, removeCue, findCue, interpolateCue, MAX_CUES, MAX_CUE_PROMPT } from '../lib/cues.mjs'
import { runCue } from '../lib/cues-cli.mjs'

const tmp = () => fsp.mkdtemp(path.join(os.tmpdir(), 'zarvis-cues-'))

test('cues: add, list, project-scoping, findCue, and remove in temp dir', async () => {
  const home = await tmp()
  try {
    const g = await addCue(home, { name: 'Fix CI', prompt: 'Check {pr} on {branch}' })
    assert.equal(g.name, 'Fix CI')
    assert.equal(g.project, '')

    const s = await addCue(home, { name: 'Fix CI', project: 'my-app', role: 'worker', prompt: 'Run {project} tests on {branch}' })
    assert.equal(s.project, 'my-app')
    assert.equal(s.role, 'worker')

    const all = await readCues(home)
    assert.equal(all.length, 2)

    // findCue prefers project-scoped over global
    assert.equal(findCue(all, 'fix ci', 'my-app')?.project, 'my-app')
    assert.equal(findCue(all, 'fix ci', 'other-app')?.project, '')

    // readCues with project filter returns project-scoped first, then global
    const filtered = await readCues(home, { project: 'my-app' })
    assert.equal(filtered.length, 2)
    assert.equal(filtered[0].project, 'my-app')

    const removed = await removeCue(home, 'Fix CI', { project: 'my-app' })
    assert.equal(removed?.project, 'my-app')
    assert.equal((await readCues(home)).length, 1)
  } finally {
    await fsp.rm(home, { recursive: true, force: true })
  }
})

test('cues: validation, 2000-char prompt cap, max 40 cues, and corrupt file resilience', async () => {
  const home = await tmp()
  try {
    await assert.rejects(() => addCue(home, { name: '', prompt: 'hi' }), /name is required/)
    await assert.rejects(() => addCue(home, { name: 'x', prompt: '' }), /prompt is required/)
    await assert.rejects(() => addCue(home, { name: 'x', role: 'admin', prompt: 'hi' }), /worker or manager/)
    await assert.rejects(() => addCue(home, { name: 'x', prompt: 'a'.repeat(MAX_CUE_PROMPT + 1) }), /exceeds 2000/)

    for (let i = 0; i < MAX_CUES; i++) {
      await addCue(home, { name: `Cue ${i}`, prompt: `Prompt ${i}` })
    }
    await assert.rejects(() => addCue(home, { name: 'Cue 40', prompt: 'Overflow' }), /maximum of 40/)

    await fsp.writeFile(path.join(home, 'cues.json'), '{not json')
    assert.deepEqual(await readCues(home), [])
  } finally {
    await fsp.rm(home, { recursive: true, force: true })
  }
})

test('interpolateCue: expands known placeholders, leaves unknown literal, single-pass', () => {
  const out = interpolateCue(
    'Project {project}, branch {branch}, wt {worktree}, init {initiative}, pr {pr}, parent {parent}, note {handoff}, unknown {foo}',
    {
      project: 'zarvis',
      branch: 'fix/31',
      worktree: '/repo/.worktrees/31',
      initiative: 'ISSUE-31',
      pr: 'https://github.com/org/repo/pull/31',
      parent: 'mgr-12345678',
      handoff: 'check {branch} literally',
    },
  )
  assert.equal(
    out,
    'Project zarvis, branch fix/31, wt /repo/.worktrees/31, init ISSUE-31, pr https://github.com/org/repo/pull/31, parent mgr-12345678, note check {branch} literally, unknown {foo}',
  )
})

test('cues CLI: add, list --json, remove', async () => {
  const home = await tmp()
  try {
    const out = []
    const err = []
    assert.equal(await runCue(['add', 'Review PR', '--project', 'zarvis', '--role', 'worker', '--prompt', 'Review {pr}'], { home, log: (s) => out.push(s), err: (s) => err.push(s) }), 0)
    out.length = 0
    assert.equal(await runCue(['list', '--project', 'zarvis', '--json'], { home, log: (s) => out.push(s), err: (s) => err.push(s) }), 0)
    const parsed = JSON.parse(out.join('\n'))
    assert.equal(parsed.cues.length, 1)
    assert.equal(parsed.cues[0].name, 'Review PR')
    assert.equal(await runCue(['remove', 'Review PR', '--project', 'zarvis'], { home, log: (s) => out.push(s), err: (s) => err.push(s) }), 0)
    assert.equal(await runCue(['remove', 'Review PR', '--project', 'zarvis'], { home, log: (s) => out.push(s), err: (s) => err.push(s) }), 1)
  } finally {
    await fsp.rm(home, { recursive: true, force: true })
  }
})
