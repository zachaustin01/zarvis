import { test } from 'node:test'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import path from 'node:path'

import {
  parseScmUrl,
  fetchGitHubFacts,
  allowedHosts,
  isHostAllowed,
  scmEnabled,
  deriveScmStatus,
  createScmObserver,
  readScmCache,
  prSummariesForLinks,
  formatScmRosterTags,
} from '../lib/scm.mjs'
import { prEvents, autoEventsFor, scmTransitionEvent } from '../lib/events.mjs'
import { WAKE_TYPES, isWakeReady, lifecycleOf } from '../lib/lifecycle.mjs'
import { cleanPark, readState } from '../lib/state.mjs'
import { runPark } from '../lib/park-cli.mjs'
import { buildLookup } from '../lib/lookup.mjs'
import { renderMine } from '../lib/roster.mjs'
import { tmpDir } from './helpers/tmp.mjs'

async function mkHome() {
  return tmpDir('zarvis-scm-test-')
}

test('parseScmUrl parses GitHub PR and GitLab MR URLs (including nested groups and self-managed hosts)', () => {
  assert.deepEqual(parseScmUrl('https://github.com/acme/widget/pull/42/files'), {
    url: 'https://github.com/acme/widget/pull/42',
    provider: 'github',
    host: 'github.com',
    owner: 'acme',
    repo: 'widget',
    number: 42,
  })
  assert.deepEqual(parseScmUrl('https://gitlab.example.com/group/sub/repo/-/merge_requests/17/diffs'), {
    url: 'https://gitlab.example.com/group/sub/repo/-/merge_requests/17',
    provider: 'gitlab',
    host: 'gitlab.example.com',
    projectPath: 'group/sub/repo',
    number: 17,
  })
  assert.equal(parseScmUrl('https://github.com/acme/widget/issues/12'), null)
  assert.equal(parseScmUrl('file:///tmp/report.html'), null)
  assert.equal(parseScmUrl('not a url'), null)
})

test('host allowlist defaults to github.com and gitlab.com and opts in via state or env', () => {
  const def = allowedHosts({}, {})
  assert.equal(isHostAllowed('github.com', def), true)
  assert.equal(isHostAllowed('gitlab.com', def), true)
  assert.equal(isHostAllowed('git.corp.example', def), false)

  const combined = allowedHosts(
    { scmAllowedHosts: ['ghe.example.com'] },
    { ZARVIS_SCM_HOSTS: 'gitlab.example.com, GHE2.example.com' },
  )
  assert.equal(isHostAllowed('ghe.example.com', combined), true)
  assert.equal(isHostAllowed('gitlab.example.com', combined), true)
  assert.equal(isHostAllowed('ghe2.example.com', combined), true)
  assert.equal(isHostAllowed('evil.example.com', combined), false)
})

test('scmEnabled respects ZARVIS_SCM_POLL=0 and state.scmPoll=false', () => {
  assert.equal(scmEnabled({}, {}), true)
  assert.equal(scmEnabled({ scmPoll: false }, {}), false)
  assert.equal(scmEnabled({}, { ZARVIS_SCM_POLL: '0' }), false)
})

test('deriveScmStatus follows exact precedence order', () => {
  const base = {
    url: 'https://github.com/acme/app/pull/1',
    provider: 'github',
    number: 1,
    state: 'open',
    draft: false,
    ci: 'pass',
    failingChecks: [],
    unresolvedThreads: 0,
    changesRequested: false,
    approved: true,
    conflicts: false,
    mergeable: true,
  }
  assert.equal(deriveScmStatus({ ...base, state: 'merged', ci: 'fail', conflicts: true }), 'merged')
  assert.equal(deriveScmStatus({ ...base, state: 'closed', ci: 'fail', conflicts: true }), 'closed')
  assert.equal(deriveScmStatus({ ...base, ci: 'fail', conflicts: true, changesRequested: true }), 'ci_failed')
  assert.equal(deriveScmStatus({ ...base, conflicts: true, changesRequested: true, unresolvedThreads: 2 }), 'conflicts')
  assert.equal(deriveScmStatus({ ...base, changesRequested: true, unresolvedThreads: 2, draft: true }), 'changes_requested')
  assert.equal(deriveScmStatus({ ...base, unresolvedThreads: 2, draft: true, ci: 'pending' }), 'unresolved')
  assert.equal(deriveScmStatus({ ...base, draft: true, ci: 'pending' }), 'draft')
  assert.equal(deriveScmStatus({ ...base, ci: 'pending' }), 'ci_pending')
  assert.equal(deriveScmStatus({ ...base }), 'ready_to_merge')
  assert.equal(deriveScmStatus({ ...base, ci: 'none', approved: false }), 'open')
})

