// Claude Code scheduled tasks: each run is recognised from the app's <scheduled-task> envelope, attached to
// its project's live manager, and folded with the task's earlier runs.
import test from 'node:test'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { parseScheduledTask } from '../lib/hook-common.mjs'
import { classify, childrenOf, foldScheduledRuns, NO_ROLE } from '../lib/roles.mjs'
import { roleRegistry, readScheduledRuns } from '../lib/registry.mjs'
import { projectResolver } from '../lib/lookup.mjs'
import { renderMine } from '../lib/roster.mjs'

const HOOK = new URL('../hooks/zarvis-hook.mjs', import.meta.url).pathname
const id = (n) => `${String(n).repeat(8)}-0000-4000-8000-000000000000`
const rec = (n, extra = {}) => ({ sessionId: `local_${id(n)}`, cliSessionId: id(n), title: `S${n}`, cwd: `/r/${n}`, ...extra })
const AUTO = 'This is an automated run of a scheduled task. The user is not present to answer questions.'
const envelope = (name, file, text, attrs = '') => `<scheduled-task name="${name}" file="${file}"${attrs}>\n${AUTO}\n\n${text}\n</scheduled-task>`

test('parseScheduledTask reads only the envelope attributes', () => {
  const st = parseScheduledTask(envelope('daily-board', '/t/daily-board/SKILL.md', 'Check the board', ' run="r-7"'))
  assert.equal(st.task, 'daily-board')
  assert.equal(st.file, '/t/daily-board/SKILL.md')
  assert.equal(st.run, 'r-7')
  assert.equal(parseScheduledTask(`<system-reminder>x</system-reminder>\n${envelope('a', '/t/a/SKILL.md', 'go')}`).task, 'a')
  assert.equal(parseScheduledTask('Check the board'), null)
  assert.equal(parseScheduledTask(`look at this:\n${envelope('a', '/t/a/SKILL.md', 'go')}`), null, 'quoted, not the prompt itself')
  assert.equal(parseScheduledTask(envelope('a', '/t/a/notes.md', 'go')), null)
  assert.equal(parseScheduledTask(`${envelope('a', '/t/a/SKILL.md', 'go')}\nmore`), null)
})

test('the hook records every scheduled run, tagged or not, from the first prompt only', async () => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'zarvis-runs-'))
  try {
    const file = path.join(home, 't', 'daily-board', 'SKILL.md')
    await fsp.mkdir(path.dirname(file), { recursive: true })
    await fsp.writeFile(file, '---\nname: daily-board\n---\n\nCheck the board.\n')
    const run = (mode, sid, prompt) => spawnSync('node', [HOOK, mode], { input: JSON.stringify({ session_id: sid, prompt }), env: { ...process.env, ZARVIS_HOME: home } })
    const read = async (dir, sid) => JSON.parse(await fsp.readFile(path.join(home, dir, `${sid}.json`), 'utf8').catch(() => 'null'))

    run('idle', id(1), '')
    run('start', id(1), envelope('daily-board', file, 'Check the board.'))
    assert.equal((await read('runs', id(1))).task, 'daily-board')
    assert.equal(await read('roles', id(1)), null, 'an untagged run has no role tag')

    run('start', id(2), 'an ordinary first prompt')
    run('start', id(2), envelope('daily-board', file, 'Check the board.'))
    assert.equal(await read('runs', id(2)), null, 'not the first prompt')

    const tagged = path.join(home, 't', 'tagged', 'SKILL.md')
    await fsp.mkdir(path.dirname(tagged), { recursive: true })
    await fsp.writeFile(tagged, `[zarvis: role=worker parent=${id(9)}]\nDo it.`)
    run('start', id(3), envelope('tagged', tagged, `[zarvis: role=worker parent=${id(9)}]\nDo it.`))
    assert.equal((await read('runs', id(3))).task, 'tagged')
    assert.equal((await read('roles', id(3))).parent, id(9))
  } finally {
    await fsp.rm(home, { recursive: true, force: true })
  }
})

