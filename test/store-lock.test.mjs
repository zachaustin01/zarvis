// Parallel processes changing one store: every update must survive, and a corrupt file must be left alone.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { addLink, readLinks, removeLink, linksFile } from '../lib/links.mjs'
import { setTag, readTags, clearTag, tagsFile } from '../lib/project-tags.mjs'
import { addJob, setJob, removeJob, readJobs, upsertAutoJob, cleanupSessionSchedules, schedulesFile } from '../lib/schedule.mjs'
import { addCue, readCues, removeCue, cuesFile } from '../lib/cues.mjs'
import { appendNotifications, readNotifications } from '../lib/notifications.mjs'
import { trackTasks, readAllTasks } from '../lib/tasks.mjs'
import { withLock } from '../lib/store.mjs'

const lib = (name) => new URL(`../lib/${name}`, import.meta.url).href
const sid = (n) => `${n.repeat(8)}-0000-4000-8000-000000000000`
const SID = sid('f')
const tmp = () => fsp.mkdtemp(path.join(os.tmpdir(), 'zarvis-store-'))

/** Run `body` in one process per name, all released at once so their writes really overlap. */
async function race(names, imports, body) {
  const gate = await tmp()
  const code = `import fs from 'node:fs'
${imports}
const [home, gate, n] = process.argv.slice(1)
const sid = n.repeat(8) + '-0000-4000-8000-000000000000'
fs.writeFileSync(gate + '/ready-' + n, '')
while (!fs.existsSync(gate + '/go')) await new Promise((r) => setTimeout(r, 2))
${body}`
  const home = await tmp()
  const children = names.map((n) => new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ['--input-type=module', '-e', code, home, gate, n], {
      env: { ...process.env, HOME: home, ZARVIS_HOME: home },
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    let err = ''
    p.stderr.on('data', (d) => (err += d))
    p.on('exit', (c) => (c === 0 ? resolve() : reject(new Error(`child exit ${c}: ${err}`))))
  }))
  const done = Promise.all(children)
  const deadline = Date.now() + 20_000
  while ((await fsp.readdir(gate)).length < names.length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5))
  await fsp.writeFile(path.join(gate, 'go'), '')
  await done
  return home
}

const noLeftovers = async (dir) => assert.deepEqual((await fsp.readdir(dir)).filter((f) => /\.(lock|tmp|break)$/.test(f)), [], 'no lock or tmp files left')

const eight = [...'abcdefgh']
const many = [...'abcdefghijklmn']
const sorted = (a) => [...a].sort()

test('links: parallel processes keep every link', async () => {
  const home = await race(eight, `import { addLink } from '${lib('links.mjs')}'`, `await addLink(home, '${SID}', 'https://example.com/' + n)`)
  assert.deepEqual(sorted((await readLinks(home, SID)).map((l) => l.url)), eight.map((n) => `https://example.com/${n}`))
  await noLeftovers(path.join(home, 'links'))
})

test('project tags: parallel processes keep every tag', async () => {
  const home = await race(many, `import { setTag } from '${lib('project-tags.mjs')}'`, `await setTag(home, sid, 'project ' + n)`)
  assert.deepEqual(sorted(Object.keys(await readTags(home))), many.map(sid))
  await noLeftovers(home)
})

test('schedules: parallel processes keep every job, manual and auto', async () => {
  const home = await race(many, `import { addJob, upsertAutoJob } from '${lib('schedule.mjs')}'`, `if (n < 'h') await addJob(home, { name: 'job ' + n, cron: '0 * * * *' })
else await upsertAutoJob(home, { name: 'job ' + n, cron: '0 * * * *', externalId: 'ext-' + n })`)
  assert.deepEqual(sorted((await readJobs(home)).map((j) => j.name)), many.map((n) => `job ${n}`))
  await noLeftovers(home)
})

test('cues: parallel processes keep every cue', async () => {
  const home = await race(many, `import { addCue } from '${lib('cues.mjs')}'`, `await addCue(home, { name: 'cue ' + n, prompt: 'p' })`)
  assert.deepEqual(sorted((await readCues(home)).map((c) => c.name)), many.map((n) => `cue ${n}`))
  await noLeftovers(home)
})

