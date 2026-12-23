import test from 'node:test'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { addHooks } from '../lib/hook-config.mjs'
import { addAntigravityHooks } from '../lib/antigravity-hook-config.mjs'
import { pluginHooksText, manifestText } from '../lib/plugin-install.mjs'
import { dqEscape } from '../lib/shell.mjs'
import { claimId } from '../lib/claims.mjs'
import { runDoctorChecks, runDoctor, formatDoctorReport } from '../lib/doctor.mjs'

const CLONE_DIR = fileURLToPath(new URL('..', import.meta.url)).replace(/[\\/]$/, '')
const SKILLS = ['zarvis-interface', 'zarvis-manager', 'zarvis-worker']

async function makeTempEnv(t) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'zarvis-doctor-'))
  t.after(() => fsp.rm(root, { recursive: true, force: true }))

  const zarvisHome = path.join(root, 'zarvis-home')
  const claudeDir = path.join(root, 'claude')
  const claudeSettings = path.join(claudeDir, 'settings.json')
  const claudeSkillsDir = path.join(claudeDir, 'skills')
  const agyDir = path.join(root, 'gemini', 'config')
  const antigravityHooks = path.join(agyDir, 'hooks.json')
  const antigravitySkillsDir = path.join(agyDir, 'skills')
  const desktopSessionsDir = path.join(root, 'desktop-sessions')
  const cliProjectsDir = path.join(root, 'cli-projects')
  const agyBrainRoot = path.join(root, 'agy-brain')
  const antigravitySidecarsDir = path.join(agyDir, 'sidecars')

  await Promise.all([
    fsp.mkdir(zarvisHome, { recursive: true }),
    fsp.mkdir(claudeSkillsDir, { recursive: true }),
    fsp.mkdir(antigravitySkillsDir, { recursive: true }),
    fsp.mkdir(desktopSessionsDir, { recursive: true }),
    fsp.mkdir(cliProjectsDir, { recursive: true }),
    fsp.mkdir(agyBrainRoot, { recursive: true }),
    fsp.mkdir(antigravitySidecarsDir, { recursive: true }),
  ])

  const claudeHookPath = path.join(CLONE_DIR, 'hooks', 'zarvis-hook.mjs')
  const agyHookPath = path.join(CLONE_DIR, 'hooks', 'zarvis-antigravity-hook.mjs')
  await fsp.writeFile(claudeSettings, JSON.stringify(addHooks({}, claudeHookPath), null, 2))
  await fsp.writeFile(antigravityHooks, JSON.stringify(addAntigravityHooks({}, agyHookPath), null, 2))

  for (const name of SKILLS) {
    const tpl = await fsp.readFile(path.join(CLONE_DIR, 'skills', name, 'SKILL.md'), 'utf8')
    const rendered = tpl.split('{{ZARVIS_DIR}}').join(dqEscape(CLONE_DIR))
    for (const dir of [claudeSkillsDir, antigravitySkillsDir]) {
      await fsp.mkdir(path.join(dir, name), { recursive: true })
      await fsp.writeFile(path.join(dir, name, 'SKILL.md'), rendered)
    }
  }

  return {
    root,
    opts: {
      now: 1_760_000_000_000,
      nodeVersion: '22.13.0',
      zarvisHome,
      cloneDir: CLONE_DIR,
      claudeSettings,
      claudeSkillsDir,
      antigravityHooks,
      antigravitySkillsDir,
      desktopSessionsDir,
      cliProjectsDir,
      antigravityBrainRoots: [agyBrainRoot],
      antigravitySidecarsDir,
      probeServer: async () => ({ running: true, status: 200, version: '0.1.0' }),
      which: async (cmd) => `/usr/bin/${cmd}`,
      isPidAlive: () => true,
      readManaged: async () => ({}),
      env: {},
    },
  }
}

function findCheck(report, id) {
  for (const g of report.groups) {
    const c = g.checks.find((x) => x.id === id)
    if (c) return c
  }
  return null
}

