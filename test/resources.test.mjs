import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import {
  cleanResourceKey,
  parseResource,
  readResource,
  readResources,
  resourceFile,
  resourcesDir,
  withResource,
  requestResource,
  releaseResource,
  resourceView,
  resourceViews,
  freeNotifications,
  readyNotification,
  readChecks,
  readDeclared,
  checkFor,
  keyMatches,
  runCheck,
} from '../lib/resources.mjs'
import { runResource, parseArgs } from '../lib/resources-cli.mjs'
import { parseNotification, readNotifications } from '../lib/notifications.mjs'
import { renderRoster } from '../lib/roster.mjs'
import { STALE_MS } from '../lib/claims.mjs'

const SERVER = fileURLToPath(new URL('../server.mjs', import.meta.url))
const sid = (c) => `${c.repeat(8)}-0000-4000-8000-000000000000`
const A = sid('a')
const B = sid('b')
const C = sid('c')
const NOW = 1_800_000_000_000
const tmp = (p = 'zarvis-res-') => fs.mkdtempSync(path.join(os.tmpdir(), p))
const NOHOME = { HOME: tmp('zarvis-fakehome-'), PATH: process.env.PATH } // checks never see the real HOME

/** Fake processes: a pid per session and which are alive. `checks` defaults to none. */
function world(checks = []) {
  const home = tmp('zarvis-home-')
  const pid = { [A]: 101, [B]: 202, [C]: 303 }
  const alive = new Set(Object.values(pid))
  const deps = { kill: (p) => alive.has(p), lstart: (p) => `start-${p}` }
  const notified = []
  const ctx = (who, now = NOW) => ({
    home,
    now,
    deps,
    env: NOHOME,
    checks,
    self: () => ({ pid: pid[who], pidStart: `start-${pid[who]}` }),
    name: (s) => `name-${s[0]}`,
    notify: (entry, key) => notified.push({ key, sessionId: entry.sessionId, status: entry.status }),
  })
  return { home, pid, alive, deps, ctx, notified }
}

/** A check script run with node: records argv and env, then exits / sleeps as told by its own argv. */
function checkScript(dir, body) {
  const f = path.join(dir, 'check.mjs')
  fs.writeFileSync(f, body)
  return f
}
const check = (file, extra = {}) => ({ match: 'staging:*', command: [process.execPath, file], on: ['claim', 'release'], timeoutSec: 10, ...extra })

// --- keys and the file ---

test('cleanResourceKey: trims and lower-cases; refuses spaces, shell characters, empty and long keys', () => {
  assert.equal(cleanResourceKey('  Staging:API '), 'staging:api')
  assert.equal(cleanResourceKey('qa/db@eu-1.fixture_2'), 'qa/db@eu-1.fixture_2')
  for (const bad of ['', ' ', 'a b', '$(touch x)', 'a;b', '`x`', '-flag', ':x', 'x'.repeat(101), 'a\nb', 'é']) {
    assert.throws(() => cleanResourceKey(bad), (e) => e.refusal, JSON.stringify(bad))
  }
})

test('parseResource drops junk, duplicate waiters, the holder repeated in the queue; caps the queue', () => {
  assert.equal(parseResource({ v: 2, key: 'x' }), null)
  assert.equal(parseResource({ v: 1, key: 'Bad Key' }), null)
  assert.equal(parseResource({ v: 1, key: 'x', holder: { sessionId: 'nope' } }), null)
  const r = parseResource({
    v: 1,
    key: 'x',
    holder: { sessionId: A, since: 5, status: 'weird' },
    queue: [{ sessionId: A }, { sessionId: B }, { sessionId: B }, { junk: 1 }, ...Array.from({ length: 80 }, () => ({ sessionId: C }))],
  })
  assert.equal(r.holder.status, 'held')
  assert.equal(r.holder.lastWrite, 5)
  assert.deepEqual(r.queue.map((e) => e.sessionId), [B, C])
})

