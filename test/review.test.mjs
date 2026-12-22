// Ready for review (lib/review.mjs): the lifecycle rule, the card summary, notification dedupe, and the hook facts it
// reads (recap, last text, promptAt, `Reporting: manager needed`). Synthetic transcripts and a temp ZARVIS_HOME only.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { readyForReview, reviewSummary, annotateReview, reviewDedupeKey } from '../lib/review.mjs'
import { diffActionableNotifications, appendNotifications, clearNotifications, readNotifications } from '../lib/notifications.mjs'
import { buildQueue } from '../lib/queue.mjs'
import { readMarkers } from '../lib/markers.mjs'
import { renderRoster } from '../lib/roster.mjs'
import { formatEntry } from '../lib/roster-cli.mjs'
import { wrapUpRecap, turnSummary, isAutomatedPrompt, buildRoleTag } from '../hooks/zarvis-hook.mjs'

const HOOK = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'hooks', 'zarvis-hook.mjs')
const W = 'aaaaaaaa-1111-4111-8111-000000000001'
const M = 'bbbbbbbb-2222-4222-8222-000000000002'
const C = 'cccccccc-3333-4333-8333-000000000003'
const NOW = 1_800_000_000_000

const worker = (over = {}) => ({ sessionId: W, role: 'worker', managerId: M, state: 'idle', since: NOW - 1000, parked: null, done: false, report: null, pr: [], tasks: { count: 0, items: [] }, ...over })
const one = (row, roles) => annotateReview([row], { roles })[0]
// The queue's section, as public/app.js sectionOf decides it from the server's fields.
const section = (r) => (r.state === 'blocked' && r.parked ? 'parked_blocked' : r.readyForReview ? 'ready_for_review' : r.state)

// --- the issue's test table ---

test('idle worker, no report: ready for review, summary from its last text', () => {
  const r = one(worker({ lastText: 'All set.' }))
  assert.equal(r.readyForReview, true)
  assert.equal(section(r), 'ready_for_review')
  assert.equal(r.reviewSummary, 'All set.')
  assert.equal(one(worker()).readyForReview, true, 'nothing written at all still counts')
  assert.equal(one(worker()).reviewSummary, '')
})

test('idle worker with report: ready for review, the report summary wins over recap and text', () => {
  const r = one(worker({ report: { status: 'ready_for_review', done: 'Shipped the fix' }, recap: 'recap', lastText: 'text' }))
  assert.equal(r.readyForReview, true)
  assert.equal(r.reviewSummary, 'Shipped the fix')
})

test('idle worker with recap only: ready for review, recap summary (before last text)', () => {
  const r = one(worker({ recap: 'The branch is ready; nothing pushed.', lastText: 'Here is what I did…' }))
  assert.equal(r.readyForReview, true)
  assert.equal(r.reviewSummary, 'The branch is ready; nothing pushed.')
  assert.equal(reviewSummary({ recap: '', lastText: 'x' }), 'x')
})

test('worker whose wrap_up asked a question: Needs you, not ready', () => {
  const r = one(worker({ state: 'blocked', kind: 'question', recap: 'r' }))
  assert.equal(r.readyForReview, false)
  assert.equal(section(r), 'blocked')
})

test('parked or done worker: not ready', () => {
  assert.equal(one(worker({ parked: { reason: 'x', parkedAt: NOW } })).readyForReview, false)
  assert.equal(one(worker({ done: true })).readyForReview, false)
})

test('worker with background tasks and no report: not ready; with a report it is', () => {
  const busy = { state: 'working', workingVia: 'tasks', tasks: { count: 1, items: [{ kind: 'shell', label: 'x', startedAt: NOW }] } }
  assert.equal(one(worker(busy)).readyForReview, false)
  assert.equal(section(one(worker(busy))), 'working')
  assert.equal(one(worker({ ...busy, report: { status: 'ready_for_review', done: 'd' } })).readyForReview, true)
  assert.equal(one(worker({ state: 'working' })).readyForReview, false, 'a turn in progress is never ready')
})