test('doctor checks the plugin form when skills were installed with --mode plugin (#43)', async (t) => {
  const { root, opts } = await makeTempEnv(t)
  const pluginRoot = path.join(root, 'zarvis-plugin')
  // Move the Claude skills into the plugin layout
  for (const name of SKILLS) {
    await fsp.mkdir(path.join(pluginRoot, 'zarvis', 'skills', name), { recursive: true })
    await fsp.rename(path.join(opts.claudeSkillsDir, name, 'SKILL.md'), path.join(pluginRoot, 'zarvis', 'skills', name, 'SKILL.md'))
  }
  const unset = await runDoctorChecks({ ...opts, pluginDir: pluginRoot, env: {} })
  assert.equal(findCheck(unset, 'claude-skills').status, 'ok')
  assert.match(findCheck(unset, 'claude-skills').label, /plugin mode/)
  assert.equal(findCheck(unset, 'claude-plugin').status, 'warn')
  assert.match(findCheck(unset, 'claude-plugin').fix, /CLAUDE_CODE_PLUGIN_DIRS/)

  const set = await runDoctorChecks({ ...opts, pluginDir: pluginRoot, env: { CLAUDE_CODE_PLUGIN_DIRS: pluginRoot } })
  assert.equal(findCheck(set, 'claude-plugin').status, 'ok')
  // Default (loose) installs never show the plugin check
  assert.equal(findCheck(await runDoctorChecks({ ...(await makeTempEnv(t)).opts, env: {} }), 'claude-plugin'), null)
})

test('doctor checks plugin-carried hooks, flags them in two places, and reads the managed policy (#43)', async (t) => {
  const { root, opts } = await makeTempEnv(t)
  const pluginRoot = path.join(root, 'zarvis-plugin')
  for (const name of SKILLS) {
    await fsp.mkdir(path.join(pluginRoot, 'zarvis', 'skills', name), { recursive: true })
    await fsp.rename(path.join(opts.claudeSkillsDir, name, 'SKILL.md'), path.join(pluginRoot, 'zarvis', 'skills', name, 'SKILL.md'))
  }
  const hooksFile = path.join(pluginRoot, 'zarvis', 'hooks', 'hooks.json')
  await fsp.mkdir(path.dirname(hooksFile), { recursive: true })
  await fsp.writeFile(hooksFile, pluginHooksText(path.join(CLONE_DIR, 'hooks', 'zarvis-hook.mjs')))
  await fsp.mkdir(path.join(pluginRoot, 'zarvis', '.claude-plugin'), { recursive: true })
  await fsp.writeFile(path.join(pluginRoot, 'zarvis', '.claude-plugin', 'plugin.json'), manifestText())
  const env = { CLAUDE_CODE_PLUGIN_DIRS: pluginRoot }

  const both = await runDoctorChecks({ ...opts, env })
  assert.equal(findCheck(both, 'claude-hooks').status, 'warn')
  assert.match(findCheck(both, 'claude-hooks').detail, /both .* each signal is written twice/)
  assert.equal(findCheck(both, 'claude-plugin').status, 'ok', 'found through CLAUDE_CODE_PLUGIN_DIRS, no pluginDir given')

  await fsp.writeFile(opts.claudeSettings, '{}')
  const moved = await runDoctorChecks({ ...opts, env })
  assert.equal(findCheck(moved, 'claude-hooks').status, 'ok')
  assert.match(findCheck(moved, 'claude-hooks').detail, /carried by the zarvis plugin/)
  assert.match(findCheck(moved, 'claude-plugin').detail, /skills and hooks/)

  // Policy: plugin-only hooks is fine for this install; allowManagedHooksOnly is not fixable by any mode
  const spoc = await runDoctorChecks({ ...opts, env, readManaged: async () => ({ strictPluginOnlyCustomization: ['skills', 'hooks'] }) })
  assert.equal(findCheck(spoc, 'claude-policy').status, 'ok')
  const blocked = await runDoctorChecks({ ...opts, env, readManaged: async () => ({ allowManagedHooksOnly: true }) })
  assert.equal(findCheck(blocked, 'claude-policy').status, 'fail')
})

