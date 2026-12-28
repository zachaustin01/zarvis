import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { tmpDir } from './helpers/tmp.mjs'

const sandbox = fs.realpathSync(tmpDir('zarvis-worktrees-home-'))
process.env.HOME = sandbox
process.env.USERPROFILE = sandbox
process.env.ZARVIS_HOME = path.join(sandbox, '.zarvis')
for (const k of Object.keys(process.env)) if (k.startsWith('GIT_')) delete process.env[k]

const { runDoctorChecks, runDoctor, formatDoctorReport } = await import('../lib/doctor.mjs')
const { claimId } = await import('../lib/claims.mjs')
const { parseRemoteUrl } = await import('../lib/scm.mjs')

const NOW = Date.now()
const UUID_A = '11111111-1111-4111-8111-111111111111'

const git = (cwd, ...args) =>
  execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const write = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}
const commit = (cwd, file, text) => {
  write(path.join(cwd, file), text)
  git(cwd, 'add', '--', file)
  git(cwd, 'commit', '-qm', `change ${file}`)
}

/** A repo on `main`, a zarvis home, and one desktop record that only names the repo (archived, so it uses nothing). */
function setup() {
  const root = fs.realpathSync(tmpDir('zarvis-worktrees-'))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  git(repo, 'init', '-q', '-b', 'main')
  commit(repo, 'a.txt', 'one\n')
  const dirs = {
    zarvisHome: path.join(root, 'zarvis'),
    desktopSessionsDir: path.join(root, 'desktop'),
    cliProjectsDir: path.join(root, 'projects'),
  }
  for (const d of Object.values(dirs)) fs.mkdirSync(d)
  const record = (name, rec) => write(path.join(dirs.desktopSessionsDir, 'acct', 'org', `local_${name}.json`), JSON.stringify({ sessionId: `local_${name}`, ...rec }))
  record('origin', { cliSessionId: 'origin-session', cwd: repo, originCwd: repo, isArchived: true })
  const add = (name) => {
    const dir = path.join(root, name)
    git(repo, 'worktree', 'add', '-q', '-b', name, dir)
    return dir
  }
  const deps = {
    ...dirs,
    now: NOW,
    nodeVersion: '22.13.0',
    claudeSettings: path.join(root, 'claude', 'settings.json'),
    antigravityHooks: path.join(root, 'gemini', 'hooks.json'),
    antigravityBrainRoots: [],
    antigravitySidecarsDir: path.join(root, 'sidecars'),
    probeServer: async () => ({ running: false }),
    which: async () => null,
    isPidAlive: () => true,
    readManaged: async () => ({}),
    env: {},
    execFileFn: async () => assert.fail('gh must not be called'),
  }
  const run = async (extra = {}) => {
    const report = await runDoctorChecks({ ...deps, ...extra })
    const check = report.groups.flatMap((g) => g.checks).find((c) => c.id === 'hygiene-worktrees')
    const of = (name) => check.items.find((i) => path.basename(i.path) === name)
    return { report, check, of }
  }
  return { root, repo, add, record, run, deps, ...dirs }
}

test('merged, clean, unused worktrees are safe, and nothing is removed even with --fix', async () => {
  const t = setup()
  const merged = t.add('merged')
  commit(merged, 'b.txt', 'two\n')
  git(t.repo, 'merge', '-q', '--no-ff', 'merged', '-m', 'merge')
  const { report, check, of } = await t.run({ fix: true })
  assert.equal(check.status, 'warn')
  assert.equal(of('merged').safe, true)
  assert.equal(of('merged').merged, 'merged into main')
  assert.equal(of('merged').command, `git -C "${t.repo}" worktree remove "${merged}"`)
  assert.match(formatDoctorReport(report), /worktree remove/)
  assert.ok(fs.existsSync(merged))
  assert.equal(report.fix.actions.length, 0)
})

test('a squash merge is told offline, after main has moved on', async () => {
  const t = setup()
  const wt = t.add('squashed')
  commit(wt, 'b.txt', 'two\n')
  commit(wt, 'c.txt', 'three\n')
  commit(t.repo, 'other.txt', 'x\n')
  git(t.repo, 'merge', '-q', '--squash', 'squashed')
  git(t.repo, 'commit', '-qm', 'squashed (#1)')
  commit(t.repo, 'later.txt', 'y\n')
  const { of } = await t.run()
  assert.equal(of('squashed').merged, 'squash-merged into main')
})