test('worker briefed `Reporting: manager needed`: not ready (from the role registry or the row)', () => {
  assert.equal(one(worker(), { [W]: { role: 'worker', parent: M, reporting: 'manager' } }).readyForReview, false)
  assert.equal(one(worker({ reporting: 'manager' })).readyForReview, false)
  assert.equal(one(worker({ reporting: 'manager', report: { status: 'ready_for_review', done: 'd' } })).readyForReview, false)
})

test('worker waiting on a child session: not ready until the child is idle', () => {
  const child = (state) => ({ sessionId: C, role: 'worker', managerId: W, state, parked: null, done: false })
  for (const state of ['working', 'blocked', 'waiting_on_child']) {
    const rows = annotateReview([worker(), child(state)])
    assert.equal(rows[0].readyForReview, false, state)
  }
  assert.equal(annotateReview([worker(), child('idle')])[0].readyForReview, true)
  assert.equal(annotateReview([worker(), { ...child('working'), parked: { parkedAt: 1 } }])[0].readyForReview, true, 'a parked child is not waited on')
})

test('scheduled task runs: only the newest run of a task is ready; earlier idle runs fold into it', () => {
  const run = (sessionId, runAt, over = {}) => worker({ sessionId, task: 'nightly-check', runAt, ...over })
  const rows = annotateReview([run(W, 100), run(C, 200)])
  assert.deepEqual(rows.map((r) => r.readyForReview), [false, true])
  // From the role registry (queue rows carry no task of their own).
  const viaRoles = annotateReview([worker(), worker({ sessionId: C })], { roles: { [W]: { role: 'worker', task: 'nightly-check', runAt: 100 }, [C]: { role: 'worker', task: 'nightly-check', runAt: 200 } } })
  assert.deepEqual(viaRoles.map((r) => r.readyForReview), [false, true])
  // A newer run that is still working folds the finished one too (as foldScheduledRuns does): the newest run is the one reviewed.
  assert.equal(annotateReview([run(W, 100), run(C, 200, { state: 'working' })])[0].readyForReview, false)
  // Runs of different tasks are independent, and an untasked worker is unaffected.
  assert.deepEqual(annotateReview([run(W, 100), worker({ sessionId: C, task: 'other', runAt: 300 }), worker({ sessionId: M })]).map((r) => r.readyForReview), [true, true, true])
})

test('managers, the interface and unclassified sessions keep the old rule', () => {
  for (const role of ['manager', 'interface', 'unclassified']) {
    const base = { sessionId: M, role, state: 'idle', parked: null, done: false, pr: [], lastText: 'said something' }
    assert.equal(one(base).readyForReview, false, `${role}: idle, no report -> Idle`)
    assert.equal(section(one(base)), 'idle')
    assert.equal(one(base).reviewSummary, '', `${role}: no recap/last text on a session that is not ready`)
    assert.equal(one({ ...base, report: { status: 'ready_for_review', done: 'd' } }).readyForReview, true)
    assert.equal(one({ ...base, pr: [{ status: 'ready_to_merge' }] }).readyForReview, true)
    assert.equal(one({ ...base, state: 'working', workingVia: 'workers' }).readyForReview, false)
  }
})

test('a stuck or checkpoint report keeps its status on a ready worker', () => {
  const r = one(worker({ report: { status: 'stuck', done: 'Blocked on creds' } }))
  assert.equal(r.readyForReview, true)
  assert.equal(r.report.status, 'stuck')
  const tree = { interface: [], archived: [], managers: [{ name: 'Mgr', sessionId: M, state: 'idle', children: [r, { ...one(worker({ sessionId: C, recap: 'Recap line' })), name: 'W2' }].map((x) => ({ name: 'W', ...x })) }], orphans: [], unclassified: [] }
  const md = renderRoster(tree, [], NOW)
  assert.match(md, /\[stuck: Blocked on creds\]/)
  assert.match(md, /W2 — idle \[ready for review: Recap line\]/)
})

test('readyForReview tolerates junk', () => {
  assert.equal(readyForReview(null), false)
  assert.deepEqual(annotateReview(null), [])
})