test('doctor warns when a default install sits under a policy that blocks settings.json hooks (#43)', async (t) => {
  const { opts } = await makeTempEnv(t)
  const r = await runDoctorChecks({ ...opts, readManaged: async () => ({ strictPluginOnlyCustomization: ['hooks'] }) })
  assert.equal(findCheck(r, 'claude-policy').status, 'warn')
  assert.match(findCheck(r, 'claude-policy').detail, /settings.json hooks are blocked/)
  assert.match(findCheck(r, 'claude-policy').fix, /--mode plugin --write-env/)
  assert.equal(findCheck((await runDoctorChecks(opts)), 'claude-policy'), null, 'no policy, no check')
})

test('doctor reports hook activity per runtime and warns when Claude transcripts move with no Claude signal (#43)', async (t) => {
  const { opts } = await makeTempEnv(t)
  const now = opts.now
  const working = path.join(opts.zarvisHome, 'working')
  await fsp.mkdir(working, { recursive: true })
  const agyId = 'aaaaaaaa-0000-4000-8000-000000000000'
  const claudeId = 'cccccccc-0000-4000-8000-000000000000'
  await fsp.writeFile(path.join(working, `${agyId}.json`), JSON.stringify({ sessionId: agyId, state: 'working', at: now - 1000, seen: now - 1000, runtime: 'antigravity' }))
  const proj = path.join(opts.cliProjectsDir, '-Users-u-repo')
  await fsp.mkdir(proj, { recursive: true })
  const tr = path.join(proj, `${claudeId}.jsonl`)
  await fsp.writeFile(tr, '{}\n')
  await fsp.utimes(tr, new Date(now - 60_000), new Date(now - 60_000))

  const silent = await runDoctorChecks(opts)
  assert.equal(findCheck(silent, 'hook-activity-antigravity').status, 'ok')
  assert.equal(findCheck(silent, 'hook-activity-claude').status, 'info', 'Antigravity no longer hides a silent Claude')
  assert.equal(findCheck(silent, 'hook-firing-claude').status, 'warn')
  assert.match(findCheck(silent, 'hook-firing-claude').detail, /configured but not running/)

  await fsp.writeFile(path.join(working, `${claudeId}.json`), JSON.stringify({ sessionId: claudeId, state: 'working', at: now - 2000, seen: now - 2000 }))
  const firing = await runDoctorChecks(opts)
  assert.equal(findCheck(firing, 'hook-activity-claude').status, 'ok')
  assert.equal(findCheck(firing, 'hook-firing-claude').status, 'ok')
})

test('doctor reports healthy environment with exitCode 0', async (t) => {
  const { opts } = await makeTempEnv(t)
  const report = await runDoctorChecks(opts)
  assert.equal(report.exitCode, 0)
  assert.equal(report.ok, true)
  assert.equal(report.summary.fail, 0)
  assert.equal(report.summary.warn, 0)
  assert.equal(findCheck(report, 'claude-hooks').status, 'ok')
  assert.equal(findCheck(report, 'antigravity-hooks').status, 'ok')
  assert.equal(findCheck(report, 'claude-skills').status, 'ok')
  assert.equal(findCheck(report, 'antigravity-skills').status, 'ok')
  assert.equal(findCheck(report, 'server-probe').status, 'ok')
  const text = formatDoctorReport(report)
  assert.match(text, /Zarvis doctor/)
  assert.match(text, /exit 0/)
})