test('readResources skips junk files and files whose name does not match their key', () => {
  const w = world()
  withResource(w.home, 'k1', (res) => ({ ...res, holder: { sessionId: A, since: NOW, lastWrite: NOW, status: 'held' } }))
  fs.writeFileSync(path.join(resourcesDir(w.home), '0123456789abcdef.json'), '{nope')
  fs.writeFileSync(path.join(resourcesDir(w.home), 'fedcba9876543210.json'), fs.readFileSync(resourceFile(w.home, 'k1')))
  assert.deepEqual(readResources(w.home).map((e) => e.res.key), ['k1'])
  assert.deepEqual(readResources(path.join(w.home, 'missing')), [])
})

test('withResource: a file with no holder and no queue is removed; a stale lock is broken, a fresh one waits', () => {
  const w = world()
  withResource(w.home, 'k', (res) => ({ ...res, holder: { sessionId: A, since: NOW, lastWrite: NOW, status: 'held' } }))
  assert.ok(fs.existsSync(resourceFile(w.home, 'k')))
  withResource(w.home, 'k', (res) => ({ ...res, holder: null }))
  assert.ok(!fs.existsSync(resourceFile(w.home, 'k')))
  const lock = `${resourceFile(w.home, 'k')}.lock`
  fs.writeFileSync(lock, 'dead')
  const old = new Date(Date.now() - 60_000)
  fs.utimesSync(lock, old, old)
  const out = withResource(w.home, 'k', (res, o) => ((o.ran = true), null))
  assert.ok(out.ran, 'a lock left by a crashed writer is broken')
  assert.ok(!fs.existsSync(lock), 'the lock is removed after use')
})

// --- request, queue, release ---

test('request: free → held; others queue in order; asking again keeps the place; release promotes the next and notifies it', async () => {
  const w = world()
  assert.deepEqual(await requestResource('Staging:API', A, w.ctx(A)), { action: 'held', key: 'staging:api' })
  const b = await requestResource('staging:api', B, w.ctx(B))
  assert.deepEqual([b.action, b.position, b.holder.sessionId], ['queued', 1, A])
  const c = await requestResource('staging:api', C, w.ctx(C))
  assert.equal(c.position, 2)
  assert.equal((await requestResource('staging:api', B, w.ctx(B, NOW + 1000))).position, 1, 'asking again keeps the place')
  assert.equal((await requestResource('staging:api', A, w.ctx(A))).action, 'already held')

  const r = await releaseResource('staging:api', A, w.ctx(A, NOW + 5000))
  assert.equal(r.action, 'released')
  assert.equal(r.next.sessionId, B)
  assert.deepEqual(w.notified, [{ key: 'staging:api', sessionId: B, status: 'held' }])
  const res = readResource(w.home, 'staging:api')
  assert.equal(res.holder.sessionId, B)
  assert.equal(res.holder.status, 'held')
  assert.deepEqual(res.queue.map((e) => e.sessionId), [C])
  assert.equal((await requestResource('staging:api', B, w.ctx(B))).action, 'already held', 'the promoted session already holds it')
})

test('release by a waiter leaves the queue; release by a stranger does nothing; last release removes the file', async () => {
  const w = world()
  await requestResource('k', A, w.ctx(A))
  await requestResource('k', B, w.ctx(B))
  assert.equal((await releaseResource('k', C, w.ctx(C))).action, 'nothing')
  assert.equal((await releaseResource('k', B, w.ctx(B))).action, 'left queue')
  assert.deepEqual(readResource(w.home, 'k').queue, [])
  const r = await releaseResource('k', A, w.ctx(A))
  assert.deepEqual([r.action, r.next], ['released', null])
  assert.equal(fs.existsSync(resourceFile(w.home, 'k')), false)
  assert.deepEqual(w.notified, [])
})

test('a dead holder is skipped: the head of the queue takes it; a newcomer does not jump the queue', async () => {
  const w = world()
  await requestResource('k', A, w.ctx(A))
  await requestResource('k', B, w.ctx(B))
  w.alive.delete(w.pid[A])
  // C arrives first: B (head, live) is promoted and notified, C queues behind it.
  const c = await requestResource('k', C, w.ctx(C, NOW + 1000))
  assert.deepEqual([c.action, c.position, c.holder.sessionId], ['queued', 1, B])
  assert.deepEqual(w.notified.map((n) => n.sessionId), [B])
  assert.equal(readResource(w.home, 'k').holder.sessionId, B)
})

