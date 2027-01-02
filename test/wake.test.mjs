// The wake-or-replace verdict (lib/wake.mjs): its rules, what it reads from a transcript, and where it shows (the roster
// CLI, the server's payloads, the cards). Transcripts and ids are made up; everything lives in temp dirs.
import test from 'node:test'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { lastUsage } from '../lib/context.mjs'
import { COLD_FRESH_TOKENS, TTL_1H_MS, TTL_5M_MS, WARM_FRESH_TOKENS, cacheState, turnOf, wakeText, wakeVerdict } from '../lib/wake.mjs'
import { applyRoles, rollUpWorking } from '../lib/queue.mjs'
import { runRoster } from '../lib/roster-cli.mjs'
import { wakeView } from '../public/fx.js'
import { cli, id, workRec } from './helpers/fixtures.mjs'
import { startServer } from './helpers/server.mjs'
import { tmpDir } from './helpers/tmp.mjs'

const NOW = 1_800_000_000_000
const MIN = 60_000
const HOUR = 60 * MIN
const OPUS = 'claude-opus-5-6' // $8 / $5 per million cache-write tokens (1h / 5m), $0.20 per million read

const facts = (tokens, idleMs, over = {}) => ({ tokens, respondedAt: NOW - idleMs, model: OPUS, ttlMs: TTL_1H_MS, compacted: false, ...over })
const verdict = (f, over = {}) => wakeVerdict({ facts: f, now: NOW, ...over })
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} is not ${b}`)

/** An assistant record: context size, when, and how much it wrote at each cache lifetime. */
const resp = (tokens, at, { h1 = 100, m5 = 0, model = OPUS, usage = {}, ...top } = {}) =>
  JSON.stringify({ type: 'assistant', timestamp: at ? new Date(at).toISOString() : undefined, message: { model, usage: { input_tokens: 0, cache_read_input_tokens: tokens - h1 - m5, cache_creation_input_tokens: h1 + m5, cache_creation: { ephemeral_1h_input_tokens: h1, ephemeral_5m_input_tokens: m5 }, ...usage } }, ...top })

test('warm cache: wake below 150k, quick follow-ups only from 150k', () => {
  assert.equal(WARM_FRESH_TOKENS, 150_000)
  assert.equal(verdict(facts(1000, MIN)).verdict, 'wake')
  assert.equal(verdict(facts(149_999, MIN)).verdict, 'wake')
  assert.equal(verdict(facts(150_000, MIN)).verdict, 'quick')
  assert.equal(verdict(facts(150_000, MIN)).cache, 'warm')
})

test('expired cache: wake below 100k, start fresh from 100k', () => {
  assert.equal(COLD_FRESH_TOKENS, 100_000)
  assert.equal(verdict(facts(99_999, 3 * HOUR)).verdict, 'wake')
  assert.equal(verdict(facts(100_000, 3 * HOUR)).verdict, 'fresh')
  assert.match(verdict(facts(100_000, 3 * HOUR)).advice, /unless its context is hard to rebuild/)
})

test('the cache expires at exactly its lifetime, 1 hour or 5 minutes, and the verdict flips with time alone', () => {
  for (const ttlMs of [TTL_1H_MS, TTL_5M_MS]) {
    assert.equal(verdict(facts(120_000, ttlMs - 1, { ttlMs })).verdict, 'wake')
    assert.equal(verdict(facts(120_000, ttlMs, { ttlMs })).verdict, 'fresh')
    assert.equal(verdict(facts(120_000, 0, { ttlMs })).expiresAt, NOW + ttlMs)
  }
})

test('between those moments the verdict object does not change, so the server has nothing to push', () => {
  const f = facts(120_000, 0)
  assert.deepEqual(wakeVerdict({ facts: f, now: NOW + MIN }), wakeVerdict({ facts: f, now: NOW + 59 * MIN }))
  assert.deepEqual(wakeVerdict({ facts: f, now: NOW + 2 * HOUR }), wakeVerdict({ facts: f, now: NOW + 30 * HOUR }))
})

test('an unrecorded cache lifetime is not assumed: sure under 5 minutes and from 1 hour, unknown between', () => {
  assert.equal(cacheState(TTL_5M_MS - 1, 0), 'warm')
  assert.equal(cacheState(TTL_5M_MS, 0), 'unsure')
  assert.equal(cacheState(TTL_1H_MS - 1, 0), 'unsure')
  assert.equal(cacheState(TTL_1H_MS, 0), 'cold')
  const f = (tokens, idle) => verdict(facts(tokens, idle, { ttlMs: 0 }))
  assert.equal(f(200_000, MIN).verdict, 'quick')
  assert.equal(f(200_000, 2 * HOUR).verdict, 'fresh')
  assert.equal(f(200_000, 2 * HOUR).cost, null, 'which write rate applies is not known')
  assert.equal(f(100_000, 30 * MIN).verdict, 'unknown')
  assert.equal(f(99_999, 30 * MIN).verdict, 'wake', 'small enough either way')
})

test('missing data is unknown, with the reason', () => {
  const why = (f, over) => { const w = verdict(f, over); assert.equal(w.verdict, 'unknown'); assert.equal(w.cost, null); return w.reason }
  assert.match(why(null), /no context size/)
  assert.match(why(facts(200_000, 0, { respondedAt: 0 })), /no time/)
  assert.match(why(facts(200_000, 2 * HOUR, { compacted: true })), /compacted/)
  assert.match(why(facts(200_000, 2 * HOUR), { runtime: 'antigravity' }), /Antigravity/)
})

test('cost: cold pays the cache-write rate of its lifetime, warm the cache-read rate; an unpriced model has none', () => {
  near(verdict(facts(200_000, 2 * HOUR)).cost, 1.6)
  near(verdict(facts(200_000, 2 * HOUR, { ttlMs: TTL_5M_MS })).cost, 1)
  near(verdict(facts(200_000, MIN)).cost, 0.04)
  const unpriced = verdict(facts(200_000, 2 * HOUR, { model: 'other-model' }))
  assert.equal(unpriced.verdict, 'fresh')
  assert.equal(unpriced.cost, null)
  near(verdict(facts(200_000, 2 * HOUR), { prices: { [OPUS]: { input: 1, output: 1, cacheRead: 1, cacheWrite5m: 1, cacheWrite1h: 10 } } }).cost, 2) // pricing.json overrides
})

test('mid-turn is busy whatever the size; a manager carried by its workers, or a question, is measured', () => {
  assert.equal(verdict(facts(500_000, 5 * HOUR), { turn: 'working' }).verdict, 'busy')
  assert.match(verdict(null, { turn: 'prompt' }).reason, /permission prompt/)
  assert.equal(turnOf({ state: 'working' }), 'working')
  assert.equal(turnOf({ state: 'blocked', kind: 'permission' }), 'prompt')
  assert.equal(turnOf({ state: 'blocked', kind: 'question' }), '')
  assert.equal(turnOf({ state: 'idle' }), '')
  assert.equal(turnOf(undefined), '')
  const nodes = new Map([['m', { sessionId: 'm', role: 'manager' }], ['w', { sessionId: 'w', role: 'worker', managerId: 'm' }]])
  const manager = (own, worker) => rollUpWorking(applyRoles([{ sessionId: 'm', state: own, since: 1 }, { sessionId: 'w', state: worker, since: 1 }], nodes)).find((r) => r.sessionId === 'm')
  assert.equal(manager('idle', 'working').state, 'working')
  assert.equal(turnOf(manager('idle', 'working')), '')
  assert.equal(manager('idle', 'blocked').state, 'waiting_on_child')
  assert.equal(turnOf(manager('idle', 'blocked')), '')
  assert.equal(turnOf(manager('working', 'blocked')), 'working')
})

test('lastUsage: time and model of the last main-thread response, not of the records after it', () => {
  const at = NOW - 2 * HOUR
  const tail = [resp(50_000, at - HOUR), resp(80_000, at), resp(9000, NOW, { isSidechain: true, m5: 50, h1: 0 }), resp(7000, NOW, { model: '<synthetic>' }), JSON.stringify({ type: 'user', timestamp: new Date(NOW).toISOString() })].join('\n')
  assert.deepEqual(lastUsage(tail), { tokens: 80_000, respondedAt: at, model: OPUS, ttlMs: TTL_1H_MS, compacted: false })
  assert.equal(lastUsage(resp(80_000, 0)).respondedAt, 0)
})

test('lastUsage: the lifetime comes from the newest response that wrote to the cache', () => {
  const none = { h1: 0 }
  assert.equal(lastUsage([resp(1000, 1), resp(2000, 2, { h1: 0, m5: 40 }), resp(3000, 3, none)].join('\n')).ttlMs, TTL_5M_MS)
  assert.equal(lastUsage([resp(1000, 1, { h1: 0, m5: 40 }), resp(2000, 2), resp(3000, 3, none)].join('\n')).ttlMs, TTL_1H_MS)
  assert.equal(lastUsage(resp(3000, 3, { h1: 900, m5: 40 })).ttlMs, TTL_1H_MS, 'the larger share')
  assert.equal(lastUsage(resp(3000, 3, none)).ttlMs, 0)
  assert.equal(lastUsage(resp(3000, 3, { usage: { cache_creation: undefined } })).ttlMs, 0, 'a write with no lifetime recorded')
})

test('lastUsage: a compaction after the last response makes its size stale; an earlier one does not', () => {
  const cut = JSON.stringify({ type: 'system', subtype: 'compact_boundary' })
  assert.equal(lastUsage([resp(1000, 1), cut].join('\n')).compacted, true)
  assert.equal(lastUsage([cut, resp(1000, 1)].join('\n')).compacted, false)
})

test('wakeText: verdict, size, idle time and cost in one line', () => {
  assert.equal(wakeText(verdict(facts(210_000, 3 * HOUR)), NOW), 'fresh: 210k tokens, idle 3h, about $1.68 to wake')
  assert.equal(wakeText(verdict(facts(40_000, 5 * MIN)), NOW), 'wake: 40k tokens, idle 5m, under $0.01 to wake')
  assert.equal(wakeText(verdict(facts(210_000, 3 * HOUR, { model: 'x' })), NOW), 'fresh: 210k tokens, idle 3h, cost to wake unknown')
  assert.equal(wakeText(verdict(null), NOW), 'unknown: no context size in its transcript')
  assert.equal(wakeText(verdict(null, { turn: 'working' }), NOW), 'busy: working now')
  assert.equal(wakeText(null), '')
})

test('roster get and mine show the verdict, as text and JSON', async () => {
  const dir = tmpDir('zarvis-wake-cli-')
  await fsp.writeFile(path.join(dir, `${id(2)}.jsonl`), `${resp(210_000, NOW - 3 * HOUR)}\n`)
  const rec = workRec(NOW)
  const mark = (n, state) => ({ sessionId: id(n), state, at: NOW - MIN, seen: NOW - MIN, cwd: '/work/p' })
  const deps = {
    records: [rec(1), rec(2), rec(3), rec(4)],
    state: { overlays: {}, roles: {}, parked: {}, done: {} },
    roles: { [id(1)]: { role: 'manager' }, ...Object.fromEntries([2, 3, 4].map((n) => [id(n), { role: 'worker', parent: id(1) }])) },
    working: [mark(2, 'idle'), mark(3, 'working'), mark(4, 'idle')],
    deps: { findTranscript: async () => null, transcriptMeta: async () => ({}), gitBranchOf: async () => '' },
    branchOf: async () => '',
    textOf: async () => null,
    claims: [],
    claimViews: [],
    resourceViews: [],
    transcriptOf: async (sid) => path.join(dir, `${sid}.jsonl`),
  }
  const run = async (...args) => {
    const { code, out, err } = await cli(runRoster, args, { deps, now: NOW, env: {} })
    assert.equal(code, 0, err.join('\n'))
    return out.join('\n')
  }
  const text = await run('get', id(2))
  assert.match(text, /fresh: 210k tokens, idle 3h, about \$1\.68 to wake \(API-equivalent estimate\) — start fresh, unless its context is hard to rebuild \(`H` on the dashboard/)
  const one = JSON.parse(await run('get', id(2), '--json')).wake
  assert.equal(one.verdict, 'fresh')
  assert.equal(one.respondedAt, NOW - 3 * HOUR, 'the last response, not the hook or the app record')
  const mine = await run('mine', '--by', id(1))
  assert.match(mine, /\n {4}fresh: 210k tokens, idle 3h, about \$1\.68 to wake\n/)
  assert.match(mine, /\n {4}busy: working now\n/)
  assert.match(mine, /\n {4}unknown: no context size in its transcript\n/)
  const json = JSON.parse(await run('mine', '--by', id(1), '--json'))
  assert.deepEqual(Object.fromEntries(json.workers.map((w) => [w.sessionId, w.wake.verdict])), { [id(2)]: 'fresh', [id(3)]: 'busy', [id(4)]: 'unknown' })
})

test('server: the verdict is on queue rows and on tree sessions with no hook signal, and flips when the cache expires', async () => {
  const home = tmpDir('zarvis-wake-srv-')
  const desktop = tmpDir('zarvis-wake-desk-')
  const projects = tmpDir('zarvis-wake-proj-')
  await fsp.mkdir(path.join(desktop, 'a', 'b'), { recursive: true })
  await fsp.mkdir(path.join(projects, 'p'))
  await fsp.mkdir(path.join(home, 'working'))
  const now = Date.now()
  for (const n of [1, 2]) await fsp.writeFile(path.join(desktop, 'a', 'b', `local_${id(n)}.json`), JSON.stringify({ sessionId: `local_${id(n)}`, cliSessionId: id(n), title: `S${n}`, cwd: '/tmp/repo', branch: 'b', lastActivityAt: now }))
  await fsp.writeFile(path.join(home, 'working', `${id(1)}.json`), JSON.stringify({ sessionId: id(1), state: 'idle', at: now, seen: now, cwd: '/tmp/repo' }))
  await fsp.writeFile(path.join(projects, 'p', `${id(2)}.jsonl`), `${resp(210_000, now - 3 * HOUR)}\n`)
  const server = await startServer({ ZARVIS_HOME: home, ZARVIS_DESKTOP_SESSIONS: desktop, ZARVIS_CLI_PROJECTS: projects })
  try {
    const expires = Date.now() + 4000
    // Written once the server is up, so a slow start cannot use up the warm part.
    const file = path.join(projects, 'p', `${id(1)}.jsonl`)
    await fsp.writeFile(file, `${resp(120_000, expires - HOUR)}\n`)
    await fsp.writeFile(path.join(home, 'working', `${id(1)}.json`), JSON.stringify({ sessionId: id(1), state: 'idle', at: now, seen: now, cwd: '/tmp/repo', transcriptPath: file }))
    const row = async () => (await (await fetch(`${server.base}/api/queue`)).json()).queue.find((r) => r.sessionId === id(1))
    assert.equal((await row()).wake.verdict, 'wake')
    const tree = await (await fetch(`${server.base}/api/tree`)).json()
    const quiet = tree.unclassified.find((r) => r.sessionId === id(2))
    assert.equal(quiet.state, 'unknown')
    assert.equal(quiet.wake.verdict, 'fresh')
    assert.equal(quiet.ctx.label, '210k')
    await new Promise((r) => setTimeout(r, expires - Date.now() + 50))
    assert.equal((await row()).wake.verdict, 'fresh', 'nothing changed on disk')
  } finally {
    await server.stop()
  }
})

test('wakeView: short label, reason and cost in the tooltip, loud only for a session still in play', () => {
  const wake = verdict(facts(210_000, 3 * HOUR))
  const live = wakeView({ state: 'idle', wake }, NOW)
  assert.equal(live.label, 'start fresh · $1.68')
  assert.equal(live.cls, 'cv cv-fresh cv-loud')
  for (const part of [/210k tokens, cache expired/, /hard to rebuild/, /About \$1\.68 to wake \(API-equivalent estimate/, /H hands it off/, /cache expired \S*\d\d:\d\d|cache expired .+\d\d:\d\d/]) assert.match(live.title, part)
  for (const settled of [{ parked: { reason: 'x' } }, { done: true }, { archived: true }, { acknowledged: true }, { readyForReview: true }, { state: 'unknown' }]) {
    const v = wakeView({ state: 'idle', wake, ...settled }, NOW)
    assert.equal(v.loud, false, JSON.stringify(settled))
    assert.equal(v.label, 'start fresh')
  }
  assert.equal(wakeView({ state: 'idle', wake: verdict(facts(200_000, MIN)) }, NOW).label, 'quick only')
  assert.equal(wakeView({ state: 'idle', wake: verdict(facts(20_000, MIN)) }, NOW).label, 'ok to wake')
  const unknown = wakeView({ state: 'idle', wake: verdict(null) }, NOW)
  assert.equal(unknown.label, '')
  assert.equal(unknown.title, 'wake cost unknown: no context size in its transcript')
  assert.equal(wakeView({ state: 'working', wake: verdict(null, { turn: 'working' }) }, NOW).label, '')
  assert.equal(wakeView({ state: 'idle' }), null)
})