test('doctor detects moved-clone stale skill paths and duplicate hook entries', async (t) => {
  const { opts } = await makeTempEnv(t)
  const oldClone = '/opt/old-zarvis-clone'
  const tpl = await fsp.readFile(path.join(CLONE_DIR, 'skills', 'zarvis-interface', 'SKILL.md'), 'utf8')
  await fsp.writeFile(
    path.join(opts.claudeSkillsDir, 'zarvis-interface', 'SKILL.md'),
    tpl.split('{{ZARVIS_DIR}}').join(dqEscape(oldClone)),
  )

  // Duplicate Zarvis hook in Claude settings.json
  const cfg = JSON.parse(await fsp.readFile(opts.claudeSettings, 'utf8'))
  cfg.hooks.Stop.push(cfg.hooks.Stop[0])
  await fsp.writeFile(opts.claudeSettings, JSON.stringify(cfg, null, 2))

  // Duplicate Zarvis hook in Antigravity hooks.json
  const agy = JSON.parse(await fsp.readFile(opts.antigravityHooks, 'utf8'))
  agy.extraZarvis = { Stop: [{ type: 'command', command: 'node "/old/hooks/zarvis-antigravity-hook.mjs" stop' }] }
  await fsp.writeFile(opts.antigravityHooks, JSON.stringify(agy, null, 2))

  const beforeClaude = await fsp.readFile(opts.claudeSettings, 'utf8')
  const beforeAgy = await fsp.readFile(opts.antigravityHooks, 'utf8')

  const report = await runDoctorChecks({ ...opts, fix: true })
  assert.equal(report.exitCode, 1)
  assert.match(findCheck(report, 'claude-skills').detail, /stale clone path: zarvis-interface/)
  assert.equal(findCheck(report, 'claude-skills').fix, 'npm run setup')
  assert.match(findCheck(report, 'claude-hooks').detail, /duplicate Zarvis entries on Stop/)
  assert.match(findCheck(report, 'antigravity-hooks').detail, /duplicate Zarvis hook entry/)

  // Safe --fix boundary: never touches ~/.claude or ~/.gemini
  assert.equal(await fsp.readFile(opts.claudeSettings, 'utf8'), beforeClaude)
  assert.equal(await fsp.readFile(opts.antigravityHooks, 'utf8'), beforeAgy)
})

test('doctor returns exitCode 2 on broken state.json or invalid hook JSON', async (t) => {
  const { opts } = await makeTempEnv(t)
  await fsp.writeFile(path.join(opts.zarvisHome, 'state.json'), '{not-valid-json')
  await fsp.writeFile(opts.claudeSettings, '{broken')

  const report = await runDoctorChecks(opts)
  assert.equal(report.exitCode, 2)
  assert.equal(report.ok, false)
  assert.equal(findCheck(report, 'state-json').status, 'fail')
  assert.equal(findCheck(report, 'claude-hooks').status, 'fail')
})

test('doctor detects and --fix cleans dead lock, dead-PID claims, and ghost interface tags with --dry-run preview', async (t) => {
  const { opts } = await makeTempEnv(t)
  const deadPid = 999991
  const livePid = 424242

  // 1. Dead-PID state.json.lock
  const lockFile = path.join(opts.zarvisHome, 'state.json.lock')
  await fsp.writeFile(lockFile, `${deadPid}.abc`)

  // 2. Dead-PID checkout claim + live checkout claim
  const cDir = path.join(opts.zarvisHome, 'claims')
  await fsp.mkdir(cDir, { recursive: true })
  const deadClaimFile = path.join(cDir, `${claimId('/tmp/dead-repo')}.json`)
  const liveClaimFile = path.join(cDir, `${claimId('/tmp/live-repo')}.json`)
  await fsp.writeFile(deadClaimFile, JSON.stringify({
    v: 1,
    root: '/tmp/dead-repo',
    branch: 'main',
    label: 'main',
    manual: false,
    holder: { sessionId: 'sess-dead-1111', pid: deadPid, pidStart: '', lastWrite: opts.now - 1000 },
    shared: [],
  }))
  await fsp.writeFile(liveClaimFile, JSON.stringify({
    v: 1,
    root: '/tmp/live-repo',
    branch: 'main',
    label: 'main',
    manual: false,
    holder: { sessionId: 'sess-live-2222', pid: livePid, pidStart: '', lastWrite: opts.now - 1000 },
    shared: [],
  }))

  // 3. Ghost untitled zero-activity interface role (in roles/ and state.json) + real titled interface
  const rolesDir = path.join(opts.zarvisHome, 'roles')
  await fsp.mkdir(rolesDir, { recursive: true })
  const ghostId = '11111111-1111-4111-8111-111111111111'
  const realId = '22222222-2222-4222-8222-222222222222'
  const ghostRoleFile = path.join(rolesDir, `${ghostId}.json`)
  await fsp.writeFile(ghostRoleFile, JSON.stringify({ sessionId: ghostId, role: 'interface', at: opts.now }))
  await fsp.writeFile(path.join(opts.zarvisHome, 'state.json'), JSON.stringify({
    overlays: {},
    roles: {
      [ghostId]: { role: 'interface', at: opts.now },
      [realId]: { role: 'interface', at: opts.now },
    },
    parked: {},
    done: {},
  }))
  const deskOrg = path.join(opts.desktopSessionsDir, 'acct', 'org')
  await fsp.mkdir(deskOrg, { recursive: true })
  await fsp.writeFile(path.join(deskOrg, 'local_real.json'), JSON.stringify({
    sessionId: 'local_22222222-2222-4222-8222-222222222222',
    cliSessionId: realId,
    title: 'Main Zarvis Interface',
    lastActivityAt: opts.now,
  }))

  const isPidAlive = (pid) => pid === livePid

  // Dry-run preview: nothing deleted, exitCode 1
  const dry = await runDoctorChecks({ ...opts, isPidAlive, fix: true, dryRun: true })
  assert.equal(dry.exitCode, 1)
  assert.equal(dry.summary.fixed, 0)
  assert.equal(dry.fix.actions.length, 4)
  assert.ok(dry.fix.actions.every((a) => a.applied === false))
  assert.ok(await fsp.stat(lockFile).catch(() => null))
  assert.ok(await fsp.stat(deadClaimFile).catch(() => null))
  assert.ok(await fsp.stat(ghostRoleFile).catch(() => null))

  // Real --fix: cleans dead lock, dead claim, ghost interface; keeps live claim and real interface
  const fixed = await runDoctorChecks({ ...opts, isPidAlive, fix: true, dryRun: false })
  assert.equal(fixed.exitCode, 0)
  assert.equal(fixed.summary.fixed, 4)
  assert.equal(await fsp.stat(lockFile).catch(() => null), null)
  assert.equal(await fsp.stat(deadClaimFile).catch(() => null), null)
  assert.ok(await fsp.stat(liveClaimFile).catch(() => null))
  assert.equal(await fsp.stat(ghostRoleFile).catch(() => null), null)

  const stateAfter = JSON.parse(await fsp.readFile(path.join(opts.zarvisHome, 'state.json'), 'utf8'))
  assert.equal(stateAfter.roles[ghostId], undefined)
  assert.equal(stateAfter.roles[realId].role, 'interface')
})