test('a dead waiter is skipped on promotion, and a stale holder (no write for 8h) counts as gone', async () => {
  const w = world()
  await requestResource('k', A, w.ctx(A))
  await requestResource('k', B, w.ctx(B))
  await requestResource('k', C, w.ctx(C))
  w.alive.delete(w.pid[B])
  const r = await releaseResource('k', A, w.ctx(A, NOW + 1000))
  assert.equal(r.next.sessionId, C, 'the dead waiter B is skipped')

  const later = NOW + 1000 + STALE_MS + 1
  const a = await requestResource('k', A, w.ctx(A, later))
  assert.equal(a.action, 'held', 'C wrote nothing for 8h: A takes it')
  const view = resourceView({ id: 'x', res: readResource(w.home, 'k') }, later, w.deps)
  assert.equal(view.holder.sessionId, A)
})

test('the head of the queue takes a resource whose holder died, on its own next request', async () => {
  const w = world()
  await requestResource('k', A, w.ctx(A))
  await requestResource('k', B, w.ctx(B))
  w.alive.delete(w.pid[A])
  const v = resourceViews(w.home, NOW, w.deps)[0]
  assert.equal(v.free, true)
  const notes = freeNotifications([v], NOW)
  assert.deepEqual([notes.length, notes[0].sessionId, notes[0].kind], [1, B, 'resource_ready'])
  assert.match(notes[0].title, /k is free/)
  assert.ok(parseNotification({ ...notes[0], id: 'n1' }), 'the new kind passes notification validation')
  assert.equal((await requestResource('k', B, w.ctx(B, NOW + 1))).action, 'held')
})

test('race: requests from many processes at once give exactly one holder and a full, ordered queue', async () => {
  const home = tmp('zarvis-race-')
  const mod = JSON.stringify(new URL('../lib/resources-cli.mjs', import.meta.url).href)
  const code = `import { runResource } from ${mod}
const out = []
const code = await runResource(['request', 'staging:api', '--by', process.argv[1], '--json'], { home: ${JSON.stringify(home)}, env: {}, self: () => ({ pid: 0, pidStart: '' }), name: (s) => s.slice(0, 1), log: (t) => out.push(t), err: () => {} })
process.stdout.write(JSON.stringify({ code, r: JSON.parse(out[0]) }))`
  const ids = 'abcdefgh'.split('').map(sid)
  const runs = await Promise.all(
    ids.map(async (id) => {
      const p = spawn(process.execPath, ['--input-type=module', '-e', code, id], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...NOHOME, ZARVIS_HOME: home } })
      let out = ''
      p.stdout.on('data', (d) => (out += d))
      await once(p, 'close')
      return JSON.parse(out)
    }),
  )
  const held = runs.filter((x) => x.r.action === 'held')
  const queued = runs.filter((x) => x.r.action === 'queued')
  assert.equal(held.length, 1, 'exactly one holder')
  assert.equal(queued.length, ids.length - 1)
  assert.deepEqual(queued.map((x) => x.r.position).sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7], 'every waiter got its own place')
  assert.ok(runs.every((x) => x.code === 0))
  const res = readResource(home, 'staging:api')
  assert.equal(res.queue.length, ids.length - 1, 'no queue append was lost')
  assert.ok(!fs.existsSync(`${resourceFile(home, 'staging:api')}.lock`))
})

test('race in one process: two requests at once with a slow claim check: one checks and holds, the other queues', async () => {
  const dir = tmp()
  const f = checkScript(dir, `await new Promise((r) => setTimeout(r, 300)); console.log('ok')`)
  const w = world([check(f)])
  const [a, b] = await Promise.all([requestResource('staging:api', A, w.ctx(A)), requestResource('staging:api', B, w.ctx(B))])
  assert.deepEqual([a.action, b.action, b.position], ['held', 'queued', 1])
})