test('local changes and unmerged commits keep a worktree, with the reason', async () => {
  const t = setup()
  const dirty = t.add('dirty')
  write(path.join(dirty, 'a.txt'), 'edited\n')
  const untracked = t.add('untracked')
  write(path.join(untracked, 'new.txt'), 'n\n')
  const unmerged = t.add('unmerged')
  commit(unmerged, 'b.txt', 'two\n')
  const locked = t.add('locked')
  git(t.repo, 'worktree', 'lock', '--reason', 'agent at work', locked)
  const gone = t.add('gone')
  fs.rmSync(gone, { recursive: true })
  const { check, of } = await t.run()
  assert.equal(check.status, 'ok')
  assert.match(of('dirty').reasons.join(), /1 uncommitted change\(s\): a\.txt/)
  assert.match(of('untracked').reasons.join(), /1 untracked/)
  assert.deepEqual(of('unmerged').reasons, ['not merged into main'])
  assert.match(of('locked').reasons.join(), /locked: agent at work/)
  assert.match(of('gone').reasons.join(), /folder is gone/)
})

test('a session or a live claim keeps a worktree; archived, done and dead ones do not', async () => {
  const t = setup()
  const open = t.add('open')
  t.record('open', { cliSessionId: 'open-session', cwd: path.join(open, 'sub'), title: 'Still going' })
  fs.mkdirSync(path.join(open, 'sub'))
  const archived = t.add('archived')
  t.record('archived', { cliSessionId: 'archived-session', cwd: archived, isArchived: true })
  const done = t.add('done')
  t.record('done', { cliSessionId: 'done-session', cwd: done })
  write(path.join(t.zarvisHome, 'state.json'), JSON.stringify({ done: { 'done-session': { at: NOW } } }))
  const running = t.add('running')
  write(path.join(t.zarvisHome, 'working', `${UUID_A}.json`), JSON.stringify({ sessionId: UUID_A, cwd: running, at: NOW, state: 'working' }))
  const claim = (dir, lastWrite) =>
    write(path.join(t.zarvisHome, 'claims', `${claimId(dir)}.json`), JSON.stringify({ v: 1, root: dir, holder: { sessionId: 'holder-session', name: 'Holder', since: lastWrite, lastWrite }, shared: [] }))
  const claimed = t.add('claimed')
  claim(claimed, NOW)
  const abandoned = t.add('abandoned')
  claim(abandoned, NOW - 9 * 3600_000)
  const terminal = t.add('terminal')
  write(
    path.join(t.cliProjectsDir, 'p', `${UUID_A.replace(/1/g, '2')}.jsonl`),
    `${JSON.stringify({ type: 'assistant', cwd: terminal, timestamp: new Date(NOW - 60_000).toISOString(), requestId: 'r', message: { id: 'm', model: 'claude-sonnet-4-5', usage: { input_tokens: 1, output_tokens: 1 } } })}\n`,
  )
  const { of } = await t.run()
  assert.match(of('open').reasons.join(), /"Still going" is still open/)
  assert.match(of('running').reasons.join(), /is running there/)
  assert.match(of('claimed').reasons.join(), /claimed by Holder/)
  assert.match(of('terminal').reasons.join(), /wrote there/)
  for (const name of ['archived', 'done', 'abandoned']) assert.equal(of(name).safe, true, `${name}: ${of(name).reasons}`)
})

test('ignored files are named, and a worktree holding another one is kept', async () => {
  const t = setup()
  commit(t.repo, '.gitignore', '.env\nnested/\n')
  const outer = t.add('outer')
  write(path.join(outer, '.env'), 'x\n')
  const holder = t.add('holder')
  git(t.repo, 'worktree', 'add', '-q', '-b', 'inner', path.join(holder, 'nested', 'inner'))
  const { of } = await t.run()
  assert.deepEqual(of('outer').ignored, ['.env'])
  assert.equal(of('inner').safe, true)
  assert.match(of('holder').reasons.join(), /another worktree is inside it/)
})