test('doctor marks absent optional runtimes as skipped and flags missing parked/done and unpriced models', async (t) => {
  const { root, opts } = await makeTempEnv(t)
  const missingBrain = path.join(root, 'no-such-brain')
  const missingSidecars = path.join(root, 'no-such-sidecars')

  await fsp.writeFile(path.join(opts.zarvisHome, 'state.json'), JSON.stringify({
    overlays: {},
    roles: {},
    parked: { '33333333-3333-4333-8333-333333333333': { parkedAt: opts.now, reason: 'waiting' } },
    done: {},
  }))

  const projDir = path.join(opts.cliProjectsDir, 'my-proj')
  await fsp.mkdir(projDir, { recursive: true })
  const sid = '44444444-4444-4444-8444-444444444444'
  await fsp.writeFile(path.join(projDir, `${sid}.jsonl`), `${JSON.stringify({
    type: 'assistant',
    timestamp: new Date(opts.now - 3600_000).toISOString(),
    requestId: 'req_1',
    message: {
      id: 'msg_1',
      model: 'claude-mystery-99',
      usage: { input_tokens: 100, output_tokens: 50 },
    },
  })}\n`)

  const report = await runDoctorChecks({
    ...opts,
    antigravityBrainRoots: [missingBrain],
    antigravitySidecarsDir: missingSidecars,
  })
  assert.equal(report.exitCode, 1)
  assert.equal(findCheck(report, 'source-agy-brain').status, 'skipped')
  assert.equal(findCheck(report, 'source-agy-sidecars').status, 'skipped')
  assert.equal(findCheck(report, 'hygiene-missing-sessions').status, 'warn')
  assert.match(findCheck(report, 'hygiene-unpriced-models').detail, /claude-mystery-99/)
  assert.match(findCheck(report, 'hygiene-unpriced-models').fix, /pricing\.json/)
})

test('runDoctor CLI --json and invalid flag handling', async (t) => {
  const { opts } = await makeTempEnv(t)
  const logs = []
  const errs = []
  const code = await runDoctor(['--json'], { ...opts, log: (s) => logs.push(s), errLog: (s) => errs.push(s) })
  assert.equal(code, 0)
  const parsed = JSON.parse(logs.join('\n'))
  assert.equal(parsed.exitCode, 0)
  assert.equal(parsed.groups.length, 5)

  const badCode = await runDoctor(['--bogus'], { ...opts, log: () => {}, errLog: (s) => errs.push(s) })
  assert.equal(badCode, 2)
  assert.match(errs.join('\n'), /unknown option: --bogus/)
})

