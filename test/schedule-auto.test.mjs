import test from 'node:test'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { jobScheduleRuns, SOURCES, addJob, readJobs, upsertAutoJob, removeAutoJob, cleanupSessionSchedules, autoSchedulesEnabled } from '../lib/schedule.mjs'
import { importAntigravitySidecars, importSchedules } from '../lib/schedule-import.mjs'
import { autoSchedulesAntigravity, handleHook } from '../hooks/zarvis-antigravity-hook.mjs'
import { autoSchedulesClaude } from '../hooks/zarvis-hook.mjs'
import { sleepSeconds } from '../lib/timers.mjs'
import { cronAt, describeCron } from '../lib/cron.mjs'
import { scheduleView } from '../lib/schedule-view.mjs'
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

const TIMER_SID = '77777777-7777-4777-8777-777777777777'
const T0 = new Date(2026, 10, 25, 10, 0, 20).getTime()
const MIN = 60000
const claude = (tool_name, tool_input, tool_response, extra = {}) => ({ session_id: TIMER_SID, tool_name, tool_input, tool_response, ...extra })
const bgSleep = (command, id = 'bg1', extra = {}) => claude('Bash', { command, run_in_background: true, ...extra }, { backgroundTaskId: id })
const runHook = (mode, payload, home) =>
  new Promise((resolve, reject) => {
    const child = execFile('node', [path.resolve('hooks/zarvis-hook.mjs'), mode], { env: { ...process.env, ZARVIS_HOME: home } }, (err) => (err ? reject(err) : resolve()))
    child.stdin.end(JSON.stringify(payload))
  })

test('sleepSeconds accepts only a command that does nothing but sleep', () => {
  for (const [cmd, sec] of [
    ['sleep 1620; echo', 1620],
    ['sleep 1620', 1620],
    ['sleep 27m && echo "check CI; then (maybe) merge"', 1620],
    ["  sleep 1h 30m\necho 'done & dusted'", 5400],
    ['sleep 90; printf "%s\\n" "$NAME"; true;', 90],
    ['sleep 60; npm test', 0],
    ['sleep 60 && echo ok && git push', 0],
    ['sleep 60; echo "$(git push)"', 0],
    ['sleep 60; echo `date`', 0],
    ['sleep 60; echo hi > out.txt', 0],
    ['sleep 60 || echo no', 0],
    ['sleep 60 & echo', 0],
    ['until grep -q DONE out; do sleep 5; done', 0],
    ['sleep infinity', 0],
    ['sleep $N; echo', 0],
    ['sleep', 0],
    ['echo; sleep 60', 0],
    [undefined, 0],
  ]) assert.equal(sleepSeconds(cmd), sec, String(cmd))
})

test('a background sleep is a one-shot timer that expires when it fires', async () => {
  const home = tmpDir('zarvis-sleep-')
  await autoSchedulesClaude(bgSleep('sleep 1620; echo', 'bg1'), home, T0)
  const [job] = await readJobs(home)
  assert.deepEqual([job.name, job.cron, job.note, job.externalId, job.oneShot, job.owner.session], ['Wake-up timer', '27 10 25 11 *', 'sleep 1620; echo', 'bg1', true, TIMER_SID])

  const view = await scheduleView(home, { now: T0 })
  const shown = view.jobs.find((j) => j.name === 'Wake-up timer')
  assert.equal(shown.next, T0 + 27 * MIN) // to the second, not the start of the minute
  assert.equal(shown.runs.length, 1)
  assert.equal(shown.desc, 'Nov 25, 10:27')
  assert.equal((await scheduleView(home, { now: T0 + 28 * MIN })).jobs.some((j) => j.name === 'Wake-up timer'), false)

  // A second timer is a second job, named by its description when it has one.
  await autoSchedulesClaude(bgSleep('sleep 10m', 'bg2'), home, T0)
  await autoSchedulesClaude(bgSleep('sleep 10m', 'bg3', { description: 'Recheck CI' }), home, T0)
  assert.deepEqual((await readJobs(home)).map((j) => j.name), ['Wake-up timer', 'Wake-up timer (2)', 'Recheck CI'])
})

test('sleeps that are not timers stay off the schedule', async () => {
  const home = tmpDir('zarvis-sleep-no-')
  await autoSchedulesClaude(claude('Bash', { command: 'sleep 300; echo' }, {}), home, T0) // foreground
  await autoSchedulesClaude(bgSleep('sleep 300; npm test'), home, T0)
  await autoSchedulesClaude(bgSleep('sleep 20; echo'), home, T0) // too short
  await autoSchedulesClaude(bgSleep('sleep 9999999'), home, T0) // a keep-alive
  await autoSchedulesClaude({ ...bgSleep('sleep 300; echo'), agent_id: 'sub1' }, home, T0)
  assert.deepEqual(await readJobs(home), [])
})