// --- verification checks ---

test('readChecks: missing file → none; validates shape, absolute command, on, timeout; expands ~/', () => {
  const home = tmp()
  assert.deepEqual(readChecks(home), [])
  const put = (v) => fs.writeFileSync(path.join(home, 'resources.json'), typeof v === 'string' ? v : JSON.stringify(v))
  put('{nope')
  assert.throws(() => readChecks(home), /not valid JSON/)
  put({ checks: 'x' })
  assert.throws(() => readChecks(home), /must hold/)
  put({ checks: [{ match: 'x', command: 'check.sh' }] })
  assert.throws(() => readChecks(home), /argv array/)
  put({ checks: [{ match: 'x', command: ['check.sh'] }] })
  assert.throws(() => readChecks(home), /absolute path/)
  put({ checks: [{ match: 'x', command: ['/bin/true'], on: ['deploy'] }] })
  assert.throws(() => readChecks(home), /on must list/)
  put({ checks: [{ match: 'x', command: ['/bin/true'], timeoutSec: 0 }] })
  assert.throws(() => readChecks(home), /timeoutSec/)
  put({ checks: [{ match: 'Staging:*', command: ['~/bin/check', '--env', 'x'] }, { match: '*', command: ['/bin/true'], on: ['release'] }] })
  const checks = readChecks(home, '/h')
  assert.deepEqual(checks[0], { match: 'Staging:*', command: ['/h/bin/check', '--env', 'x'], on: ['claim', 'release'], timeoutSec: 30 })
  assert.equal(checkFor(checks, 'staging:api'), checks[0], 'first match wins; patterns are case-insensitive')
  assert.equal(checkFor(checks, 'prod:db'), checks[1])
  assert.ok(keyMatches('a*c', 'a:b:c') && !keyMatches('a*c', 'a:b:d') && keyMatches('a.b', 'a.b') && !keyMatches('a.b', 'axb'))
})

test('runCheck: the key reaches the check as an argv word and an env value, never through a shell', async () => {
  const dir = tmp()
  const rec = path.join(dir, 'rec.json')
  const f = checkScript(dir, `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(rec)}, JSON.stringify({ argv: process.argv.slice(2), key: process.env.ZARVIS_RESOURCE_KEY, action: process.env.ZARVIS_RESOURCE_ACTION, session: process.env.ZARVIS_RESOURCE_SESSION, cwd: process.cwd() }))`)
  const r = await runCheck(check(f, { command: [process.execPath, f, '--env', 'stg'] }), { key: 'staging:a@b/c', action: 'claim', sessionId: A, env: NOHOME })
  assert.deepEqual([r.ran, r.ok], [true, true])
  const got = JSON.parse(fs.readFileSync(rec, 'utf8'))
  assert.deepEqual(got.argv, ['--env', 'stg', 'claim', 'staging:a@b/c'])
  assert.deepEqual([got.key, got.action, got.session], ['staging:a@b/c', 'claim', A])
  assert.equal(fs.realpathSync(got.cwd), fs.realpathSync(NOHOME.HOME), 'runs in the home directory, not a repo')
  assert.deepEqual(await runCheck(check(f, { on: ['release'] }), { key: 'k', action: 'claim', env: NOHOME }), { ran: false, ok: true, message: '' })
  assert.deepEqual(await runCheck(null, { key: 'k', action: 'claim' }), { ran: false, ok: true, message: '' })
  const missing = await runCheck(check('/nonexistent/check'), { key: 'k', action: 'claim', env: NOHOME })
  assert.equal(missing.ok, false)
})

test('claim check passes: the session holds it and the check output is reported', async () => {
  const f = checkScript(tmp(), `console.log('env healthy')`)
  const w = world([check(f)])
  const r = await requestResource('staging:api', A, w.ctx(A))
  assert.deepEqual(r, { action: 'held', key: 'staging:api', check: 'env healthy' })
  const res = readResource(w.home, 'staging:api')
  assert.equal(res.holder.status, 'held')
  assert.deepEqual([res.lastCheck.action, res.lastCheck.ok], ['claim', true])
})

