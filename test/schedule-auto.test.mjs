import test from 'node:test'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { SOURCES, addJob, readJobs, upsertAutoJob, removeAutoJob, cleanupSessionSchedules, autoSchedulesEnabled } from '../lib/schedule.mjs'
import { importAntigravitySidecars, importSchedules } from '../lib/schedule-import.mjs'
import { autoSchedulesAntigravity, handleHook } from '../hooks/zarvis-antigravity-hook.mjs'
import { autoSchedulesClaude } from '../hooks/zarvis-hook.mjs'
import { tmpDir } from './helpers/tmp.mjs'


test('SOURCES includes antigravity and auto helpers never overwrite or delete manual jobs', async () => {
  assert.deepEqual(SOURCES, ['manual', 'claude', 'antigravity'])
  const home = tmpDir('zarvis-sched-auto-')
  const sid = '11111111-1111-4111-8111-111111111111'
  await addJob(home, { name: 'Manual check', cron: '0 * * * *', owner: { session: sid, app: '' } })

  // Upsert with same name must not overwrite manual job
  const blocked = await upsertAutoJob(home, { name: 'Manual check', cron: '*/5 * * * *', externalId: 'ext-1', source: 'claude', owner: { session: sid, app: '' } })
  assert.equal(blocked, null)

  // Auto job with different name succeeds
  const auto = await upsertAutoJob(home, { name: 'Auto check', cron: '*/10 * * * *', externalId: 'ext-2', source: 'antigravity', owner: { session: sid, app: '' } })
  assert.equal(auto.source, 'antigravity')
  assert.equal(auto.externalId, 'ext-2')

  // cleanupSessionSchedules removes only non-manual jobs for that session
  const removed = await cleanupSessionSchedules(home, sid)
  assert.equal(removed, 1)
  const remaining = await readJobs(home)
  assert.deepEqual(remaining.map((j) => [j.name, j.source]), [['Manual check', 'manual']])

  // removeAutoJob never removes manual jobs even if externalId somehow matched
  assert.equal(await removeAutoJob(home, { externalId: 'ext-2' }), null)
})

test('autoSchedulesAntigravity registers CronExpression, DurationSeconds one-shot, and removes on manage_task kill', async () => {
  const home = tmpDir('zarvis-agy-sched-')
  const sid = '22222222-2222-4222-8222-222222222222'
  // 1. CronExpression
  await autoSchedulesAntigravity(
    {
      conversationId: sid,
      toolCall: { name: 'schedule', args: { CronExpression: '15 * * * *', Prompt: 'Check build queue status' } },
    },
    home,
    `Scheduled task ${sid}/task-1`,
  )
  let jobs = await readJobs(home)
  assert.equal(jobs.length, 1)
  assert.equal(jobs[0].source, 'antigravity')
  assert.equal(jobs[0].cron, '15 * * * *')
  assert.equal(jobs[0].externalId, `${sid}/task-1`)
  assert.equal(jobs[0].owner?.session, sid)

  // 2. DurationSeconds (one-shot timer)
  const fixedNow = new Date(2026, 10, 25, 10, 15, 0).getTime()
  await autoSchedulesAntigravity(
    {
      conversationId: sid,
      toolCall: { name: 'schedule', args: { DurationSeconds: 600, Prompt: 'Ping user after 10m' } },
    },
    home,
    `Timer ${sid}/task-2`,
    fixedNow,
  )
  jobs = await readJobs(home)
  assert.equal(jobs.length, 2)
  assert.equal(jobs[1].cron, '25 10 25 11 *')
  assert.equal(jobs[1].externalId, `${sid}/task-2`)

  // 3. manage_task kill removes only the matching taskId
  await autoSchedulesAntigravity(
    {
      conversationId: sid,
      toolCall: { name: 'manage_task', args: { Action: 'kill', TaskId: `${sid}/task-1` } },
    },
    home,
  )
  jobs = await readJobs(home)
  assert.deepEqual(jobs.map((j) => j.externalId), [`${sid}/task-2`])
})