test('the roster CLI flags a ready worker and quotes its summary', () => {
  const e = { name: 'W', role: 'worker', running: 'live', state: 'idle', sessionId: W, desktopSessionId: '', readyForReview: true, reviewSummary: 'Recap line', links: [], schedules: [] }
  const out = formatEntry(e, NOW)
  assert.match(out, /— ready for review/)
  assert.match(out, /review: Recap line/)
  assert.doesNotMatch(formatEntry({ ...e, readyForReview: false }, NOW), /ready for review/)
})

// --- notifications ---

const tmp = () => fsp.mkdtemp(path.join(os.tmpdir(), 'zarvis-review-'))

test('notifications: once per idle period, not again for a worker the user has not acted on', async () => {
  const home = await tmp()
  const P1 = NOW - 60_000
  const ready = (since, promptAt) => one(worker({ since, promptAt, name: 'W', lastText: 'done' }))
  const working = (promptAt) => one(worker({ state: 'working', since: NOW, promptAt }))
  const tickAll = async (prev, next) => (await appendNotifications(home, diffActionableNotifications({ prevRows: prev, nextRows: next, now: NOW }), { now: NOW })).added

  // Finished: one notification.
  const a = ready(NOW - 100, P1)
  assert.equal((await tickAll([working(P1)], [a])).length, 1)
  // Still sitting there: nothing new.
  assert.equal((await tickAll([a], [a])).length, 0)
  // A background task notification starts a follow-up turn (same promptAt), then it goes idle again: no repeat.
  const b = ready(NOW + 500, P1)
  assert.equal((await tickAll([a], [working(P1)])).length, 0)
  assert.equal((await tickAll([working(P1)], [b])).length, 0)
  // The user clears the Notification Center while the worker sits there: it does not come back.
  await clearNotifications(home, { all: true })
  assert.equal((await tickAll([b], [b])).length, 0)
  // The user sends a follow-up: a new idle period notifies once more.
  const P2 = NOW + 1000
  const c = ready(NOW + 2000, P2)
  const added = await tickAll([working(P2)], [c])
  assert.equal(added.length, 1)
  assert.equal(added[0].kind, 'ready_for_review')
  assert.equal(added[0].detail, 'done')
  assert.equal((await readNotifications(home)).length, 1)
})

test('notifications: the first scan after a start announces nothing already ready; a worker that gets ready later notifies once', async () => {
  const home = await tmp()
  const tickAll = async (prev, next) => (await appendNotifications(home, diffActionableNotifications({ prevRows: prev, nextRows: next, now: NOW }), { now: NOW })).added
  const ready = (sessionId, promptAt) => one(worker({ sessionId, promptAt, name: 'W' }))
  const waiting = [ready(W, NOW - 5), ready(C, NOW - 6), ready('dddddddd-4444-4444-8444-000000000004', NOW - 7)]
  // The server starts with no previous rows (null): three workers already waiting give no burst.
  assert.equal((await tickAll(null, waiting)).length, 0)
  // ...and the next tick, with them unchanged, gives none either.
  assert.equal((await tickAll(waiting, waiting)).length, 0)
  // A worker that finishes after the start notifies once.
  const late = 'eeeeeeee-5555-4555-8555-000000000005'
  const before = [...waiting, one(worker({ sessionId: late, state: 'working', promptAt: NOW - 1 }))]
  const after = [...waiting, ready(late, NOW - 1)]
  const added = await tickAll(before, after)
  assert.deepEqual(added.map((n) => n.sessionId), [late])
  assert.equal((await tickAll(after, after)).length, 0)
  // An empty previous list is a real scan (nothing was listed): a ready worker in it is news.
  assert.equal(diffActionableNotifications({ prevRows: [], nextRows: [ready(W, NOW + 9)], now: NOW }).filter((n) => n.kind === 'ready_for_review').length, 1)
})

test('notifications: the first scan still reports the other kinds', () => {
  const blocked = { sessionId: W, role: 'worker', state: 'blocked', since: NOW - 60_000, waitMs: 60_000, name: 'W', kind: 'question', prompt: 'Merge?' }
  const wake = { sessionId: C, role: 'worker', state: 'idle', wakeReady: true, parked: { reason: 'r', parkedAt: 1, wake: { type: 'date', value: '2026-01-01' } }, name: 'C' }
  const kinds = diffActionableNotifications({ prevRows: null, nextRows: [blocked, wake], now: NOW }).map((n) => n.kind).sort()
  assert.deepEqual(kinds, ['blocked', 'wake_ready'])
})