test('claim check fails: refused with its message, nothing held, the reservation is given up', async () => {
  const f = checkScript(tmp(), `console.error('deploy in progress'); process.exit(3)`)
  const w = world([check(f)])
  await assert.rejects(requestResource('staging:api', A, w.ctx(A)), (e) => e.refusal && /claim check failed, not taken: exited 3: deploy in progress/.test(e.message))
  assert.equal(readResource(w.home, 'staging:api'), null)
  assert.equal((await requestResource('other:x', A, w.ctx(A))).action, 'held', 'a key no pattern matches runs no check')
})

test('claim check times out: refused, and the slow check is killed', async () => {
  const f = checkScript(tmp(), `setTimeout(() => {}, 30000)`)
  const w = world([check(f, { timeoutSec: 0.3 })])
  const t0 = Date.now()
  await assert.rejects(requestResource('staging:api', A, w.ctx(A)), /timed out after 0.3s/)
  assert.ok(Date.now() - t0 < 5000)
  assert.equal(readResource(w.home, 'staging:api'), null)
})

test('release check fails: still held; passes: released, and the next waiter is granted pending its own check', async () => {
  const dir = tmp()
  const flag = path.join(dir, 'clean')
  const f = checkScript(dir, `import fs from 'node:fs'; if (process.argv[2] === 'release' && !fs.existsSync(${JSON.stringify(flag)})) { console.error('slot still dirty'); process.exit(1) }`)
  const w = world([check(f)])
  assert.equal((await requestResource('staging:api', A, w.ctx(A))).action, 'held')
  assert.equal((await requestResource('staging:api', B, w.ctx(B))).action, 'queued')
  await assert.rejects(releaseResource('staging:api', A, w.ctx(A)), (e) => e.refusal && /release check failed, still held by this session: exited 1: slot still dirty/.test(e.message))
  assert.equal(readResource(w.home, 'staging:api').holder.sessionId, A)

  fs.writeFileSync(flag, '')
  const r = await releaseResource('staging:api', A, w.ctx(A, NOW + 1000))
  assert.deepEqual([r.action, r.next.sessionId, r.next.status], ['released', B, 'granted'])
  assert.deepEqual(w.notified, [{ key: 'staging:api', sessionId: B, status: 'granted' }])
  assert.match(readyNotification('staging:api', r.next).detail, /run request staging:api to run its check/)
  // B confirms: its claim check runs now.
  assert.deepEqual(await requestResource('staging:api', B, w.ctx(B, NOW + 2000)), { action: 'held', key: 'staging:api', check: 'passed' })
  assert.equal(readResource(w.home, 'staging:api').holder.status, 'held')
})

test('a failed claim check by a promoted session passes the resource on to the next waiter', async () => {
  const f = checkScript(tmp(), `if (process.env.ZARVIS_RESOURCE_SESSION.startsWith('b') && process.argv[2] === 'claim') process.exit(1)`)
  const w = world([check(f)])
  await requestResource('staging:api', A, w.ctx(A))
  await requestResource('staging:api', B, w.ctx(B))
  await requestResource('staging:api', C, w.ctx(C))
  await releaseResource('staging:api', A, w.ctx(A))
  await assert.rejects(requestResource('staging:api', B, w.ctx(B)), /claim check failed/)
  const res = readResource(w.home, 'staging:api')
  assert.deepEqual([res.holder.sessionId, res.holder.status], [C, 'granted'])
  assert.deepEqual(w.notified.map((n) => n.sessionId), [B, C])
})

// --- CLI ---

function cli(home, extra = {}) {
  const out = []
  const errs = []
  const opts = { home, env: NOHOME, now: () => NOW, probes: { kill: () => true, lstart: () => 'x' }, self: () => ({ pid: 0, pidStart: '' }), name: (s) => `name-${s[0]}`, log: (t) => out.push(t), err: (t) => errs.push(t), ...extra }
  const run = async (...argv) => {
    out.length = 0
    errs.length = 0
    const code = await runResource(argv, opts)
    return { code, out: out.join('\n'), err: errs.join('\n') }
  }
  return run
}