test('autoSchedulesClaude registers CronCreate, removes CronDelete, and SessionEnd cleans up non-manual jobs', async () => {
  const home = tmpDir('zarvis-claude-sched-')
  const sid = '33333333-3333-4333-8333-333333333333'
  await addJob(home, { name: 'Keep manual', cron: '0 9 * * *', owner: { session: sid, app: '' } })

  await autoSchedulesClaude(
    {
      session_id: sid,
      tool_name: 'CronCreate',
      tool_input: { cron: '*/5 * * * *', prompt: 'Poll CI pipeline' },
      tool_response: { id: 'cron-abc' },
    },
    home,
  )
  await autoSchedulesClaude(
    {
      session_id: sid,
      tool_name: 'CronCreate',
      tool_input: { cron: '0 * * * *', prompt: 'Hourly lint check' },
      tool_response: { id: 'cron-def' },
    },
    home,
  )
  let jobs = await readJobs(home)
  assert.equal(jobs.length, 3)

  // CronDelete removes cron-abc
  await autoSchedulesClaude({ session_id: sid, tool_name: 'CronDelete', tool_input: { id: 'cron-abc' } }, home)
  jobs = await readJobs(home)
  assert.deepEqual(jobs.map((j) => j.name), ['Keep manual', 'Hourly lint check'])

  // SessionEnd (`done` mode) removes remaining auto job but keeps manual job
  const hookPath = path.resolve('hooks/zarvis-hook.mjs')
  await new Promise((resolve, reject) => {
    const child = execFile('node', [hookPath, 'done'], { env: { ...process.env, ZARVIS_HOME: home } }, (err) => (err ? reject(err) : resolve()))
    child.stdin.end(JSON.stringify({ session_id: sid }))
  })
  jobs = await readJobs(home)
  assert.deepEqual(jobs.map((j) => [j.name, j.source]), [['Keep manual', 'manual']])
})

test('importAntigravitySidecars parses CRON_TZ, skips disabled/malformed sidecars, and preserves antigravity source', async () => {
  const dir = tmpDir('zarvis-sidecar-')
  const sidecarsDir = path.join(dir, 'sidecars')
  const userConfigFile = path.join(dir, 'user_config.json')
  await fsp.mkdir(path.join(sidecarsDir, 'morning-digest'), { recursive: true })
  await fsp.mkdir(path.join(sidecarsDir, 'disabled-in-cfg'), { recursive: true })
  await fsp.mkdir(path.join(sidecarsDir, 'disabled-self'), { recursive: true })
  await fsp.mkdir(path.join(sidecarsDir, 'not-schedule'), { recursive: true })
  await fsp.mkdir(path.join(sidecarsDir, 'bad-json'), { recursive: true })

  await fsp.writeFile(
    path.join(sidecarsDir, 'morning-digest', 'sidecar.json'),
    JSON.stringify({ builtin: 'schedule', display_name: 'Morning Digest', description: 'Summarize inbox', args: ['CRON_TZ=UTC 0 8 * * 1-5'] }),
  )
  await fsp.writeFile(
    path.join(sidecarsDir, 'disabled-in-cfg', 'sidecar.json'),
    JSON.stringify({ builtin: 'schedule', display_name: 'Disabled Cfg', args: ['0 9 * * *'] }),
  )
  await fsp.writeFile(
    path.join(sidecarsDir, 'disabled-self', 'sidecar.json'),
    JSON.stringify({ builtin: 'schedule', enabled: false, display_name: 'Disabled Self', args: ['0 10 * * *'] }),
  )
  await fsp.writeFile(
    path.join(sidecarsDir, 'not-schedule', 'sidecar.json'),
    JSON.stringify({ builtin: 'mcp', display_name: 'Other' }),
  )
  await fsp.writeFile(path.join(sidecarsDir, 'bad-json', 'sidecar.json'), '{not json')
  await fsp.writeFile(userConfigFile, JSON.stringify({ sidecars: { 'disabled-in-cfg': { enabled: false } } }))

  const raw = await importAntigravitySidecars({ sidecarsDir, userConfigFile })
  assert.equal(raw.length, 1)
  assert.equal(raw[0].name, 'Morning Digest')
  assert.equal(raw[0].cron, '0 8 * * 1-5')
  assert.equal(raw[0].source, 'antigravity')
  assert.match(raw[0].note, /Summarize inbox/)

  const validated = await importSchedules([() => importAntigravitySidecars({ sidecarsDir, userConfigFile })])
  assert.equal(validated.length, 1)
  assert.equal(validated[0].source, 'antigravity')
})

test('ZARVIS_AUTO_SCHEDULES=0 and state.autoSchedules=false disable auto-registration', async () => {
  const home = tmpDir('zarvis-sched-optout-')
  const prevEnv = process.env.ZARVIS_AUTO_SCHEDULES
  try {
    const sid = '44444444-4444-4444-8444-444444444444'
    assert.equal(autoSchedulesEnabled(home, {}), true)
    assert.equal(autoSchedulesEnabled(home, { ZARVIS_AUTO_SCHEDULES: '0' }), false)

    process.env.ZARVIS_AUTO_SCHEDULES = '0'
    await autoSchedulesClaude({ session_id: sid, tool_name: 'CronCreate', tool_input: { cron: '0 * * * *', prompt: 'Should skip' } }, home)
    assert.equal((await readJobs(home)).length, 0)

    delete process.env.ZARVIS_AUTO_SCHEDULES
    await fsp.writeFile(path.join(home, 'state.json'), JSON.stringify({ autoSchedules: false }))
    assert.equal(autoSchedulesEnabled(home, {}), false)
    await autoSchedulesAntigravity({ conversationId: sid, toolCall: { name: 'schedule', args: { CronExpression: '0 * * * *', Prompt: 'Should skip too' } } }, home)
    assert.equal((await readJobs(home)).length, 0)
  } finally {
    if (prevEnv === undefined) delete process.env.ZARVIS_AUTO_SCHEDULES
    else process.env.ZARVIS_AUTO_SCHEDULES = prevEnv
  }
})

