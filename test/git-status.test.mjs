import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

import { parsePorcelainV2, createGitInspector, formatGitSummary, isGitStatusEnabled } from '../lib/git-status.mjs'
import { renderRoster } from '../lib/roster.mjs'
import { runClaims } from '../lib/claims-cli.mjs'
import { runPark } from '../lib/park-cli.mjs'
import { claimId, claimsDir } from '../lib/claims.mjs'

const git = (cwd, ...args) =>
  execFileSync('git', ['-C', cwd, ...args], {
    env: { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' },
    encoding: 'utf8',
  })

test('parsePorcelainV2 handles clean, dirty, conflicted, detached, missing upstream, and ops', () => {
  const clean = parsePorcelainV2(
    [
      '# branch.oid abc1234567890',
      '# branch.head feat/example',
      '# branch.upstream origin/feat/example',
      '# branch.ab +2 -1',
    ].join('\n'),
    { root: '/tmp/repo', op: '', checkedAt: 1000 },
  )
  assert.deepEqual(clean, {
    root: '/tmp/repo',
    branch: 'feat/example',
    upstream: 'origin/feat/example',
    ahead: 2,
    behind: 1,
    staged: 0,
    unstaged: 0,
    untracked: 0,
    conflicted: 0,
    op: '',
    dirty: false,
    checkedAt: 1000,
  })
  assert.equal(formatGitSummary(clean), '↑2 unpushed')

  const dirty = parsePorcelainV2(
    [
      '# branch.oid abc1234567890',
      '# branch.head main',
      '1 M. N... 100644 100644 100644 aaa bbb src/a.js',
      '1 .M N... 100644 100644 100644 aaa bbb src/b.js',
      '2 R. N... 100644 100644 100644 aaa bbb R100 src/new.js\tsrc/old.js',
      'u UU N... 100644 100644 100644 100644 aaa bbb ccc src/conflict.js',
      '? untracked.txt',
    ].join('\n'),
    { root: '/tmp/repo', op: 'rebase', checkedAt: 2000 },
  )
  assert.equal(dirty.staged, 2)
  assert.equal(dirty.unstaged, 1)
  assert.equal(dirty.untracked, 1)
  assert.equal(dirty.conflicted, 1)
  assert.equal(dirty.op, 'rebase')
  assert.equal(dirty.dirty, true)
  assert.equal(dirty.upstream, '')
  assert.equal(formatGitSummary(dirty), 'rebasing · 1 conflict · 4 dirty · no upstream')

  const detached = parsePorcelainV2('# branch.oid deadbeef1234567\n# branch.head (detached)\n', { checkedAt: 3000 })
  assert.equal(detached.branch, 'detached@deadbeef'.slice(0, 'detached@deadbee'.length))
  assert.equal(detached.branch, 'detached@deadbee')
  assert.equal(detached.dirty, false)
  assert.equal(formatGitSummary(detached), 'clean')
})

test('isGitStatusEnabled respects ZARVIS_GIT_STATUS=0 and state.gitStatus === false', () => {
  assert.equal(isGitStatusEnabled({}, {}), true)
  assert.equal(isGitStatusEnabled({}, { ZARVIS_GIT_STATUS: '0' }), false)
  assert.equal(isGitStatusEnabled({ gitStatus: false }, {}), false)
})

test('createGitInspector caches by mtime, supports linked worktrees, and detects real git states', async (t) => {
  const base = await fsp.mkdtemp(path.join(os.tmpdir(), 'zarvis-git-status-'))
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))

  const repo = path.join(base, 'repo')
  const wt = path.join(base, 'wt-feat')
  fs.mkdirSync(repo)
  git(repo, 'init', '-b', 'main')
  fs.writeFileSync(path.join(repo, 'README.md'), 'hello\n')
  git(repo, 'add', 'README.md')
  git(repo, 'commit', '-m', 'init')
  git(repo, 'worktree', 'add', '-b', 'feat/wt', wt)

  let calls = 0
  const inspector = createGitInspector({
    execGit: (root) => {
      calls++
      return Promise.resolve(
        execFileSync('git', ['-C', root, '--no-optional-locks', 'status', '--porcelain=v2', '--branch'], { encoding: 'utf8' }),
      )
    },
  })

  const r1 = await inspector.inspect(wt, { now: 1000 })
  assert.equal(r1.branch, 'feat/wt')
  assert.equal(r1.dirty, false)
  assert.equal(calls, 1)

  // Unchanged mtimes within 30s safety window -> cache hit, zero git spawns
  const r2 = await inspector.inspect(wt, { now: r1.checkedAt + 5000 })
  assert.equal(calls, 1)
  assert.equal(r2.branch, 'feat/wt')

  // Write an untracked file and force/invalidate -> detects dirty
  fs.writeFileSync(path.join(wt, 'new.txt'), 'dirty\n')
  inspector.invalidate(wt)
  const r3 = await inspector.inspect(wt)
  assert.equal(calls, 2)
  assert.equal(r3.untracked, 1)
  assert.equal(r3.dirty, true)

  // A leftover REBASE_HEAD (git often leaves it after a finished rebase) is not a rebase in progress
  fs.writeFileSync(path.join(repo, '.git', 'REBASE_HEAD'), 'deadbeef\n')
  inspector.invalidate(repo)
  assert.equal((await inspector.inspect(repo)).op, '')
  fs.mkdirSync(path.join(repo, '.git', 'rebase-merge'))
  inspector.invalidate(repo)
  assert.equal((await inspector.inspect(repo)).op, 'rebase')
})