test('doctor surfaces unallowlisted SCM hosts, stale/legacy auto-schedules (--fix), and actionable claim/missing-session hints', async (t) => {
  const { opts } = await makeTempEnv(t)

  // 1. Unallowlisted self-hosted SCM host in links/
  await fsp.mkdir(path.join(opts.zarvisHome, 'links'), { recursive: true })
  await fsp.writeFile(
    path.join(opts.zarvisHome, 'links', 'session-0001.json'),
    JSON.stringify({ links: [{ url: 'https://git.internal.example/org/repo/-/merge_requests/42', label: 'MR !42' }] }),
  )

  // 2. Age-stale (>8h) claim with live PID + missing parked/done session references
  await fsp.mkdir(path.join(opts.zarvisHome, 'claims'), { recursive: true })
  await fsp.writeFile(
    path.join(opts.zarvisHome, 'claims', `${claimId('/tmp/stale-repo')}.json`),
    JSON.stringify({
      v: 1,
      root: '/tmp/stale-repo',
      label: 'feat/stale',
      holder: { sessionId: 'sess-live-1111', name: 'Worker', pid: process.pid, lastWrite: opts.now - 10 * 3600 * 1000 },
      shared: [],
    }),
  )
  await fsp.writeFile(
    path.join(opts.zarvisHome, 'state.json'),
    JSON.stringify({
      overlays: {},
      roles: {},
      parked: { 'ghost-parked-1': { reason: 'waiting', parkedAt: opts.now - 1000 } },
      done: { 'ghost-done-1': opts.now - 1000 },
    }),
  )

  // 3. Legacy pre-fix >300d date-pinned Antigravity auto-schedule + manual job
  await fsp.writeFile(
    path.join(opts.zarvisHome, 'schedules.json'),
    JSON.stringify({
      jobs: [
        {
          id: 'legacy-1',
          name: 'Old one-shot',
          cron: '0 10 1 10 *',
          source: 'antigravity',
          owner: { session: 'agy-1', app: '' },
          addedAt: opts.now - 30 * 24 * 3600 * 1000,
        },
        {
          id: 'manual-1',
          name: 'Keep manual',
          cron: '0 9 * * *',
          source: 'manual',
          owner: { session: 'manual-1', app: '' },
          addedAt: opts.now - 1000,
        },
      ],
    }),
  )

  const report = await runDoctorChecks(opts)
  assert.equal(report.exitCode, 1)

  const scmCheck = findCheck(report, 'hygiene-scm-hosts')
  assert.equal(scmCheck.status, 'warn')
  assert.match(scmCheck.detail, /git\.internal\.example/)
  assert.match(scmCheck.fix, /allow-host git\.internal\.example/)

  const claimsCheck = findCheck(report, 'hygiene-claims')
  assert.equal(claimsCheck.status, 'warn')
  assert.match(claimsCheck.detail, /\/tmp\/stale-repo/)
  assert.match(claimsCheck.fix, /npm run claims -- release --root "\/tmp\/stale-repo" --by sess-live-1111/)
  assert.equal(claimsCheck.items[0].root, '/tmp/stale-repo')

  const missingCheck = findCheck(report, 'hygiene-missing-sessions')
  assert.equal(missingCheck.status, 'warn')
  assert.match(missingCheck.detail, /ghost-parked-1/)
  assert.equal(missingCheck.fix, 'npm run doctor -- --fix --prune-orphans')

  const schedCheck = findCheck(report, 'hygiene-schedules')
  assert.equal(schedCheck.status, 'warn')
  assert.match(schedCheck.detail, /Old one-shot/)
  assert.equal(schedCheck.fix, 'npm run doctor -- --fix')

  // --fix prunes the legacy auto-schedule while preserving manual-1 (and keeps orphaned parked/done without --prune-orphans)
  const fixed = await runDoctorChecks({ ...opts, fix: true })
  assert.equal(findCheck(fixed, 'hygiene-schedules').status, 'ok')
  assert.equal(findCheck(fixed, 'hygiene-missing-sessions').status, 'warn')
  const remainingJobs = JSON.parse(await fsp.readFile(path.join(opts.zarvisHome, 'schedules.json'), 'utf8'))
  assert.deepEqual(remainingJobs.jobs.map((j) => j.name), ['Keep manual'])

  // --fix --prune-orphans prunes orphaned parked/done entries
  const prunedOrphans = await runDoctorChecks({ ...opts, fix: true, pruneOrphans: true })
  assert.equal(findCheck(prunedOrphans, 'hygiene-missing-sessions').status, 'ok')
  const updatedState = JSON.parse(await fsp.readFile(path.join(opts.zarvisHome, 'state.json'), 'utf8'))
  assert.deepEqual(updatedState.parked, {})
  assert.deepEqual(updatedState.done, {})

  // npm run scm -- allow-host clears the unallowlisted host warning
  const { runScmCli } = await import('../lib/scm-cli.mjs')
  const scmLogs = []
  const scmCode = await runScmCli(['allow-host', 'git.internal.example'], {
    home: opts.zarvisHome,
    log: (s) => scmLogs.push(s),
    errLog: () => {},
  })
  assert.equal(scmCode, 0)
  assert.match(scmLogs.join('\n'), /Allowlisted SCM host: git\.internal\.example/)
  const afterScm = await runDoctorChecks(opts)
  assert.equal(findCheck(afterScm, 'hygiene-scm-hosts').status, 'ok')
})