test('notifications: managers and workers that are not ready never notify ready_for_review', () => {
  const quiet = [
    one({ sessionId: M, role: 'manager', state: 'idle', parked: null, done: false, pr: [], lastText: 'x', report: { status: 'ready_for_review', done: 'd' } }),
    one(worker({ sessionId: C, reporting: 'manager' })),
    one(worker({ sessionId: C, parked: { parkedAt: 1 } })),
  ]
  assert.deepEqual(diffActionableNotifications({ prevRows: [], nextRows: quiet, now: NOW }).filter((n) => n.kind === 'ready_for_review'), [])
})

test('reviewDedupeKey: one key per user prompt, falling back to the idle time; stuck gets its own', () => {
  assert.equal(reviewDedupeKey({ sessionId: W, promptAt: 5, since: 9 }), `ready_for_review:${W}:p5`)
  assert.equal(reviewDedupeKey({ sessionId: W, since: 9 }), `ready_for_review:${W}:9`)
  assert.equal(reviewDedupeKey({ sessionId: W, promptAt: 5, report: { status: 'stuck' } }), `ready_for_review:${W}:p5:stuck`)
})

// --- hook facts ---

const user = (text) => JSON.stringify({ type: 'user', message: { role: 'user', content: text } })
const toolResult = (id) => JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } })
const say = (text) => JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } })
const wrapUp = (input, id = 'wu1') => JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'mcp__ccd_turn__wrap_up', input }] } })
const sidechain = (text) => JSON.stringify({ type: 'assistant', isSidechain: true, message: { role: 'assistant', content: [{ type: 'text', text }] } })

test('wrapUpRecap and turnSummary read the current turn only', () => {
  const tail = [user('first task'), wrapUp({ recap: 'Old recap' }, 'a'), toolResult('a'), user('follow-up'), say('Working on it'), wrapUp({ recap: 'New  recap\nline two' }), toolResult('wu1'), say('Final words.'), sidechain('ignored')].join('\n')
  assert.equal(wrapUpRecap(tail), 'New  recap\nline two')
  assert.deepEqual(turnSummary(tail), { recap: 'New recap line two', lastText: 'Final words.' })
  assert.equal(wrapUpRecap([wrapUp({ recap: 'Old' }), user('new prompt'), say('hi')].join('\n')), '', 'an older turn\'s recap never counts')
  assert.equal(turnSummary(say('x'.repeat(1000))).lastText.length, 300)
})

test('isAutomatedPrompt: task notifications and app events, not the user', () => {
  assert.equal(isAutomatedPrompt({ prompt: '<task-notification>\n<task-id>x</task-id></task-notification>' }), true)
  assert.equal(isAutomatedPrompt({ prompt: '<system-reminder>r</system-reminder>\n<side-sessions-event>x</side-sessions-event>' }), true)
  assert.equal(isAutomatedPrompt({ prompt: 'please look at <task-notification>' }), false)
  assert.equal(isAutomatedPrompt({ prompt: 'fix the bug' }), false)
  // A manager's message is new work for the worker (an answer to its question, review feedback): a new review period.
  assert.equal(isAutomatedPrompt({ prompt: '<cross-session-message from="local_x">Use option B</cross-session-message>' }), false)
  assert.equal(isAutomatedPrompt({}), false)
})

test('buildRoleTag records `Reporting: manager needed` for a worker brief only', () => {
  const brief = (role, line) => ({ session_id: W, prompt: `[zarvis: role=${role}${role === 'worker' ? ` parent=${M}` : ''}]\n\nDo the thing.\n\n${line}\n` })
  assert.equal(buildRoleTag(brief('worker', 'Reporting: manager needed')).reporting, 'manager')
  assert.equal(buildRoleTag(brief('worker', '**Reporting:** manager needed')).reporting, 'manager')
  assert.equal(buildRoleTag(brief('worker', 'Reporting: user review')).reporting, undefined)
  assert.equal(buildRoleTag(brief('worker', 'Say "Reporting: manager needed" if unsure')).reporting, undefined, 'only a line of its own')
  assert.equal(buildRoleTag(brief('manager', 'Reporting: manager needed')).reporting, undefined)
})