test('notifications: parallel processes keep every notification', async () => {
  const home = await race(many, `import { appendNotifications } from '${lib('notifications.mjs')}'`, `await appendNotifications(home, [{ kind: 'resource_ready', sessionId: sid, sessionName: n, title: 't ' + n, detail: 'd', dedupeKey: 'k:' + n }])`)
  assert.deepEqual(sorted((await readNotifications(home)).map((x) => x.dedupeKey)), many.map((n) => `k:${n}`))
  await noLeftovers(home)
})

test('tasks: parallel hooks for one session keep every launch', async () => {
  const home = await race(many, `import { trackTasks } from '${lib('tasks.mjs')}'`, `await trackTasks('work', { session_id: '${SID}', tool_name: 'Bash', tool_input: { command: 'run ' + n, run_in_background: true }, tool_response: { backgroundTaskId: 'task-' + n } }, home)`)
  assert.deepEqual(sorted((await readAllTasks(home))[SID].map((t) => t.id)), many.map((n) => `task-${n}`))
  await noLeftovers(path.join(home, 'tasks'))
})

test('a corrupt store is never overwritten by a writer, and the lock is released', async () => {
  const home = await tmp()
  const bad = '{ "half'
  const cases = [
    [linksFile(home, SID), [() => addLink(home, SID, 'https://example.com/'), () => removeLink(home, SID, 1)]],
    [tagsFile(home), [() => setTag(home, SID, 'x'), () => clearTag(home, SID)]],
    [schedulesFile(home), [
      () => addJob(home, { name: 'x', cron: '0 * * * *' }),
      () => setJob(home, 'x', { note: 'n' }),
      () => removeJob(home, 'x'),
      () => upsertAutoJob(home, { name: 'x', cron: '0 * * * *' }),
      () => cleanupSessionSchedules(home, SID),
    ]],
    [cuesFile(home), [() => addCue(home, { name: 'x', prompt: 'p' }), () => removeCue(home, 'x')]],
  ]
  await fsp.mkdir(path.join(home, 'links'))
  for (const [file, writers] of cases) {
    await fsp.writeFile(file, bad)
    for (const write of writers) await assert.rejects(write(), /not valid JSON/)
    assert.equal(await fsp.readFile(file, 'utf8'), bad, `${path.basename(file)} untouched`)
    await assert.rejects(fsp.access(`${file}.lock`), 'lock released')
  }
})

test('removing from a store that does not exist creates nothing', async () => {
  const home = await tmp()
  assert.equal(await removeLink(home, SID, 1), null)
  assert.equal(await clearTag(home, SID), null)
  assert.equal(await removeJob(home, 'x'), null)
  assert.equal(await cleanupSessionSchedules(home, SID), 0)
  assert.equal(await removeCue(home, 'x'), null)
  await trackTasks('idle', { session_id: SID, hook_event_name: 'Stop', background_tasks: [] }, home)
  assert.deepEqual(await fsp.readdir(home), [])
})

test('notifications: a second writer in the same process still runs in call order', async () => {
  const home = await tmp()
  const item = (n) => ({ kind: 'resource_ready', sessionId: SID, sessionName: n, title: n, detail: 'd', dedupeKey: n })
  const [a, b] = await Promise.all([appendNotifications(home, [item('a')]), appendNotifications(home, [item('b')])])
  assert.equal(a.notifications.length, 1)
  assert.equal(b.notifications.length, 2)
})

test('a holder that released and exited during the liveness check does not cost the next holder its lock', async (t) => {
  const file = path.join(await tmp(), 'store.json')
  const lock = `${file}.lock`
  const gone = 2147483000
  const next = `${process.pid}.next`
  await fsp.writeFile(lock, `${gone}.old`)
  const kill = process.kill.bind(process)
  let looked
  const lookedAt = new Promise((r) => (looked = r))
  t.mock.method(process, 'kill', (pid, signal) => {
    if (pid !== gone) return kill(pid, signal)
    fs.writeFileSync(lock, next) // the old holder released and another took the lock, just as we look
    looked()
    throw Object.assign(new Error('no such process'), { code: 'ESRCH' })
  })
  let entered = false
  const waiter = withLock(file, () => { entered = true })
  await lookedAt
  await new Promise((r) => setTimeout(r, 200)) // time enough to break the lock, if it were going to
  assert.equal(entered, false, 'still waiting for the new holder')
  assert.equal(await fsp.readFile(lock, 'utf8'), next)
  await fsp.rm(lock)
  await waiter
  assert.equal(entered, true)
})