test('--fix --prune-orphans keeps every parked/done entry when the session records cannot be read', async (t) => {
  const { root, opts } = await makeTempEnv(t)
  const stateFile = path.join(opts.zarvisHome, 'state.json')
  const state = { parked: { 'gone-parked': { parkedAt: 1, reason: 'r' } }, done: { 'gone-done': { at: 1 } } }
  await fsp.writeFile(stateFile, JSON.stringify(state))
  const org = path.join(opts.desktopSessionsDir, 'account', 'org')
  await fsp.mkdir(org, { recursive: true })

  const check = async (desktopSessionsDir, label) => {
    const report = await runDoctorChecks({ ...opts, desktopSessionsDir, fix: true, pruneOrphans: true })
    const c = findCheck(report, 'hygiene-missing-sessions')
    assert.equal(c.status, 'warn', label)
    assert.match(c.detail, /cannot tell which sessions are gone.*kept 1 parked and 1 done/, label)
    assert.equal(report.fix.actions.some((a) => a.kind.startsWith('orphaned')), false, label)
    assert.deepEqual(JSON.parse(await fsp.readFile(stateFile, 'utf8')), state, label)
  }

  await check(path.join(root, 'no-such-dir'), 'missing')
  if (process.platform === 'win32' || process.getuid() === 0) return // chmod cannot make a folder unreadable
  for (const dir of [org, opts.desktopSessionsDir]) {
    await fsp.chmod(dir, 0)
    try {
      await check(opts.desktopSessionsDir, dir)
    } finally {
      await fsp.chmod(dir, 0o755)
    }
  }
})

test('a clone path with $, a quote or a backtick is not reported as a missing hook script', async (t) => {
  const { root, opts } = await makeTempEnv(t)
  const cloneDir = path.join(root, process.platform === 'win32' ? 'cl$one `x`' : 'cl$one `x` "y"')
  const hook = path.join(cloneDir, 'hooks', 'zarvis-hook.mjs')
  await fsp.mkdir(path.dirname(hook), { recursive: true })
  await fsp.writeFile(hook, '')
  await fsp.writeFile(opts.claudeSettings, JSON.stringify(addHooks({}, hook)))
  const c = findCheck(await runDoctorChecks({ ...opts, cloneDir }), 'claude-hooks')
  assert.doesNotMatch(c.detail, /missing hook script/)
  assert.equal(c.status, 'ok', c.detail)

  await fsp.rm(hook)
  await fsp.writeFile(opts.claudeSettings, JSON.stringify(addHooks({}, hook)))
  const gone = findCheck(await runDoctorChecks({ ...opts, cloneDir }), 'claude-hooks')
  assert.equal(gone.status, 'fail')
})