test('CLI: parseArgs and usage errors', async () => {
  assert.deepEqual(parseArgs(['request', 'k', '--by', A, '--wait', '--timeout', '5', '--json']), { cmd: 'request', key: 'k', by: A, json: true, dryRun: false, wait: true, timeout: '5' })
  assert.throws(() => parseArgs(['request', 'k', 'extra']), /unexpected argument/)
  assert.throws(() => parseArgs(['request', '--by']), /needs a value/)
  const run = cli(tmp())
  const r = await run('grab', 'k')
  assert.equal(r.code, 1)
  assert.match(r.err, /unknown command grab[\s\S]*usage: npm run resource/)
  assert.match((await run('request', '--by', A)).err, /needs a resource key/)
  assert.match((await run('request', 'k')).err, /--by <your session id> is required/)
  assert.match((await run('request', 'a b', '--by', A)).err, /resource key must be/)
  assert.match((await run('request', 'k', '--by', 'x')).err, /--by must be a session id/)
  assert.match((await run('request', 'k', '--by', A, '--timeout', '5')).err, /--timeout <seconds> goes with --wait/)
})

test('CLI: request, queue, status, list, release, with --json and notifications on disk', async () => {
  const home = tmp()
  const run = cli(home)
  assert.deepEqual(await run('request', 'Staging:API', '--by', A), { code: 0, out: 'holding staging:api', err: '' })
  const q = await run('request', 'staging:api', '--by', B)
  assert.equal(q.code, 0)
  assert.match(q.out, /^queued for staging:api at position 1 behind name-a\. When it is your turn you become holder/)
  const qj = JSON.parse((await run('request', 'staging:api', '--by', C, '--json')).out)
  assert.deepEqual([qj.action, qj.position, qj.holder.sessionId], ['queued', 2, A])
  assert.match((await run('status', 'staging:api', '--by', C)).out, /held by name-a since just now · queue: 1\. name-b, 2\. name-c \(you\) · you are #2 in the queue/)
  const sj = JSON.parse((await run('status', 'staging:api', '--by', B, '--json')).out)
  assert.deepEqual([sj.you, sj.position], ['queued', 1])
  assert.match((await run('list')).out, /^staging:api {2}held by name-a/)
  assert.equal(JSON.parse((await run('list', '--json')).out)[0].queue.length, 2)

  const rel = await run('release', 'staging:api', '--by', A)
  assert.equal(rel.out, 'released staging:api · next: name-b (notified)')
  const notes = await readNotifications(home)
  assert.deepEqual(notes.map((n) => [n.kind, n.sessionId]), [['resource_ready', B]])
  assert.match(notes[0].title, /staging:api is yours/)
  assert.match((await run('status', 'staging:api', '--by', B)).out, /you hold it/)
  assert.equal((await run('release', 'staging:api', '--by', A)).out, 'nothing to release: this session neither holds nor waits for staging:api')
  assert.equal((await run('release', 'staging:api', '--by', C)).out, 'left the queue for staging:api')
  assert.match((await run('status', 'nothing:here')).out, /^nothing:here {2}free$/)
  const events = fs.readFileSync(path.join(home, 'events.jsonl'), 'utf8')
  assert.match(events, /holding staging:api/)
  assert.match(events, /staging:api → name-b \(next in line\)/)
})

test('CLI: --dry-run writes nothing and says what would happen', async () => {
  const home = tmp()
  const run = cli(home)
  assert.equal((await run('request', 'k', '--by', A, '--dry-run')).out, 'would hold k')
  assert.equal(fs.existsSync(resourcesDir(home)), false)
  await run('request', 'k', '--by', A)
  assert.equal((await run('request', 'k', '--by', B, '--dry-run')).out, 'would queue for k at position 1 behind name-a')
  assert.equal((await run('release', 'k', '--by', A, '--dry-run')).out, 'would release k')
  assert.equal(readResource(home, 'k').queue.length, 0)
  assert.equal(readResource(home, 'k').holder.sessionId, A)
  fs.writeFileSync(path.join(home, 'resources.json'), JSON.stringify({ checks: [{ match: 'j*', command: ['/bin/true'] }] }))
  assert.equal((await run('request', 'job', '--by', A, '--dry-run')).out, 'would run the claim check (/bin/true) and then hold job')
  assert.match((await run('request', 'k', '--by', A, '--wait', '--dry-run')).err, /do not go together/)
})

test('CLI: a broken resources.json refuses instead of silently skipping the check', async () => {
  const home = tmp()
  fs.writeFileSync(path.join(home, 'resources.json'), '{"checks": [{"match": "x", "command": ["rel/check"]}]}')
  const r = await cli(home)('request', 'x', '--by', A)
  assert.equal(r.code, 1)
  assert.match(r.err, /absolute path/)
})

test('CLI: a failed check exits 1 with the reason; --json carries the error', async () => {
  const home = tmp()
  const f = checkScript(tmp(), `console.error('not ready'); process.exit(2)`)
  fs.writeFileSync(path.join(home, 'resources.json'), JSON.stringify({ checks: [{ match: '*', command: [process.execPath, f] }] }))
  const r = await cli(home)('request', 'k', '--by', A, '--json')
  assert.equal(r.code, 1)
  assert.match(JSON.parse(r.out).error, /claim check failed, not taken: exited 2: not ready/)
})

test('CLI: request --wait polls until the holder releases; --timeout gives up with exit 3', async () => {
  const home = tmp()
  let t = NOW
  const sleeps = []
  const run = cli(home, {
    now: () => t,
    sleep: async (ms) => {
      sleeps.push(ms)
      t += ms
      if (sleeps.length === 2) await runResource(['release', 'k', '--by', A], { home, env: NOHOME, now: () => t, probes: { kill: () => true, lstart: () => 'x' }, log: () => {}, err: () => {} })
    },
  })
  await run('request', 'k', '--by', A)
  const r = await run('request', 'k', '--by', B, '--wait')
  assert.equal(r.code, 0)
  assert.match(r.out, /queued for k at position 1 behind name-a; waiting…\n(holding k|already holding k)/)
  assert.equal(readResource(home, 'k').holder.sessionId, B)

  const timeout = await run('request', 'k', '--by', C, '--wait', '--timeout', '5')
  assert.equal(timeout.code, 3)
  assert.match(timeout.out, /gave up waiting/)
})

// --- views, roster, server ---

test('declared resources: listed as free and unowned when nobody holds them; bad entries skipped; a broken file declares none', async () => {
  const w = world()
  const put = (v) => fs.writeFileSync(path.join(w.home, 'resources.json'), typeof v === 'string' ? v : JSON.stringify(v))
  assert.deepEqual(readDeclared(w.home), [])
  put({ resources: ['Staging:API', { key: 'qa:db', note: 'shared QA database' }, 'bad key', 42, { note: 'no key' }, 'staging:api'] })
  assert.deepEqual(readDeclared(w.home), [{ key: 'staging:api', note: '' }, { key: 'qa:db', note: 'shared QA database' }])
  assert.deepEqual(readChecks(w.home), [], 'declaring resources needs no checks')

  let views = resourceViews(w.home, NOW, w.deps)
  assert.deepEqual(views.map((v) => [v.key, v.holder, v.queue.length, v.declared]), [['qa:db', null, 0, true], ['staging:api', null, 0, true]])
  assert.equal(views[0].note, 'shared QA database')
  assert.deepEqual(freeNotifications(views, NOW), [], 'an unowned resource notifies nobody')

  await requestResource('qa:db', A, w.ctx(A))
  views = resourceViews(w.home, NOW, w.deps)
  assert.deepEqual(views.map((v) => [v.key, v.holder?.sessionId || null]), [['qa:db', A], ['staging:api', null]], 'held first, then the free ones')
  assert.equal(views[0].note, 'shared QA database')

  const out = []
  await runResource(['list'], { home: w.home, env: NOHOME, probes: w.deps, log: (t) => out.push(t), err: () => {} })
  assert.match(out.join('\n'), /^staging:api {2}free$/m)
  const text = renderRoster({ interface: [], managers: [], orphans: [], unclassified: [] }, [], NOW, views)
  assert.match(text, /- `staging:api` — free/)
  assert.match(text, /- `qa:db` \(shared QA database\) — held by/)

  put('{nope')
  assert.deepEqual(readDeclared(w.home), [])
})

test('resourceViews: live queue only, positions renumbered, unheld-and-unwaited resources hidden', async () => {
  const w = world()
  await requestResource('k', A, w.ctx(A))
  await requestResource('k', B, w.ctx(B))
  await requestResource('k', C, w.ctx(C))
  await requestResource('gone', B, w.ctx(B))
  w.alive.delete(w.pid[B])
  const views = resourceViews(w.home, NOW, w.deps, { [A]: 'Alpha' })
  assert.deepEqual(views.map((v) => v.key), ['k'])
  assert.equal(views[0].holder.name, 'Alpha')
  assert.deepEqual(views[0].queue.map((q) => [q.sessionId, q.position]), [[C, 1]])
  assert.equal(views[0].holder.pid, undefined, 'no process ids in a view')
  const text = renderRoster({ interface: [], managers: [], orphans: [], unclassified: [] }, [], NOW, views)
  assert.match(text, /## Resources\n.*npm run resource.*\n {2}- `k` — held by Alpha \(session `a{8}-[^`]+`\) since <1m ago — live — queue: 1\. name-c/)
  assert.doesNotMatch(renderRoster({ interface: [], managers: [], orphans: [], unclassified: [] }, [], NOW, []), /## Resources/)
})

test('server: /api/claims and /api/resources carry resource holders and queues; the roster lists them', async () => {
  const home = tmp('zarvis-home-')
  const empty = tmp('zarvis-empty-')
  // Holder and waiter with no known pid: live until stale, so the real server sees them live.
  withResource(home, 'staging:api', (res) => ({ ...res, holder: { sessionId: A, name: 'Alpha', since: Date.now(), lastWrite: Date.now(), status: 'held' }, queue: [{ sessionId: B, name: 'Beta', since: Date.now(), lastWrite: Date.now() }] }))
  const port = 20000 + Math.floor(Math.random() * 20000)
  const srv = spawn(process.execPath, [SERVER], { env: { ...process.env, HOME: NOHOME.HOME, ZARVIS_HOME: home, ZARVIS_PORT: String(port), ZARVIS_DESKTOP_SESSIONS: empty, ZARVIS_CLI_PROJECTS: empty }, stdio: ['ignore', 'pipe', 'pipe'] })
  try {
    await new Promise((resolve, reject) => {
      srv.stdout.on('data', (d) => String(d).includes('Zarvis →') && resolve())
      srv.on('exit', () => reject(new Error('server exited')))
      setTimeout(() => reject(new Error('server did not start')), 8000)
    })
    const body = await (await fetch(`http://127.0.0.1:${port}/api/claims`)).json()
    assert.deepEqual(body.claims, [])
    assert.equal(body.resources.length, 1)
    assert.deepEqual([body.resources[0].key, body.resources[0].holder.name, body.resources[0].queue[0].name, body.resources[0].queue[0].position], ['staging:api', 'Alpha', 'Beta', 1])
    const r2 = await (await fetch(`http://127.0.0.1:${port}/api/resources`)).json()
    assert.equal(r2.resources[0].key, 'staging:api')
    const q = await (await fetch(`http://127.0.0.1:${port}/api/queue`)).json()
    assert.equal(q.resources[0].key, 'staging:api')
    await new Promise((r) => setTimeout(r, 300))
    assert.match(fs.readFileSync(path.join(home, 'roster.md'), 'utf8'), /## Resources[\s\S]*`staging:api` — held by Alpha/)
  } finally {
    srv.kill()
  }
})