test('renderRoster and claims CLI surface git telemetry', async (t) => {
  const base = await fsp.mkdtemp(path.join(os.tmpdir(), 'zarvis-claims-git-'))
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))

  const repo = path.join(base, 'repo')
  const home = path.join(base, 'home')
  fs.mkdirSync(repo)
  git(repo, 'init', '-b', 'main')
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n')
  git(repo, 'add', 'a.txt')
  git(repo, 'commit', '-m', 'init')
  fs.writeFileSync(path.join(repo, 'b.txt'), 'untracked\n')

  const sid = '11111111-1111-4111-8111-111111111111'
  const now = Date.now()
  fs.mkdirSync(claimsDir(home), { recursive: true })
  fs.writeFileSync(
    path.join(claimsDir(home), `${claimId(repo)}.json`),
    JSON.stringify({
      v: 1,
      root: repo,
      branch: 'main',
      label: 'main',
      labelKind: 'branch',
      holder: { sessionId: sid, pid: process.pid, pidStart: '', name: 'Worker 1', since: now - 1000, lastWrite: now - 1000 },
      shared: [],
    }),
  )

  const out = []
  const code = await runClaims(['list', '--json'], { home, now, log: (l) => out.push(l), err: () => {} })
  assert.equal(code, 0)
  const parsed = JSON.parse(out.join('\n'))
  assert.equal(parsed.length, 1)
  assert.equal(parsed[0].git.untracked, 1)
  assert.equal(parsed[0].git.dirty, true)

  const roster = renderRoster({ interface: [], managers: [], orphans: [], unclassified: [] }, parsed, now)
  assert.match(roster, /1 dirty/)
})

test('park-cli refuses done/done-children on dirty held worktrees unless --force, and warns on park', async (t) => {
  const base = await fsp.mkdtemp(path.join(os.tmpdir(), 'zarvis-park-git-'))
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))

  const home = path.join(base, 'home')
  const stateFile = path.join(home, 'state.json')
  const repo = path.join(base, 'wt-worker')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(repo, { recursive: true })

  const mgrId = 'aaaaaaaa-0000-4000-8000-000000000000'
  const wrkId = 'bbbbbbbb-0000-4000-8000-000000000000'
  const now = Date.now()

  fs.mkdirSync(claimsDir(home), { recursive: true })
  fs.writeFileSync(
    path.join(claimsDir(home), `${claimId(repo)}.json`),
    JSON.stringify({
      v: 1,
      root: repo,
      branch: 'feat/x',
      label: 'feat/x',
      labelKind: 'branch',
      holder: { sessionId: wrkId, pid: process.pid, pidStart: '', name: 'Worker', since: now - 1000, lastWrite: now - 1000 },
      shared: [],
    }),
  )

  const world = {
    records: [
      { sessionId: 'local_mgr', cliSessionId: mgrId, title: 'Manager', cwd: base, createdAt: now - 10000, lastActivityAt: now - 1000 },
      { sessionId: 'local_wrk', cliSessionId: wrkId, title: 'Worker', cwd: repo, createdAt: now - 10000, lastActivityAt: now - 1000 },
    ],
    antigravity: [],
    roles: {
      [mgrId]: { role: 'manager', parent: '' },
      [wrkId]: { role: 'worker', parent: mgrId },
    },
    markers: [],
    working: [],
  }

  const fakeDirtyProbe = async () => ({
    root: repo,
    branch: 'feat/x',
    upstream: 'origin/feat/x',
    ahead: 1,
    behind: 0,
    staged: 0,
    unstaged: 2,
    untracked: 1,
    conflicted: 0,
    op: '',
    dirty: true,
    checkedAt: now,
  })

  const out = []
  const errs = []
  const run = (args) =>
    runPark(args, {
      deps: world,
      stateFile,
      home,
      gitProbe: fakeDirtyProbe,
      now,
      log: (l) => out.push(l),
      err: (l) => errs.push(l),
    })

  // done refuses on dirty worktree
  assert.equal(await run(['done', wrkId, '--by', mgrId]), 1)
  assert.match(errs.join('\n'), /dirty worktree.*wt-worker.*3 dirty/)

  // done-children refuses on dirty worktree
  errs.length = 0
  assert.equal(await run(['done-children', '--by', mgrId]), 1)
  assert.match(errs.join('\n'), /dirty worktrees.*wt-worker.*3 dirty/)

  // park allows parking but prints stderr warning
  errs.length = 0
  out.length = 0
  assert.equal(await run(['park', wrkId, '--by', mgrId, '--reason', 'paused mid-task']), 0)
  assert.match(out.join('\n'), /parked/)
  assert.match(errs.join('\n'), /warning:.*wt-worker.*3 dirty.*↑1 unpushed/)

  // done --force succeeds
  errs.length = 0
  out.length = 0
  assert.equal(await run(['done', wrkId, '--by', mgrId, '--force']), 0)
  assert.match(out.join('\n'), /marked done/)
})