test('observer rejects unallowlisted hosts without invoking CLI, polls allowlisted GitHub/GitLab, caches facts, and deduplicates transition events', async () => {
  const home = await mkHome()
  const calls = []
  const events = []
  let now = 1_700_000_000_000
  let ghChecksState = 'failure'

  const execFileFn = async (cmd, args) => {
    calls.push([cmd, ...args])
    const joined = args.join(' ')
    if (cmd === 'gh') {
      if (joined.includes('/pulls/10/reviews')) {
        return { stdout: JSON.stringify([{ user: { login: 'rev1' }, state: 'APPROVED' }]) }
      }
      if (joined.includes('/pulls/10')) {
        return {
          stdout: [
            'HTTP/2 200',
            'ETag: "pr-etag-1"',
            '',
            JSON.stringify({
              state: 'open',
              draft: false,
              mergeable: true,
              mergeable_state: 'clean',
              head: { sha: 'abc123' },
            }),
          ].join('\r\n'),
        }
      }
      if (joined.includes('/check-runs')) {
        return {
          stdout: JSON.stringify({
            check_runs: [
              { name: 'unit-tests', status: 'completed', conclusion: ghChecksState },
              { name: 'lint', status: 'completed', conclusion: 'success' },
            ],
          }),
        }
      }
    }
    if (cmd === 'glab') {
      if (joined.includes('/discussions')) {
        return { stdout: JSON.stringify([{ notes: [{ resolvable: true, resolved: false }] }]) }
      }
      if (joined.includes('/approvals')) {
        return { stdout: JSON.stringify({ approved: false, approvals_left: 1, approved_by: [] }) }
      }
      if (joined.includes('/merge_requests/5')) {
        return {
          stdout: JSON.stringify({
            state: 'opened',
            draft: false,
            has_conflicts: false,
            merge_status: 'can_be_merged',
            head_pipeline: { id: 99, status: 'success' },
          }),
        }
      }
    }
    throw new Error(`unexpected call: ${cmd} ${args.join(' ')}`)
  }

  const observer = createScmObserver({
    home,
    env: { ZARVIS_SCM_HOSTS: 'gitlab.corp.local' },
    execFileFn,
    nowFn: () => now,
    readStateFn: async () => ({ done: { doneSess: true } }),
    readLinksFn: async () => ({
      sess1: [
        { url: 'https://github.com/acme/repo/pull/10', label: 'PR #10' },
        { url: 'https://untrusted.example.com/x/y/pull/99', label: 'PR #99' },
      ],
      sess2: [
        { url: 'https://gitlab.corp.local/team/svc/-/merge_requests/5', label: 'MR !5' },
      ],
      doneSess: [
        { url: 'https://github.com/acme/repo/pull/77', label: 'PR #77' },
      ],
    }),
    onTransition: async (t) => {
      const ev = scmTransitionEvent(t, now)
      if (ev) events.push(ev)
    },
  })

  await observer.pollOnce()

  // Untrusted host and done session must never be queried
  assert.equal(calls.some((c) => c.join(' ').includes('untrusted.example.com')), false)
  assert.equal(calls.some((c) => c.join(' ').includes('pulls/77')), false)
  // Self-managed GitLab uses --hostname
  assert.equal(calls.some((c) => c[0] === 'glab' && c.includes('--hostname') && c.includes('gitlab.corp.local')), true)

  // Only ci_failed emits on first poll (unresolved is not in SCM_EVENT_STATES)
  assert.equal(events.length, 1)
  assert.equal(events[0].kind, 'warn')
  assert.match(events[0].text, /PR #10 CI failed \(unit-tests\)/)

  // Cache file written atomically
  const disk = await readScmCache(home)
  assert.equal(disk['https://github.com/acme/repo/pull/10'].ci, 'fail')
  assert.deepEqual(disk['https://github.com/acme/repo/pull/10'].failingChecks, ['unit-tests'])
  assert.equal(disk['https://gitlab.corp.local/team/svc/-/merge_requests/5'].unresolvedThreads, 1)

  // Second poll with unchanged state does not duplicate event
  now += 60_000
  await observer.pollOnce()
  assert.equal(events.length, 1)

  // When CI turns green, transitions to ready_to_merge
  ghChecksState = 'success'
  now += 60_000
  await observer.pollOnce()
  assert.equal(events.length, 2)
  assert.equal(events[1].kind, 'info')
  assert.match(events[1].text, /PR #10 ready to merge/)
})

test('observer applies cooldown on HTTP 429 and ENOENT without crashing', async () => {
  const home = await mkHome()
  let calls = 0
  let now = 1_700_000_000_000
  const observer = createScmObserver({
    home,
    env: {},
    nowFn: () => now,
    readStateFn: async () => ({}),
    readLinksFn: async () => ({
      s1: [{ url: 'https://github.com/acme/repo/pull/1', label: 'PR #1' }],
      s2: [{ url: 'https://gitlab.com/acme/repo/-/merge_requests/2', label: 'MR !2' }],
    }),
    execFileFn: async (cmd) => {
      calls++
      if (cmd === 'gh') {
        throw Object.assign(new Error('HTTP 429'), { stderr: 'API rate limit exceeded Retry-After: 120' })
      }
      throw Object.assign(new Error('spawn glab ENOENT'), { code: 'ENOENT' })
    },
  })

  await observer.pollOnce()
  assert.equal(calls, 2)
  assert.equal(observer.getCooldowns().has('github:github.com'), true)
  assert.equal(observer.getCooldowns().has('gitlab:gitlab.com'), true)

  // Subsequent poll during cooldown makes 0 CLI calls
  now += 30_000
  await observer.pollOnce()
  assert.equal(calls, 2)
})

test('prEvents and autoEventsFor recognize glab mr create, glab mr new, and glab api merge_requests', () => {
  assert.deepEqual(
    prEvents('glab mr create --title "Fix"', 'https://gitlab.com/acme/app/-/merge_requests/14\n'),
    [{ kind: 'pr', text: 'opened an MR', url: 'https://gitlab.com/acme/app/-/merge_requests/14' }],
  )
  assert.deepEqual(
    prEvents('glab mr new --fill', 'Created merge request https://gitlab.example.com/g/p/-/merge_requests/8'),
    [{ kind: 'pr', text: 'opened an MR', url: 'https://gitlab.example.com/g/p/-/merge_requests/8' }],
  )
  assert.deepEqual(
    prEvents('glab api -X POST projects/1/merge_requests -f title=hi', '{"web_url":"https://gitlab.com/acme/app/-/merge_requests/22"}'),
    [{ kind: 'pr', text: 'opened an MR', url: 'https://gitlab.com/acme/app/-/merge_requests/22' }],
  )
  const evs = autoEventsFor({
    tool_name: 'Bash',
    tool_input: { command: 'glab mr create --fill' },
    tool_response: { stdout: 'https://gitlab.com/acme/app/-/merge_requests/14\n', exitCode: 0 },
  })
  assert.equal(evs.length, 1)
  assert.equal(evs[0].kind, 'pr')
  assert.equal(evs[0].url, 'https://gitlab.com/acme/app/-/merge_requests/14')
})

test('wake-on-PR parking: WAKE_TYPES, cleanPark, isWakeReady, and npm run park --wake pr', async () => {
  assert.equal(WAKE_TYPES.includes('pr'), true)
  const parked = cleanPark({ reason: 'Waiting on CI', wake: { type: 'pr' }, handoffNote: 'Check PR #5' }, 1000)
  assert.deepEqual(parked.wake, { type: 'pr' })

  // Not wake-ready if checkedAt <= parkedAt or status is non-actionable (e.g. ci_pending)
  assert.equal(isWakeReady(parked, 2000, [{ status: 'ci_failed', checkedAt: 900 }]), false)
  assert.equal(isWakeReady(parked, 2000, [{ status: 'ci_pending', checkedAt: 1500 }]), false)
  assert.equal(isWakeReady(parked, 2000, [{ status: 'ci_failed', checkedAt: 1500 }]), true)
  assert.equal(isWakeReady(parked, 2000, [{ status: 'ready_to_merge', checkedAt: 1500 }]), true)
  assert.equal(isWakeReady(parked, 2000, [{ status: 'merged', checkedAt: 1500 }]), true)

  const home = await mkHome()
  const stateFile = path.join(home, 'state.json')
  const deps = {
    records: [
      { sessionId: 'local_m', cliSessionId: 'manager-0001', title: 'Manager', cwd: '/opt/repo' },
      { sessionId: 'local_w', cliSessionId: 'worker-0001', title: 'Worker', cwd: '/opt/repo' },
    ],
    antigravity: [],
    roles: { 'manager-0001': { role: 'manager' }, 'worker-0001': { role: 'worker', parent: 'manager-0001' } },
    markers: [],
    working: [],
  }
  const logs = []
  const code = await runPark(
    ['park', 'worker-0001', '--by', 'manager-0001', '--reason', 'Waiting on PR', '--wake', 'pr'],
    { deps, stateFile, now: 5000, log: (s) => logs.push(s), err: (s) => logs.push(s) },
  )
  assert.equal(code, 0)
  const state = await readState(stateFile)
  assert.deepEqual(state.parked['worker-0001'].wake, { type: 'pr' })
  const lc = lifecycleOf(state, 'worker-0001', 6000, () => 'Manager', [{ status: 'merged', checkedAt: 5500 }])
  assert.equal(lc.wakeReady, true)
})

test('lookup and roster include concise PR/MR summaries', async () => {
  const scmCache = {
    'https://github.com/acme/repo/pull/10': {
      url: 'https://github.com/acme/repo/pull/10',
      provider: 'github',
      number: 10,
      state: 'open',
      draft: false,
      ci: 'fail',
      failingChecks: ['test', 'lint'],
      unresolvedThreads: 0,
      changesRequested: false,
      approved: false,
      conflicts: false,
      mergeable: true,
      checkedAt: 1000,
    },
  }
  const links = { 'worker-0001': [{ url: 'https://github.com/acme/repo/pull/10', label: 'PR #10' }] }
  const prs = prSummariesForLinks(links['worker-0001'], scmCache)
  assert.equal(prs.length, 1)
  assert.equal(prs[0].status, 'ci_failed')
  assert.equal(formatScmRosterTags(prs), 'PR #10: CI fail (2)')

  const entries = await buildLookup({
    records: [{ sessionId: 'local_w1', cliSessionId: 'worker-0001', title: 'Fix bug', cwd: '/opt/repo', lastActivityAt: 1000 }],
    state: { overlays: {}, roles: { 'worker-0001': { role: 'worker', parent: 'manager-0001' } }, parked: {}, done: {} },
    roles: { 'worker-0001': { role: 'worker', parent: 'manager-0001' }, 'manager-0001': { role: 'manager' } },
    links,
    scmCache,
    now: 2000,
    all: true,
    branchOf: async () => 'main',
  })
  const workerEntry = entries.find((e) => e.sessionId === 'worker-0001')
  assert.equal(workerEntry.pr.length, 1)
  assert.equal(workerEntry.pr[0].status, 'ci_failed')

  const roster = renderMine({
    interface: [],
    managers: [{
      sessionId: 'm1',
      name: 'Mgr',
      state: 'idle',
      children: [{ sessionId: 'w1', name: 'Worker 1', state: 'idle', pr: prs }],
    }],
    orphans: [],
    unclassified: [],
  }, 'm1')
  assert.match(roster, /PR #10: CI fail \(2\)/)
})

test('allow-host and remove-host report a corrupt state.json in one line and leave it alone', async () => {
  const { runScmCli } = await import('../lib/scm-cli.mjs')
  const home = tmpDir('zarvis-scm-cli-')
  const file = path.join(home, 'state.json')
  await fsp.writeFile(file, '{ nope')
  for (const cmd of ['allow-host', 'remove-host']) {
    const errors = []
    const code = await runScmCli([cmd, 'git.example.com'], { home, log: () => {}, errLog: (s) => errors.push(s) })
    assert.equal(code, 2)
    assert.equal(errors.length, 1)
    assert.match(errors[0], /^zarvis scm: .*state\.json is not valid JSON/)
    assert.equal(await fsp.readFile(file, 'utf8'), '{ nope')
  }
})

test('scm --json without a subcommand lists the hosts', async () => {
  const { runScmCli } = await import('../lib/scm-cli.mjs')
  const home = tmpDir('zarvis-scm-cli-')
  const out = []
  assert.equal(await runScmCli(['--json'], { home, env: {}, log: (s) => out.push(s), errLog: () => {} }), 0)
  assert.ok(JSON.parse(out[0]).allowed.includes('github.com'))
})

// A GitHub PR behind a fake `gh`: a matching ETag answers 304, `answers` can be changed between polls, and a section
// set to an Error makes its request fail.
function fakeGitHub(answers) {
  const calls = []
  const execFileFn = async (_cmd, args) => {
    calls.push(args.join(' '))
    const path = args.find((a) => a.startsWith('repos/'))
    const key = path.includes('/check-runs') ? 'checks' : path.includes('/reviews') ? 'reviews' : 'pr'
    const answer = answers[key]
    if (answer instanceof Error) throw answer
    const body = JSON.stringify(answer)
    const etag = `"${key}-${body.length}-${[...body].reduce((n, c) => (n * 31 + c.charCodeAt(0)) | 0, 0)}"`
    if (args.includes(`If-None-Match: ${etag}`)) return { stdout: 'HTTP/2 304\r\n\r\n' }
    return { stdout: ['HTTP/2 200', `ETag: ${etag}`, '', body].join('\r\n') }
  }
  return { execFileFn, calls }
}

const PR_URL = 'https://github.com/acme/app/pull/7'
const openPr = { state: 'open', draft: false, mergeable: true, head: { sha: 'abc' } }
const checkRuns = (status, conclusion) => ({ check_runs: [{ name: 'unit', status, conclusion }] })

async function watch(answers, { start = 1_700_000_000_000 } = {}) {
  const home = await mkHome()
  const gh = fakeGitHub(answers)
  const events = []
  const clock = { now: start }
  const observer = createScmObserver({ home, env: {}, execFileFn: gh.execFileFn, readStateFn: async () => ({}), readLinksFn: async () => ({ 'session-1': [{ url: PR_URL }] }), onTransition: async (t) => events.push(t.status), nowFn: () => (clock.now += 1000) })
  const poll = async () => {
    await observer.pollOnce()
    return prSummariesForLinks([{ url: PR_URL }], observer.getCache())[0]
  }
  return { home, gh, events, clock, poll }
}

test('checks are still read when the pull request itself is unchanged (304), so pending does not stick', async () => {
  const answers = { pr: openPr, checks: checkRuns('in_progress', null), reviews: [] }
  const w = await watch(answers)
  assert.equal((await w.poll()).ci, 'pending')
  answers.checks = checkRuns('completed', 'success')
  assert.equal((await w.poll()).ci, 'pass')
  assert.equal((await w.poll()).status, 'ready_to_merge', 'all three answering 304 keeps the facts')
})

test('a failed checks or reviews request keeps the last known answer, so ci_failed is not announced twice', async () => {
  const review = [{ user: { login: 'r' }, state: 'CHANGES_REQUESTED' }]
  const answers = { pr: openPr, checks: checkRuns('completed', 'failure'), reviews: review }
  const w = await watch(answers)
  assert.equal((await w.poll()).status, 'ci_failed')
  answers.checks = new Error('HTTP 502')
  answers.reviews = new Error('HTTP 502')
  const during = await w.poll()
  assert.equal(during.status, 'ci_failed')
  assert.deepEqual(during.failingChecks, ['unit'])
  assert.equal(during.changesRequested, true)
  answers.checks = checkRuns('completed', 'failure')
  await w.poll()
  assert.deepEqual(w.events, ['ci_failed'])
})

test('a merged pull request is not polled again; a closed one only once an hour, in case it is reopened', async () => {
  const answers = { pr: { ...openPr, state: 'closed' }, checks: { check_runs: [] }, reviews: [] }
  const w = await watch(answers)
  assert.equal((await w.poll()).status, 'closed')
  const asked = w.gh.calls.length
  await w.poll()
  assert.equal(w.gh.calls.length, asked)

  answers.pr = openPr
  w.clock.now += 61 * 60_000
  assert.equal((await w.poll()).state, 'open', 'reopened')

  answers.pr = { ...openPr, state: 'closed', merged: true }
  assert.equal((await w.poll()).status, 'merged')
  const after = w.gh.calls.length
  w.clock.now += 24 * 3600_000
  await w.poll()
  assert.equal(w.gh.calls.length, after)
})

test('a 304 from `gh`, which exits non-zero and repeats the token-expiry header, is not a sign-in failure', async () => {
  const headers = 'Github-Authentication-Token-Expiration: 2027-01-01 00:00:00 UTC'
  const etagStore = new Map()
  let unchanged = false
  const execFileFn = async (cmd, args) => {
    const key = args.join(' ')
    const body = key.includes('check-runs') ? { check_runs: [] } : key.includes('/reviews') ? [] : { state: 'open', head: { sha: 'abc' } }
    if (!unchanged) return { stdout: ['HTTP/2 200 OK', 'Etag: "e"', headers, '', JSON.stringify(body)].join('\r\n') }
    throw Object.assign(new Error(`Command failed: ${cmd} ${key}\ngh: HTTP 304`), { code: 1, stderr: 'gh: HTTP 304\n', stdout: ['HTTP/2 304 Not Modified', headers, '', ''].join('\r\n') })
  }
  const parsed = parseScmUrl('https://github.com/acme/authentication/pull/7')
  const first = await fetchGitHubFacts(parsed, { execFileFn, etagStore })
  unchanged = true
  const second = await fetchGitHubFacts(parsed, { execFileFn, etagStore, prevFacts: first })
  assert.equal(second.state, 'open')
})