test('a squash merge only GitHub knows about is asked through gh, matching the exact head', async () => {
  const t = setup()
  git(t.repo, 'remote', 'add', 'origin', 'git@github.com:acme/widgets.git')
  const wt = t.add('pr')
  commit(wt, 'b.txt', 'two\n')
  const head = git(wt, 'rev-parse', 'HEAD')
  const calls = []
  const answer = (sha) => async (cmd, args) => {
    calls.push([cmd, ...args])
    return { stdout: `HTTP/2.0 200 OK\n\n${JSON.stringify([{ number: 7, merged_at: '2026-01-01T00:00:00Z', head: { sha }, base: { ref: 'main' } }])}` }
  }
  const hit = await t.run({ execFileFn: answer(head) })
  assert.equal(hit.of('pr').merged, 'merged as PR #7')
  assert.deepEqual(calls[0], ['gh', 'api', '-i', `repos/acme/widgets/commits/${head}/pulls`])
  const moved = await t.run({ execFileFn: answer('0'.repeat(40)) })
  assert.deepEqual(moved.of('pr').reasons, ['not merged into main'])
  const off = await t.run({ env: { ZARVIS_SCM_POLL: '0' } })
  assert.equal(off.of('pr').safe, false)
  const missing = await t.run({ execFileFn: async () => Promise.reject(Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' })) })
  assert.equal(missing.of('pr').safe, false)
})

test('many worktrees keep their listed order, and a failing gh is run once', async () => {
  const t = setup()
  git(t.repo, 'remote', 'add', 'origin', 'https://github.com/acme/widgets.git')
  const names = Array.from({ length: 20 }, (_, i) => `wt-${String(i).padStart(2, '0')}`)
  for (const name of names) commit(t.add(name), `${name}.txt`, 'x\n')
  let calls = 0
  const { check } = await t.run({
    execFileFn: async () => {
      calls++
      await new Promise((resolve) => setTimeout(resolve, 20))
      throw Object.assign(new Error('gh: not logged in'), { stderr: 'HTTP 401' })
    },
  })
  assert.equal(calls, 1)
  assert.deepEqual(check.items.map((i) => path.basename(i.path)), names)
  assert.ok(check.items.every((i) => !i.safe))
})

test('the report only counts kept worktrees unless --verbose; --json has them all', async () => {
  const t = setup()
  t.add('done')
  commit(t.add('unmerged'), 'b.txt', 'two\n')
  fs.rmSync(t.add('gone'), { recursive: true })
  const { report } = await t.run()
  const brief = formatDoctorReport(report)
  assert.match(brief, /safe: .*done/)
  assert.match(brief, /worktree remove/)
  assert.match(brief, /gone: .*gone/)
  assert.doesNotMatch(brief, /kept: |not merged/)
  assert.match(brief, /1 kept; npm run doctor -- --verbose lists them with reasons/)
  const full = formatDoctorReport(report, { verbose: true })
  assert.match(full, /kept: .*unmerged.*not merged into main/)
  assert.doesNotMatch(full, /--verbose lists/)

  const printed = async (argv) => {
    let out = ''
    await runDoctor(argv, { ...t.deps, log: (s) => (out += s) })
    return out
  }
  assert.match(await printed([]), /1 kept;/)
  assert.match(await printed(['--verbose']), /not merged into main/)
  const json = JSON.parse(await printed(['--json']))
  const check = json.groups.flatMap((g) => g.checks).find((c) => c.id === 'hygiene-worktrees')
  assert.equal(check.items.length, 3)
  assert.ok(check.lines.some((l) => l.startsWith('kept: ')))
})

test('nothing is safe when the session records cannot be read', async () => {
  const t = setup()
  t.add('clean')
  const blocked = path.join(t.root, 'not-a-folder')
  write(blocked, '')
  write(path.join(t.zarvisHome, 'working', `${UUID_A}.json`), JSON.stringify({ sessionId: UUID_A, cwd: t.repo, at: NOW - 24 * 3600_000, state: 'idle' }))
  const { of } = await t.run({ desktopSessionsDir: blocked })
  assert.match(of('clean').reasons.join(), /cannot tell who uses it/)
})

test('parseRemoteUrl reads the three remote forms', () => {
  const want = { host: 'github.com', owner: 'o', repo: 'r' }
  for (const url of ['https://github.com/o/r.git', 'git@github.com:o/r', 'ssh://git@github.com:22/o/r.git']) assert.deepEqual(parseRemoteUrl(url), want)
  assert.equal(parseRemoteUrl('/tmp/somewhere'), null)
})
