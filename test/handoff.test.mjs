import test from 'node:test'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import path from 'node:path'
import {
  buildHandoffPrompt,
  buildReviewPrompt,
  buildCuePrompt,
  resolveHandoffFolder,
  resolveReviewFolder,
} from '../lib/handoff.mjs'
import { addCue } from '../lib/cues.mjs'
import { startServer } from './helpers/server.mjs'
import { tmpDir } from './helpers/tmp.mjs'

const tmp = () => tmpDir('zarvis-handoff-')

test('resolveHandoffFolder and resolveReviewFolder respect live worktree vs repo root', async () => {
  const rootDir = await tmp()
  const wtDir = await tmp()
  const usable = async (p) => {
    if (!p) return ''
    try { return (await fsp.stat(p)).isDirectory() ? p : '' } catch { return '' }
  }
  const workerLive = { role: 'worker', cwd: wtDir, folder: rootDir }
  assert.equal(await resolveHandoffFolder(workerLive, usable), wtDir)
  assert.equal(await resolveReviewFolder(workerLive, usable), rootDir)

  const workerGoneWt = { role: 'worker', cwd: path.join(rootDir, 'missing-wt'), folder: rootDir }
  assert.equal(await resolveHandoffFolder(workerGoneWt, usable), rootDir)

  const mgr = { role: 'manager', cwd: wtDir, folder: rootDir }
  assert.equal(await resolveHandoffFolder(mgr, usable), rootDir)
})

test('buildHandoffPrompt preserves worker parent tag, PR/MR, handoffNote, and bounds length', () => {
  const row = {
    sessionId: 'worker-11111111',
    role: 'worker',
    managerId: 'mgr-22222222',
    branch: 'fix/issue-31',
    cwd: '/repo/.worktrees/31',
    folder: '/repo',
    worktree: '31',
    links: [{ url: 'https://github.com/org/repo/pull/31', label: 'PR #31' }],
    prStatus: 'checks failing',
    parked: { handoffNote: 'Fix failing test in cues.test.mjs' },
  }
  const prompt = buildHandoffPrompt(row)
  assert.match(prompt, /\[zarvis: role=worker parent=mgr-22222222\]/)
  assert.match(prompt, /Branch: fix\/issue-31/)
  assert.match(prompt, /Worktree: \/repo\/\.worktrees\/31/)
  assert.match(prompt, /https:\/\/github\.com\/org\/repo\/pull\/31 \(checks failing\)/)
  assert.match(prompt, /Fix failing test in cues\.test\.mjs/)
  assert.match(prompt, /git status/)
  assert.match(prompt, /git log/)

  const longRow = { ...row, parked: { handoffNote: 'x'.repeat(5000) } }
  const bounded = buildHandoffPrompt(longRow, { maxChars: 600 })
  assert.ok(bounded.length <= 600)
  assert.match(bounded, /\[zarvis: role=worker parent=mgr-22222222\]/)
  assert.match(bounded, /git status/)

  const mgrPrompt = buildHandoffPrompt({ sessionId: 'mgr-22222222', role: 'manager', branch: 'main', folder: '/repo' })
  assert.match(mgrPrompt, /\[zarvis: role=manager\]/)
  assert.match(mgrPrompt, /Previous session: mgr-22222222/)
})

test('buildHandoffPrompt carries the report with its open items, unless there is a park note', () => {
  const row = { sessionId: 'mgr-22222222', role: 'manager', folder: '/repo', report: { done: 'Merged the fix', openItems: 'PR 7 conflicts', unverified: 'Windows' } }
  const prompt = buildHandoffPrompt(row)
  assert.match(prompt, /Handoff context:\nMerged the fix\nOpen items: PR 7 conflicts\nOnly checked in code: Windows/)
  assert.doesNotMatch(prompt, /Previous session:/)

  const parked = buildHandoffPrompt({ ...row, parked: { handoffNote: 'Park note' } })
  assert.match(parked, /Park note/)
  assert.doesNotMatch(parked, /Merged the fix/)

  assert.match(buildHandoffPrompt({ ...row, report: 'plain text' }), /Handoff context:\nplain text/)
  assert.match(buildHandoffPrompt({ ...row, report: null }), /Previous session: mgr-22222222/)
})

test('buildReviewPrompt builds read-only review prompt and buildCuePrompt expands placeholders', () => {
  const row = {
    sessionId: 'worker-11111111',
    role: 'worker',
    managerId: 'mgr-22222222',
    project: 'zarvis',
    branch: 'feat/handoff',
    cwd: '/repo/.worktrees/handoff',
    folder: '/repo',
    worktree: 'handoff',
    initiative: 'ISSUE-31',
    links: [{ url: 'https://github.com/org/repo/pull/31', label: 'PR #31' }],
  }
  const rev = buildReviewPrompt(row)
  assert.match(rev, /read-only code review/i)
  assert.match(rev, /Do NOT edit files/)
  assert.match(rev, /Branch: feat\/handoff/)
  assert.match(rev, /Worktree: \/repo\/\.worktrees\/handoff/)
  assert.match(rev, /Base diff target: main/)
  assert.match(rev, /https:\/\/github\.com\/org\/repo\/pull\/31/)

  const cuePrompt = buildCuePrompt({ role: 'worker', prompt: 'Inspect {pr} on {branch} ({unknown})' }, row)
  assert.match(cuePrompt, /^\[zarvis: role=worker parent=mgr-22222222\]/)
  assert.match(cuePrompt, /Inspect https:\/\/github\.com\/org\/repo\/pull\/31 on feat\/handoff \(\{unknown\}\)/)
})