async function hookWorld() {
  const root = await tmp()
  const home = path.join(root, '.zarvis')
  const transcript = path.join(root, 'transcript.jsonl')
  // Node 22 prints an ExperimentalWarning when node:sqlite loads; the check below is for the hook's own output.
  const env = { ...process.env, HOME: root, ZARVIS_HOME: home, NODE_NO_WARNINGS: '1' }
  const run = (mode, payload) => {
    const r = spawnSync(process.execPath, [HOOK, mode], { input: JSON.stringify({ session_id: W, cwd: root, transcript_path: transcript, ...payload }), env, encoding: 'utf8', timeout: 8000 })
    assert.equal(r.status, 0)
    assert.equal(r.stdout + r.stderr, '')
  }
  const write = (lines) => fsp.writeFile(transcript, lines.join('\n') + '\n')
  const marker = async () => JSON.parse(await fsp.readFile(path.join(home, 'working', `${W}.json`), 'utf8'))
  const report = () => fsp.readFile(path.join(home, 'reports', `${W}.json`), 'utf8').then(JSON.parse, () => null)
  const deps = { findTranscript: async () => null, transcriptMeta: async () => ({}), gitBranchOf: async () => '' }
  // The queue row the server would build from the hook's markers, with its role and report, then the rule.
  const row = async (roles = {}) => {
    const records = [{ sessionId: 'local_w', cliSessionId: W, title: 'Worker', cwd: root, originCwd: root, branch: 'b' }]
    const markers = await readMarkers(path.join(home, 'blocked'))
    const working = await readMarkers(path.join(home, 'working'))
    const [r] = await buildQueue({ markers, working, records, now: Date.now(), deps })
    return one({ ...r, role: 'worker', managerId: M, parked: null, done: false, report: await report(), pr: [] }, roles)
  }
  return { home, run, write, marker, report, row }
}

test('hook: a final Done: block becomes the report and the card summary', async () => {
  const h = await hookWorld()
  h.run('start', { hook_event_name: 'UserPromptSubmit', prompt: `[zarvis: role=worker parent=${M}]\nDo it.\nReporting: user review` })
  await h.write([user('Do it.'), say('Done: Fixed the parser\nBranch: fix/parser\nVerified: npm test passes')])
  h.run('idle', { hook_event_name: 'Stop' })
  assert.equal((await h.report()).done, 'Fixed the parser')
  const r = await h.row()
  assert.equal(r.readyForReview, true)
  assert.equal(r.reviewSummary, 'Fixed the parser')
  const tag = JSON.parse(await fsp.readFile(path.join(h.home, 'roles', `${W}.json`), 'utf8'))
  assert.equal(tag.reporting, undefined)
})

test('hook: recap only, then text only, each becomes the summary of a ready worker', async () => {
  const h = await hookWorld()
  h.run('start', { hook_event_name: 'UserPromptSubmit', prompt: 'Do it.' })
  await h.write([user('Do it.'), say('Finished.'), wrapUp({ recap: 'Parser fixed; nothing pushed.' }), toolResult('wu1')])
  h.run('idle', { hook_event_name: 'Stop' })
  assert.equal(await h.report(), null)
  let r = await h.row()
  assert.equal(r.readyForReview, true)
  assert.equal(r.reviewSummary, 'Parser fixed; nothing pushed.')
  // An app restart's SessionStart reads no transcript: the summary stays.
  h.run('idle', { hook_event_name: 'SessionStart' })
  assert.equal((await h.marker()).recap, 'Parser fixed; nothing pushed.')

  h.run('start', { hook_event_name: 'UserPromptSubmit', prompt: 'And the docs?' })
  await h.write([user('Do it.'), say('Finished.'), user('And the docs?'), say('Docs updated too.')])
  h.run('idle', { hook_event_name: 'Stop' })
  r = await h.row()
  assert.equal(r.readyForReview, true)
  assert.equal(r.reviewSummary, 'Docs updated too.')
  assert.equal((await h.marker()).recap, undefined, 'the old recap is gone with the old turn')
})

