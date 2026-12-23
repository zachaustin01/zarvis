import test from 'node:test'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { writeReport, readReport, readAllReports, clearReport, parseReport, parseStructuredReport, reportsFile, writeExtractedReport } from '../lib/reports.mjs'
import { runReport } from '../lib/reports-cli.mjs'
import { readLinks } from '../lib/links.mjs'
import { renderMine } from '../lib/roster.mjs'
import { buildLookup } from '../lib/lookup.mjs'
import { runRoster } from '../lib/roster-cli.mjs'
import { handleHook as handleAntigravityHook } from '../hooks/zarvis-antigravity-hook.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const HOOK_PATH = path.join(ROOT, 'hooks', 'zarvis-hook.mjs')

async function makeTempHome(prefix = 'zarvis-reports-test-') {
  return fsp.mkdtemp(path.join(os.tmpdir(), prefix))
}

function runClaudeHook(home, mode, payload) {
  execFileSync(process.execPath, [HOOK_PATH, mode], {
    input: JSON.stringify(payload),
    env: { ...process.env, ZARVIS_HOME: home },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
}

test('report store: writeReport, readReport, readAllReports, clearReport, and validation', async () => {
  const home = await makeTempHome()
  try {
    const id = 'worker-abc-123'
    const written = await writeReport(home, id, {
      status: 'ready_for_review',
      done: 'Implemented\n\tstructured\x07 reports',
      branch: 'fix/issue-30',
      commits: ['abc1234 Add reports store', 'def5678 Wire hooks'],
      verified: 'npm test (481/481)',
      unverified: 'nothing',
      openItems: 'none',
    }, 1730000000000)

    assert.equal(written.sessionId, id)
    assert.equal(written.status, 'ready_for_review')
    assert.equal(written.done, 'Implemented structured reports')
    assert.deepEqual(written.commits, ['abc1234 Add reports store', 'def5678 Wire hooks'])
    assert.equal(written.at, 1730000000000)

    const loaded = await readReport(home, id)
    assert.deepEqual(loaded, written)

    const all = await readAllReports(home)
    assert.deepEqual(Object.keys(all), [id])
    assert.deepEqual(all[id], written)

    // Corrupt and mismatched files are ignored safely
    await fsp.writeFile(reportsFile(home, 'bad-json'), '{not json')
    await fsp.writeFile(reportsFile(home, 'wrong-id'), JSON.stringify({ ...written, sessionId: 'other' }))
    assert.equal(await readReport(home, 'bad-json'), null)
    assert.equal(await readReport(home, 'wrong-id'), null)
    assert.equal(await readReport(home, '../escape'), null)
    assert.equal(parseReport({ status: 'bogus', done: 'x' }, id), null)
    assert.equal(parseReport({ status: 'stuck', done: '   ' }, id), null)

    await clearReport(home, id)
    assert.equal(await readReport(home, id), null)
  } finally {
    await fsp.rm(home, { recursive: true, force: true })
  }
})

test('parseStructuredReport: parses standard block, markdown variants, and enforces minimum fields', () => {
  const full = [
    'All done here.',
    '',
    'Done: Implemented structured worker reports',
    'Branch: fix/issue-30 (/tmp/worktree)',
    'Commits:',
    '- abc1234 Add report store',
    '- def5678 Wire stop hook',
    'Verified: npm test passed (490/490)',
    'Only checked in code: UI dark mode contrast',
    'Open items: none',
  ].join('\n')

  const parsed = parseStructuredReport(full)
  assert.deepEqual(parsed, {
    status: 'ready_for_review',
    done: 'Implemented structured worker reports',
    branch: 'fix/issue-30 (/tmp/worktree)',
    commits: ['abc1234 Add report store', 'def5678 Wire stop hook'],
    verified: 'npm test passed (490/490)',
    unverified: 'UI dark mode contrast',
    openItems: 'none',
  })

  // Bold markdown + Done + 1 other field
  const minimal = '**Done:** Fixed the race\n- **Verified:** unit test passed'
  assert.deepEqual(parseStructuredReport(minimal), {
    status: 'ready_for_review',
    done: 'Fixed the race',
    branch: '',
    commits: [],
    verified: 'unit test passed',
    unverified: '',
    openItems: '',
  })

  // Done alone or missing Done or empty Done -> null
  assert.equal(parseStructuredReport('Done: Only one field'), null)
  assert.equal(parseStructuredReport('Branch: main\nVerified: yes'), null)
  assert.equal(parseStructuredReport('Done:   \nVerified: yes'), null)
  assert.equal(parseStructuredReport('Just a normal assistant reply.'), null)
})

test('runReport CLI: --done, --checkpoint, --stuck, --link, get --json, clear, and refusals', async () => {
  const home = await makeTempHome()
  try {
    const logs = []
    const errs = []
    const io = { home, log: (s) => logs.push(s), err: (s) => errs.push(s) }

    // Missing session id refuses
    assert.equal(await runReport(['--done', 'Shipped'], { ...io, env: {} }), 1)
    assert.match(errs.at(-1), /cannot tell which session/)

    // --done with CLAUDE_CODE_SESSION_ID and --link
    logs.length = 0
    const code = await runReport(
      ['--done', 'Built feature', '--verified', 'npm test', '--unverified', 'nothing', '--open', 'none', '--branch', 'fix/30', '--commits', 'aaa1111 Init', '--link', 'https://example.com/pr/30'],
      { ...io, env: { CLAUDE_CODE_SESSION_ID: 'worker-cli-1' }, now: 1730000001000 },
    )
    assert.equal(code, 0)
    assert.match(logs[0], /reported \[ready_for_review\] Built feature \(\+1 link\)/)
    const links = await readLinks(home, 'worker-cli-1')
    assert.equal(links.length, 1)
    assert.equal(links[0].url, 'https://example.com/pr/30')

    // get --json
    logs.length = 0
    assert.equal(await runReport(['get', 'worker-cli-1', '--json'], io), 0)
    const got = JSON.parse(logs[0])
    assert.equal(got.sessionId, 'worker-cli-1')
    assert.equal(got.report.status, 'ready_for_review')
    assert.equal(got.report.done, 'Built feature')
    assert.equal(got.report.branch, 'fix/30')
    assert.deepEqual(got.report.commits, ['aaa1111 Init'])

    // --checkpoint and --stuck with --by
    assert.equal(await runReport(['--checkpoint', 'Phase 1 complete', '--by', 'worker-cli-1'], io), 0)
    assert.equal((await readReport(home, 'worker-cli-1')).status, 'checkpoint')

    assert.equal(await runReport(['--stuck', 'Need API credentials', '--by', 'worker-cli-1'], io), 0)
    assert.equal((await readReport(home, 'worker-cli-1')).status, 'stuck')

    // conflicting flags refuse
    assert.equal(await runReport(['--done', 'A', '--stuck', 'B', '--by', 'worker-cli-1'], io), 1)

    // clear
    assert.equal(await runReport(['clear', '--by', 'worker-cli-1'], io), 0)
    assert.equal(await readReport(home, 'worker-cli-1'), null)
  } finally {
    await fsp.rm(home, { recursive: true, force: true })
  }
})

test('Claude hook: Stop extracts structured report, respects explicit report, UserPromptSubmit clears stale, SessionEnd cleans up', async () => {
  const home = await makeTempHome()
  try {
    const id = 'claude-worker-1'
    const transcript = path.join(home, 'transcript.jsonl')
    const lines = [
      JSON.stringify({ type: 'user', message: { content: 'Fix issue 30' } }),
      JSON.stringify({
        type: 'assistant',
        message: {
          content: [
            {
              type: 'text',
              text: 'Done: Fixed issue 30\nBranch: fix/issue-30\nVerified: npm test passed\nOpen items: none',
            },
          ],
        },
      }),
    ]
    await fsp.writeFile(transcript, lines.join('\n') + '\n')

    // Stop (idle) extracts structured report
    runClaudeHook(home, 'idle', { session_id: id, hook_event_name: 'Stop', transcript_path: transcript, cwd: home })
    const extracted = await readReport(home, id)
    assert.equal(extracted?.status, 'ready_for_review')
    assert.equal(extracted?.done, 'Fixed issue 30')
    assert.equal(extracted?.verified, 'npm test passed')

    // UserPromptSubmit (start) clears stale report from prior turn
    runClaudeHook(home, 'start', { session_id: id, hook_event_name: 'UserPromptSubmit', prompt: 'Next task', cwd: home })
    assert.equal(await readReport(home, id), null)

    // Explicit report written during turn is NOT overwritten on Stop
    await writeReport(home, id, { status: 'checkpoint', done: 'Explicit checkpoint', verified: 'smoke test' })
    runClaudeHook(home, 'idle', { session_id: id, hook_event_name: 'Stop', transcript_path: transcript, cwd: home })
    const kept = await readReport(home, id)
    assert.equal(kept?.status, 'checkpoint')
    assert.equal(kept?.done, 'Explicit checkpoint')

    // SessionEnd (done) cleans up report file
    runClaudeHook(home, 'done', { session_id: id, hook_event_name: 'SessionEnd', cwd: home })
    assert.equal(fs.existsSync(reportsFile(home, id)), false)
  } finally {
    await fsp.rm(home, { recursive: true, force: true })
  }
})

test('Antigravity hook: stop extracts structured report, respects explicit report, pre_invocation clears stale', async () => {
  const home = await makeTempHome()
  const prevHome = process.env.ZARVIS_HOME
  process.env.ZARVIS_HOME = home
  try {
    const id = 'agy-worker-1111'
    const transcript = path.join(home, 'agy.jsonl')
    const lines = [
      JSON.stringify({ type: 'USER_INPUT', content: 'Implement reports' }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        content: 'Done: Implemented Antigravity report extraction\nBranch: fix/issue-30\nVerified: unit tests pass',
      }),
    ]
    await fsp.writeFile(transcript, lines.join('\n') + '\n')

    await handleAntigravityHook('stop', { conversationId: id, transcriptPath: transcript, cwd: home })
    const extracted = await readReport(home, id)
    assert.equal(extracted?.status, 'ready_for_review')
    assert.equal(extracted?.done, 'Implemented Antigravity report extraction')

    // pre_invocation clears stale report
    await handleAntigravityHook('pre_invocation', { conversationId: id, lastUserInput: 'Another turn', cwd: home })
    assert.equal(await readReport(home, id), null)

    // Explicit report is preserved on stop
    await writeReport(home, id, { status: 'stuck', done: 'Waiting on credentials' })
    await handleAntigravityHook('stop', { conversationId: id, transcriptPath: transcript, cwd: home })
    const kept = await readReport(home, id)
    assert.equal(kept?.status, 'stuck')
    assert.equal(kept?.done, 'Waiting on credentials')
  } finally {
    if (prevHome === undefined) delete process.env.ZARVIS_HOME
    else process.env.ZARVIS_HOME = prevHome
    await fsp.rm(home, { recursive: true, force: true })
  }
})

test('roster and lookup surface worker report status and summary', async () => {
  const tree = {
    interface: [],
    managers: [
      {
        sessionId: 'mgr-1',
        desktopSessionId: '',
        name: 'Manager',
        project: 'zarvis',
        branch: 'main',
        state: 'idle',
        children: [
          {
            sessionId: 'w-ready',
            desktopSessionId: '',
            name: 'Worker Ready',
            project: 'zarvis',
            branch: 'fix/30',
            state: 'idle',
            report: { status: 'ready_for_review', done: 'Implemented report store' },
          },
          {
            sessionId: 'w-stuck',
            desktopSessionId: '',
            name: 'Worker Stuck',
            project: 'zarvis',
            branch: 'fix/31',
            state: 'idle',
            report: { status: 'stuck', done: 'Missing test fixture' },
          },
        ],
      },
    ],
    orphans: [],
    unclassified: [],
    archived: [],
  }
  const md = renderMine(tree, tree.managers[0].sessionId, { now: 1730000000000 })
  assert.match(md, /Worker Ready — idle \[ready for review: Implemented report store\]/)
  assert.match(md, /Worker Stuck — idle \[stuck: Missing test fixture\]/)

  const reports = {
    'w-ready': {
      sessionId: 'w-ready',
      status: 'ready_for_review',
      done: 'Implemented report store',
      branch: 'fix/30',
      commits: [],
      verified: 'npm test',
      unverified: '',
      openItems: '',
      at: 1730000000000,
    },
  }
  const entries = await buildLookup({
    records: [
      { sessionId: 'local_1', cliSessionId: 'w-ready', title: 'Worker Ready', cwd: '/tmp/zarvis', lastActivityAt: 1730000000000 },
      { sessionId: 'local_2', cliSessionId: 'w-plain', title: 'Worker Plain', cwd: '/tmp/zarvis', lastActivityAt: 1730000000000 },
    ],
    state: { overlays: {}, parked: {}, done: {}, roles: {} },
    roles: { 'w-ready': { role: 'worker', parent: 'mgr-1' }, 'w-plain': { role: 'worker', parent: 'mgr-1' } },
    reports,
    now: 1730000000000,
    branchOf: async () => 'fix/30',
  })
  const ready = entries.find((e) => e.sessionId === 'w-ready')
  const plain = entries.find((e) => e.sessionId === 'w-plain')
  assert.equal(ready?.report?.done, 'Implemented report store')
  assert.equal(plain?.report, null)

  const logs = []
  const rc = await runRoster(['get', 'w-ready', '--json'], {
    deps: {
      records: [{ sessionId: 'local_1', cliSessionId: 'w-ready', title: 'Worker Ready', cwd: '/tmp/zarvis', lastActivityAt: 1730000000000 }],
      deleted: new Set(),
      state: { overlays: {}, parked: {}, done: {}, roles: {} },
      antigravity: [],
      roles: { 'w-ready': { role: 'worker', parent: 'mgr-1' } },
      markers: [],
      working: [],
      tasks: {},
      links: {},
      reports,
      schedules: {},
      projectTags: {},
      claims: [],
      textOf: async () => ({ prompt: '', reply: '' }),
    },
    log: (s) => logs.push(s),
    err: () => {},
  })
  assert.equal(rc, 0)
  assert.equal(JSON.parse(logs[0]).report.done, 'Implemented report store')
})

test('a later turn replaces an extracted report, never one the session wrote', async () => {
  const home = await makeTempHome()
  const id = 'aaaaaaaa-1111-4111-8111-111111111111'
  const block = (done) => `Done: ${done}\nBranch: main`
  await writeExtractedReport(home, id, block('first'))
  await writeExtractedReport(home, id, 'no block in this follow-up')
  await writeExtractedReport(home, id, block('second'))
  assert.equal((await readReport(home, id)).done, 'second')
  await writeReport(home, id, { status: 'checkpoint', done: 'by hand' })
  await writeExtractedReport(home, id, block('third'))
  assert.equal((await readReport(home, id)).done, 'by hand')
  await fsp.rm(home, { recursive: true, force: true })
})

test('Antigravity: only a new turn clears the report, not each model call', async () => {
  const home = await makeTempHome()
  process.env.ZARVIS_HOME = home
  const id = 'aaaaaaaa-2222-4222-8222-222222222222'
  const invoke = (invocationNum) => handleAntigravityHook('pre_invocation', { conversationId: id, invocationNum })
  await invoke(0)
  await writeReport(home, id, { status: 'checkpoint', done: 'mid-turn' })
  await invoke(1)
  assert.ok(await readReport(home, id))
  await invoke(0) // the next prompt
  assert.equal(await readReport(home, id), null)
  delete process.env.ZARVIS_HOME
  await fsp.rm(home, { recursive: true, force: true })
})

test('report with an unusable --link saves nothing and exits 1', async () => {
  const home = await makeTempHome()
  const errors = []
  const code = await runReport(['--done', 'Shipped', '--link', 'https://ok.example/1', '--link', 'bad url', '--by', 'worker-cli-1'], { home, env: {}, log: () => assert.fail('nothing was saved'), err: (s) => errors.push(s) })
  assert.equal(code, 1)
  assert.match(errors[0], /not a safe link/)
  assert.equal(await readReport(home, 'worker-cli-1'), null)
  assert.deepEqual(await readLinks(home, 'worker-cli-1'), [])
})