test('stopping a background sleep takes its timer off the schedule, by TaskStop or the Stop list', async () => {
  const home = tmpDir('zarvis-sleep-stop-')
  await runHook('work', { ...bgSleep('sleep 1620; echo', 'bg1'), hook_event_name: 'PostToolUse' }, home)
  await runHook('work', { ...bgSleep('sleep 1700; echo', 'bg2'), hook_event_name: 'PostToolUse' }, home)
  await runHook('work', { ...bgSleep('sleep 1800; echo', 'bg3'), hook_event_name: 'PostToolUse' }, home)
  assert.deepEqual((await readJobs(home)).map((j) => j.externalId), ['bg1', 'bg2', 'bg3'])
  await runHook('work', { ...claude('TaskStop', { task_id: 'bg1' }, {}), hook_event_name: 'PostToolUse' }, home)
  assert.deepEqual((await readJobs(home)).map((j) => j.externalId), ['bg2', 'bg3'])
  await runHook('idle', { session_id: TIMER_SID, hook_event_name: 'Stop', background_tasks: [{ id: 'bg3', type: 'shell', status: 'running', command: 'sleep 1800; echo' }] }, home)
  assert.deepEqual((await readJobs(home)).map((j) => j.externalId), ['bg3'])
  await runHook('done', { session_id: TIMER_SID, hook_event_name: 'SessionEnd' }, home)
  assert.deepEqual(await readJobs(home), [])
})

test('ScheduleWakeup keeps one pending timer per session and stop removes it', async () => {
  const home = tmpDir('zarvis-wakeup-')
  const wake = (input, resp) => autoSchedulesClaude(claude('ScheduleWakeup', input, resp), home, T0)
  await wake({ delaySeconds: 1200, reason: 'Watching the CI run', prompt: '/loop check CI' }, { scheduledFor: T0 + 21 * MIN, clampedDelaySeconds: 1200, wasClamped: false })
  const [job] = await readJobs(home)
  assert.deepEqual([job.name, job.note, job.expiresAt, job.oneShot], ['Watching the CI run', '/loop check CI', T0 + 21 * MIN, true])

  await wake({ delaySeconds: 1800, reason: 'Still building', prompt: '<<autonomous-loop-dynamic>>' }) // no response object: use the delay
  let jobs = await readJobs(home)
  assert.deepEqual(jobs.map((j) => [j.name, j.note, j.cron]), [['Still building', 'Still building', cronAt(T0 + 30 * MIN)]])

  await wake({ delaySeconds: 120, reason: 'Refused' }, 'Error: `prompt` is required when `stop` is not true.')
  jobs = await readJobs(home)
  assert.deepEqual(jobs.map((j) => j.name), ['Still building'])

  await wake({ stop: true }, {})
  assert.deepEqual(await readJobs(home), [])
})

test('a CronCreate with recurring: false expires at its first run; a recurring one does not', async () => {
  const home = tmpDir('zarvis-cron-once-')
  await autoSchedulesClaude(claude('CronCreate', { cron: '30 14 25 11 *', prompt: 'Check the deploy', recurring: false }, { id: 'c1' }), home, T0)
  await autoSchedulesClaude(claude('CronCreate', { cron: '7 * * * *', prompt: 'Hourly check', recurring: true }, { id: 'c2' }), home, T0)
  const names = async (now) => (await scheduleView(home, { now })).jobs.map((j) => j.name).filter((n) => /Check the deploy|Hourly check/.test(n))
  assert.deepEqual(await names(T0), ['Check the deploy', 'Hourly check'])
  assert.deepEqual(await names(new Date(2026, 10, 25, 14, 31).getTime()), ['Hourly check'])
})

test('describeCron reads a pinned date as a date', () => {
  assert.equal(describeCron('5 9 3 1 *'), 'Jan 3, 09:05')
})

test('a one-shot runs at its exact time, whatever its cron says in this time zone', () => {
  // The cron is hours away from expiresAt, as when the hook and the server disagree about the zone.
  const job = { name: 'Timer', cron: '27 16 25 11 *', addedAt: T0, expiresAt: T0 + 27 * MIN, maxIterations: 1, oneShot: true }
  const at = (now, opts) => jobScheduleRuns(job, { now, end: T0 + 60 * MIN, ...opts })
  assert.deepEqual(at(T0), { expired: false, runs: [T0 + 27 * MIN], next: T0 + 27 * MIN })
  assert.equal(at(T0 + 27 * MIN - 1).next, T0 + 27 * MIN)
  assert.equal(at(T0 + 27 * MIN).expired, true)
  assert.deepEqual(at(T0, { light: true }).runs, [])
  assert.deepEqual(at(T0, { end: T0 + MIN }), { expired: false, runs: [], next: T0 + 27 * MIN })
})