test('hook: a new prompt after a finished turn is Working, then ready again on Stop', async () => {
  const h = await hookWorld()
  h.run('start', { hook_event_name: 'UserPromptSubmit', prompt: 'Do it.' })
  await h.write([user('Do it.'), say('Done.')])
  h.run('idle', { hook_event_name: 'Stop' })
  assert.equal((await h.row()).readyForReview, true)
  const first = (await h.marker()).promptAt
  assert.ok(first > 0)
  await new Promise((r) => setTimeout(r, 5))
  h.run('start', { hook_event_name: 'UserPromptSubmit', prompt: 'One more thing' })
  let r = await h.row()
  assert.equal(r.state, 'working')
  assert.equal(r.readyForReview, false)
  assert.ok(r.promptAt > first, 'a prompt from the user starts a new review period')
  h.run('work', { hook_event_name: 'PostToolUse', tool_name: 'Read', tool_input: {} })
  assert.equal((await h.marker()).promptAt, r.promptAt, 'tool calls keep the prompt time')
  await h.write([user('Do it.'), say('Done.'), user('One more thing'), say('Also done.')])
  h.run('idle', { hook_event_name: 'Stop' })
  r = await h.row()
  assert.equal(r.readyForReview, true)
  assert.equal(r.reviewSummary, 'Also done.')
})

test('hook: a follow-up a task notification starts keeps the report and the prompt time', async () => {
  const h = await hookWorld()
  h.run('start', { hook_event_name: 'UserPromptSubmit', prompt: 'Do it.' })
  await h.write([user('Do it.'), say('Done: Built it\nVerified: tests pass')])
  h.run('idle', { hook_event_name: 'Stop' })
  const promptAt = (await h.marker()).promptAt
  const note = '<task-notification>\n<task-id>bx1</task-id>\n<status>completed</status>\n</task-notification>'
  h.run('start', { hook_event_name: 'UserPromptSubmit', prompt: note })
  assert.equal((await h.report()).done, 'Built it', 'not cleared by an injected prompt')
  assert.equal((await h.marker()).promptAt, promptAt)
  await h.write([user('Do it.'), say('Done: Built it\nVerified: tests pass'), user(note), say('The background build finished cleanly.')])
  h.run('idle', { hook_event_name: 'Stop' })
  const r = await h.row()
  assert.equal(r.readyForReview, true)
  assert.equal(r.reviewSummary, 'Built it')
  assert.equal(r.promptAt, promptAt)
  assert.equal(reviewDedupeKey(r), `ready_for_review:${W}:p${promptAt}`, 'same key: no second notification')
})

test('hook: a wrap_up with a question is Needs you, never ready', async () => {
  const h = await hookWorld()
  h.run('start', { hook_event_name: 'UserPromptSubmit', prompt: 'Do it.' })
  await h.write([user('Do it.'), wrapUp({ recap: 'Done.', ask: 'Merge it?' })])
  h.run('idle', { hook_event_name: 'Stop' })
  const r = await h.row()
  assert.equal(r.state, 'blocked')
  assert.equal(r.readyForReview, false)
  assert.equal(section(r), 'blocked')
})

test('hook: a worker briefed `Reporting: manager needed` is recorded from the first prompt and is never ready', async () => {
  const h = await hookWorld()
  h.run('start', { hook_event_name: 'UserPromptSubmit', prompt: `[zarvis: role=worker parent=${M}]\nDo it.\n\nReporting: manager needed\n` })
  const tag = JSON.parse(await fsp.readFile(path.join(h.home, 'roles', `${W}.json`), 'utf8'))
  assert.equal(tag.reporting, 'manager')
  await h.write([user('Do it.'), say('Finished.')])
  h.run('idle', { hook_event_name: 'Stop' })
  const r = await h.row({ [W]: { role: tag.role, parent: tag.parent, reporting: tag.reporting } })
  assert.equal(r.state, 'idle')
  assert.equal(r.readyForReview, false)
})