test('Antigravity handleHook registers schedule on pre_tool_use, removes on post_tool_use/kill, and cleans up on stop/session_end (#35)', async () => {
  const home = tmpDir('zarvis-agy-hook-sched-')
  const prevHome = process.env.ZARVIS_HOME
  process.env.ZARVIS_HOME = home
  try {
    const sid = '55555555-5555-4555-8555-555555555555'
    const trFile = path.join(home, 'transcript.jsonl')

    // 1. pre_tool_use registers schedule immediately with stepIdx-based externalId
    await handleHook('pre_tool_use', {
      conversationId: sid,
      stepIdx: 7,
      transcriptPath: trFile,
      toolCall: {
        name: 'schedule',
        args: { CronExpression: '0 13-17 25 11 *', MaxIterations: 5, Prompt: 'Check PR queue' },
      },
    })
    let jobs = await readJobs(home)
    assert.equal(jobs.length, 1)
    assert.equal(jobs[0].externalId, `${sid}/task-7`)
    assert.equal(jobs[0].maxIterations, 5)

    // 2. manage_task(kill) removes it, and subsequent post_tool_use of the killed schedule does NOT re-add it
    await handleHook('post_tool_use', {
      conversationId: sid,
      stepIdx: 9,
      toolCall: { name: 'manage_task', args: { Action: 'kill', TaskId: `${sid}/task-7` } },
    })
    assert.equal((await readJobs(home)).length, 0)

    await fsp.writeFile(
      trFile,
      `${JSON.stringify({
        step_index: 7,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        content: `Task id "${sid}/task-7" killed.`,
      })}\n`,
    )
    await handleHook('post_tool_use', {
      conversationId: sid,
      stepIdx: 7,
      transcriptPath: trFile,
      toolCall: {
        name: 'schedule',
        args: { CronExpression: '0 13-17 25 11 *', MaxIterations: 5, Prompt: 'Check PR queue' },
      },
    })
    assert.equal((await readJobs(home)).length, 0)

    // 3. DurationSeconds one-shot registered on pre_tool_use is removed when post_tool_use fires via transcript fallback
    await handleHook('pre_tool_use', {
      conversationId: sid,
      stepIdx: 11,
      transcriptPath: trFile,
      toolCall: {
        name: 'schedule',
        args: { DurationSeconds: 90, Prompt: 'Short one-shot timer' },
      },
    })
    jobs = await readJobs(home)
    assert.equal(jobs.length, 1)
    assert.equal(jobs[0].oneShot, true)
    assert.equal(jobs[0].maxIterations, 1)
    assert.ok(jobs[0].expiresAt > jobs[0].addedAt)

    await fsp.appendFile(
      trFile,
      `${JSON.stringify({
        step_index: 11,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        content: `Tool is running as a background task with task id: ${sid}/task-11`,
      })}\n`,
    )
    await handleHook('post_tool_use', {
      conversationId: sid,
      stepIdx: 11,
      transcriptPath: trFile,
      toolCall: {
        name: 'schedule',
        args: { DurationSeconds: 90, Prompt: 'Short one-shot timer' },
      },
    })
    assert.equal((await readJobs(home)).length, 0)

    // 4. Stop(fullyIdle: true) cleans non-daemon jobs while preserving IsDaemon jobs; session_end cleans all
    await handleHook('pre_tool_use', {
      conversationId: sid,
      stepIdx: 12,
      toolCall: { name: 'schedule', args: { CronExpression: '*/10 * * * *', Prompt: 'Turn-scoped cron' } },
    })
    await handleHook('pre_tool_use', {
      conversationId: sid,
      stepIdx: 13,
      toolCall: { name: 'schedule', args: { CronExpression: '0 * * * *', IsDaemon: true, Prompt: 'Standing daemon cron' } },
    })
    assert.equal((await readJobs(home)).length, 2)

    await handleHook('stop', { conversationId: sid, fullyIdle: true })
    jobs = await readJobs(home)
    assert.deepEqual(jobs.map((j) => j.name), ['Standing daemon cron'])

    await handleHook('session_end', { conversationId: sid })
    assert.equal((await readJobs(home)).length, 0)

    // 5. Fallback removal on post_tool_use when stepIdx is absent or mismatches externalId
    await handleHook('pre_tool_use', {
      conversationId: sid,
      toolCall: { name: 'schedule', args: { CronExpression: '*/15 * * * *', Prompt: 'No stepIdx cron' } },
    })
    jobs = await readJobs(home)
    assert.equal(jobs.length, 1)
    assert.equal(jobs[0].externalId, undefined)

    await handleHook('post_tool_use', {
      conversationId: sid,
      stepIdx: 99,
      toolCall: { name: 'schedule', args: { CronExpression: '*/15 * * * *', Prompt: 'No stepIdx cron' } },
    })
    assert.equal((await readJobs(home)).length, 0)
  } finally {
    if (prevHome === undefined) delete process.env.ZARVIS_HOME
    else process.env.ZARVIS_HOME = prevHome
  }
})