test('roleRegistry carries the task onto the role entry; a hand-set role keeps it', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'zarvis-runs-'))
  try {
    await fsp.writeFile(path.join(dir, `${id(1)}.json`), JSON.stringify({ sessionId: id(1), task: 'daily', at: 5 }))
    await fsp.writeFile(path.join(dir, `${id(2)}.json`), JSON.stringify({ sessionId: id(2), task: 'daily', at: 9 }))
    await fsp.writeFile(path.join(dir, `${id(3)}.json`), JSON.stringify({ sessionId: id(4), task: 'misfiled' }))
    await fsp.writeFile(path.join(dir, 'junk.json'), '{')
    assert.deepEqual((await readScheduledRuns(dir)).map((r) => r.sessionId).sort(), [id(1), id(2)])
    const roles = await roleRegistry({ roles: { [id(2)]: { role: NO_ROLE } } }, dir)
    assert.deepEqual(roles[id(1)], { role: '', parent: '', task: 'daily', runAt: 5 })
    assert.deepEqual(roles[id(2)], { role: NO_ROLE, parent: '', task: 'daily', runAt: 9 })
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

test("a scheduled run attaches to its project's live manager unless its own parent is live", () => {
  const projectOf = projectResolver({ [id(7)]: { project: 'zarvis' } })
  const records = [
    rec(1, { cwd: '/r/zarvis', lastActivityAt: 10 }), // older zarvis manager
    rec(2, { cwd: '/r/zarvis', lastActivityAt: 50 }), // the most recently active zarvis manager
    rec(3, { cwd: '/r/other' }), // a manager of another project
    rec(4, { cwd: '/r/zarvis' }), // untagged run
    rec(5, { cwd: '/r/zarvis' }), // tagged run whose fixed parent is gone
    rec(6, { cwd: '/r/zarvis' }), // tagged run whose parent is live
    rec(7, { cwd: '/elsewhere' }), // untagged run in another folder, tagged with the zarvis project
    rec(8, { cwd: '/r/nobody' }), // untagged run with no manager for its project
    rec(9, { cwd: '/r/zarvis' }), // run whose role was cleared by hand
  ]
  const roles = {
    [id(1)]: { role: 'manager' },
    [id(2)]: { role: 'manager' },
    [id(3)]: { role: 'manager' },
    [id(4)]: { role: '', parent: '', task: 'board' },
    [id(5)]: { role: 'worker', parent: 'local_dead0000-0000-4000-8000-000000000000', task: 'board' },
    [id(6)]: { role: 'worker', parent: id(3), task: 'board' },
    [id(7)]: { role: '', parent: '', task: 'board' },
    [id(8)]: { role: '', parent: '', task: 'board' },
    [id(9)]: { role: NO_ROLE, parent: '', task: 'board' },
  }
  const nodes = classify({ records, roles, projectOf })
  assert.deepEqual([nodes.get(id(4)).role, nodes.get(id(4)).source, nodes.get(id(4)).managerId], ['worker', 'schedule', id(2)])
  assert.deepEqual([nodes.get(id(5)).role, nodes.get(id(5)).source, nodes.get(id(5)).managerId], ['worker', 'tag', id(2)])
  assert.equal(nodes.get(id(6)).managerId, id(3), 'a live explicit parent is kept')
  assert.equal(nodes.get(id(7)).managerId, id(2), 'the project tag counts, not just the folder')
  assert.deepEqual([nodes.get(id(8)).role, nodes.get(id(8)).task], ['unclassified', 'board'])
  assert.equal(nodes.get(id(9)).role, 'unclassified')
  assert.equal(nodes.get(id(4)).task, 'board')
  assert.deepEqual(childrenOf(nodes).get(id(2)).map((n) => n.sessionId).sort(), [id(4), id(5), id(7)])
  // Without a resolver (callers that know no projects) nothing is attached by project.
  assert.equal(classify({ records, roles }).get(id(4)).role, 'unclassified')
  // A run record alone, with no session behind it, is not a node.
  assert.equal(classify({ records: [], roles: { [id(4)]: { role: '', task: 'board' } } }).size, 0)
})

test('foldScheduledRuns keeps the newest run of a task and any run that is busy or parked', () => {
  const row = (n, task, runAt, extra = {}) => ({ sessionId: id(n), name: `run ${n}`, link: `claude://x/${n}`, task, runAt, state: 'idle', ...extra })
  const rows = [
    row(1, 'board', 100, { report: { done: 'two threads answered' } }),
    row(2, 'board', 300),
    row(3, 'board', 200, { state: 'blocked' }),
    row(4, 'board', 50, { parked: { reason: 'later' } }),
    row(5, 'other', 10),
    row(6, '', 0),
    row(7, 'board', 250, { state: 'unknown' }),
  ]
  const out = foldScheduledRuns(rows)
  assert.deepEqual(out.map((r) => r.sessionId), [id(2), id(3), id(4), id(5), id(6)])
  assert.deepEqual(out[0].earlierRuns, [
    { sessionId: id(7), name: 'run 7', link: 'claude://x/7', runAt: 250, done: '' },
    { sessionId: id(1), name: 'run 1', link: 'claude://x/1', runAt: 100, done: 'two threads answered' },
  ])
  assert.equal(out[3].earlierRuns, undefined)
})

test('the manager view names the task and lists folded earlier runs', () => {
  const worker = { sessionId: id(2), name: 'Board review', state: 'idle', task: 'board', earlierRuns: [{ sessionId: id(1), runAt: Date.UTC(2026, 11, 17), done: 'all quiet' }] }
  const tree = { interface: [], managers: [{ sessionId: id(9), name: 'Zarvis', state: 'idle', children: [worker] }], orphans: [], unclassified: [] }
  const text = renderMine(tree, id(9), { now: Date.UTC(2026, 11, 18) })
  assert.match(text, /Board review — idle — scheduled task `board`/)
  assert.match(text, new RegExp(`earlier runs, idle: \`${id(1)}\` \\(2026-12-17\\): all quiet`))
})