test('server: POST /api/handoff and GET /api/cues validate inputs, resolve folders server-side, and respect ZARVIS_DRY_OPEN=1', async () => {
  const home = await tmp()
  const desktop = await tmp()
  const repoDir = await tmp()
  const wtDir = await tmp()
  const mgrCli = 'aaaaaaaa-1111-4111-8111-111111111111'
  const wrkCli = 'bbbbbbbb-2222-4222-8222-222222222222'

  const desktopOrg = path.join(desktop, 'acct', 'org')
  await fsp.mkdir(desktopOrg, { recursive: true })
  await fsp.writeFile(path.join(desktopOrg, `local_${mgrCli}.json`), JSON.stringify({
    sessionId: `local_${mgrCli}`,
    cliSessionId: mgrCli,
    title: 'Manager',
    cwd: repoDir,
    branch: 'main',
    lastActivityAt: Date.now() - 10_000,
  }))
  await fsp.writeFile(path.join(desktopOrg, `local_${wrkCli}.json`), JSON.stringify({
    sessionId: `local_${wrkCli}`,
    cliSessionId: wrkCli,
    title: 'Worker',
    cwd: wtDir,
    originCwd: repoDir,
    worktreeName: 'wt-31',
    branch: 'fix/issue-31',
    lastActivityAt: Date.now() - 5_000,
  }))
  await fsp.writeFile(path.join(home, 'state.json'), JSON.stringify({
    overlays: {},
    roles: {
      [mgrCli]: { role: 'manager', parent: '' },
      [wrkCli]: { role: 'worker', parent: mgrCli },
    },
    parked: {
      [wrkCli]: { reason: 'context high', parkedAt: Date.now(), wake: null, handoffNote: 'Continue issue 31' },
    },
    done: {},
  }))
  await fsp.mkdir(path.join(home, 'links'), { recursive: true })
  await fsp.writeFile(path.join(home, 'links', `${wrkCli}.json`), JSON.stringify({
    sessionId: wrkCli,
    links: [{ url: 'https://github.com/org/repo/pull/31', label: 'PR #31' }],
  }))
  await fsp.mkdir(path.join(home, 'reports'), { recursive: true })
  await fsp.writeFile(path.join(home, 'reports', `${mgrCli}.json`), JSON.stringify({
    sessionId: mgrCli, status: 'ready_for_review', done: 'Shipped the importer', openItems: 'Issue 31 needs a reply', at: Date.now(),
  }))
  await addCue(home, { name: 'Fix CI', role: 'worker', prompt: 'Fix {pr} on {branch}' })

  const server = await startServer({ ZARVIS_HOME: home, ZARVIS_DESKTOP_SESSIONS: desktop })

  try {
    const { base } = server

    const cuesRes = await fetch(`${base}/api/cues`)
    assert.equal(cuesRes.status, 200)
    const cuesJson = await cuesRes.json()
    assert.equal(cuesJson.cues.length, 1)

    // Handoff worker -> launches in live worktree wtDir with parent tag
    const hoRes = await fetch(`${base}/api/handoff`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify({ mode: 'handoff', sessionId: wrkCli, runtime: 'claude' }),
    })
    assert.equal(hoRes.status, 200)
    const ho = await hoRes.json()
    assert.equal(ho.dryRun, true)
    assert.equal(ho.folder, wtDir)
    assert.match(ho.prompt, new RegExp(`\\[zarvis: role=worker parent=${mgrCli}\\]`))
    assert.match(ho.prompt, /Continue issue 31/)

    // Handoff manager with no park note -> its saved report is in the prompt
    const mgrRes = await fetch(`${base}/api/handoff`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify({ mode: 'handoff', sessionId: mgrCli, runtime: 'claude' }),
    })
    assert.equal(mgrRes.status, 200)
    const mgrHo = await mgrRes.json()
    assert.match(mgrHo.prompt, /Shipped the importer\nOpen items: Issue 31 needs a reply/)

    // Review worker -> launches in repo root repoDir, read-only
    const revRes = await fetch(`${base}/api/handoff`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify({ mode: 'review', sessionId: wrkCli, runtime: 'antigravity' }),
    })
    assert.equal(revRes.status, 200)
    const rev = await revRes.json()
    assert.equal(rev.runtime, 'antigravity')
    assert.equal(rev.folder, repoDir)
    assert.match(rev.prompt, /read-only code review/i)

    // Cue -> expands placeholders
    const cueRes = await fetch(`${base}/api/handoff`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify({ mode: 'cue', sessionId: wrkCli, runtime: 'claude', cueName: 'Fix CI' }),
    })
    assert.equal(cueRes.status, 200)
    const cueOut = await cueRes.json()
    assert.equal(cueOut.folder, wtDir)
    assert.match(cueOut.prompt, /Fix https:\/\/github\.com\/org\/repo\/pull\/31 on fix\/issue-31/)

    // Validation checks
    const badMode = await fetch(`${base}/api/handoff`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify({ mode: 'exec', sessionId: wrkCli }),
    })
    assert.equal(badMode.status, 400)

    const missingSession = await fetch(`${base}/api/handoff`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify({ mode: 'handoff', sessionId: 'nonexistent-session-id' }),
    })
    assert.equal(missingSession.status, 404)
  } finally {
    await server.stop()
  }
})