const OPENING = 'Check the release queue and report anything that needs a human: ' // longer than a job name

test('crons with the same opening are all kept, and CronDelete removes only its own (#72)', async () => {
  const home = tmpDir('zarvis-sched-same-')
  const sid = '66666666-6666-4666-8666-666666666666'
  const create = (id, n) =>
    autoSchedulesClaude({ session_id: sid, tool_name: 'CronCreate', tool_input: { cron: `${n} 15 * * *`, prompt: OPENING + n }, tool_response: { id } }, home)
  const names = async () => (await readJobs(home)).map((j) => [j.externalId, j.name])
  const base = OPENING.slice(0, 60).trim()
  const nth = (n) => `${base.slice(0, 56).trimEnd()} (${n})`

  await create('a', 1)
  await create('b', 2)
  await create('c', 3)
  assert.deepEqual(await names(), [['a', base], ['b', nth(2)], ['c', nth(3)]])
  assert.ok((await readJobs(home)).every((j) => j.name.length <= 60))

  // Registering an id again keeps one job and adds no further number
  await create('b', 2)
  await create('b', 2)
  assert.deepEqual(await names(), [['a', base], ['c', nth(3)], ['b', nth(2)]])

  await autoSchedulesClaude({ session_id: sid, tool_name: 'CronDelete', tool_input: { id: 'b' } }, home)
  assert.deepEqual(await names(), [['a', base], ['c', nth(3)]])
})

test('upsertAutoJob replaces by name when either job has no id, and never overwrites a manual job (#72)', async () => {
  const home = tmpDir('zarvis-sched-replace-')
  const put = (name, externalId, cron = '0 * * * *') => upsertAutoJob(home, { name, externalId, cron })
  const jobs = async () => (await readJobs(home)).map((j) => [j.name, j.externalId || '', j.cron])

  await put('a', '')
  await put('a', 'x', '1 * * * *')
  assert.deepEqual(await jobs(), [['a', 'x', '1 * * * *']])
  await put('a', '', '2 * * * *')
  assert.deepEqual(await jobs(), [['a', '', '2 * * * *']])

  // A known id whose new name belongs to a manual job is numbered beside it
  await addJob(home, { name: 'mine', cron: '3 * * * *' })
  await put('b', 'y')
  await put('mine', 'y', '4 * * * *')
  assert.equal(await put('mine', 'z'), null)
  assert.deepEqual((await jobs()).slice(1), [['mine', '', '3 * * * *'], ['mine (2)', 'y', '4 * * * *']])
})

test('Antigravity keeps schedules with the same opening, and each post_tool_use removes only its own (#72)', async () => {
  const home = tmpDir('zarvis-agy-same-')
  const sid = '77777777-7777-4777-8777-777777777777'
  const call = (mode, stepIdx, n, response) =>
    autoSchedulesAntigravity(
      { conversationId: sid, stepIdx, toolCall: { name: 'schedule', args: { CronExpression: '0 * * * *', Prompt: OPENING + n } } },
      home, response, Date.now(), mode,
    )
  const ids = async () => (await readJobs(home)).map((j) => j.externalId)

  for (const n of [1, 2, 3]) await call('pre_tool_use', n, n)
  assert.equal((await readJobs(home)).length, 3)

  // The finished call reports another task id: its job is still found by its step id
  await call('post_tool_use', 2, 2, `task id: ${sid}/task-99`)
  assert.deepEqual(await ids(), [`${sid}/task-1`, `${sid}/task-3`])
  // Already gone: nothing else is taken in its place
  await call('post_tool_use', 2, 2)
  assert.deepEqual(await ids(), [`${sid}/task-1`, `${sid}/task-3`])

  // With no id at all, a numbered job is found by name, cron and note
  await call('post_tool_use', undefined, 3)
  assert.deepEqual(await ids(), [`${sid}/task-1`])
})
