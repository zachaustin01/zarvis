import test from 'node:test'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { startServer } from './helpers/server.mjs'
import { tmpDir } from './helpers/tmp.mjs'

const tmp = () => tmpDir('zarvis-snap-')

test('server: /api/tree sets runtime and link on archived parked sessions, and /api/queue works with unified tick snapshot', async () => {
  const home = await tmp()
  const desktop = await tmp()
  const cliId = '11111111-1111-4111-8111-111111111111'
  const deskId = 'local_11111111-1111-4111-8111-111111111111'

  const desktopOrg = path.join(desktop, 'acct', 'org')
  await fsp.mkdir(desktopOrg, { recursive: true })
  await fsp.writeFile(
    path.join(desktopOrg, `${deskId}.json`),
    JSON.stringify({
      sessionId: deskId,
      cliSessionId: cliId,
      title: 'Archived parked session',
      cwd: '/tmp/repo',
      branch: 'feat/test',
      isArchived: true,
      lastActivityAt: Date.now() - 60_000,
    }),
  )
  await fsp.writeFile(
    path.join(home, 'state.json'),
    JSON.stringify({
      overlays: {},
      roles: {},
      parked: {
        [cliId]: { reason: 'waiting on review', parkedAt: Date.now() - 10_000, wake: null, handoffNote: '' },
      },
      done: {},
    }),
  )

  const server = await startServer({ ZARVIS_HOME: home, ZARVIS_DESKTOP_SESSIONS: desktop })

  try {
    const { base } = server

    const qRes = await fetch(`${base}/api/queue`)
    assert.equal(qRes.status, 200)
    const q = await qRes.json()
    assert.ok(Array.isArray(q.queue))
    assert.ok(Array.isArray(q.claims))
    assert.ok(Array.isArray(q.events))
    assert.equal(q.hook.status, 'absent')

    const tRes = await fetch(`${base}/api/tree`)
    assert.equal(tRes.status, 200)
    const tree = await tRes.json()
    assert.equal(tree.archived.length, 1)
    assert.equal(tree.archived[0].sessionId, cliId)
    assert.equal(tree.archived[0].runtime, 'claude')
    assert.equal(tree.archived[0].link, `claude://claude.ai/epitaxy/${deskId}`)
  } finally {
    await server.stop()
  }
})

test('server: the interface keeps a row with no signal; rows carry context and links, never a transcript path; version and static types', async () => {
  const home = tmp()
  const desktop = tmp()
  const [iface, worker] = ['aaaaaaaa', 'bbbbbbbb'].map((c) => `${c}-1111-4111-8111-00000000000a`)
  const org = path.join(desktop, 'acct', 'org')
  for (const dir of [org, path.join(home, 'roles'), path.join(home, 'working'), path.join(home, 'links')]) await fsp.mkdir(dir, { recursive: true })
  const write = (file, value) => fsp.writeFile(file, JSON.stringify(value))
  for (const [id, role] of [[iface, 'interface'], [worker, 'worker']]) {
    await write(path.join(org, `local_${id}.json`), { sessionId: `local_${id}`, cliSessionId: id, title: role, cwd: home, lastActivityAt: Date.now() })
    await write(path.join(home, 'roles', `${id}.json`), { sessionId: id, role, parent: '' })
  }
  const transcript = path.join(home, 'transcript.jsonl')
  await fsp.writeFile(transcript, `${JSON.stringify({ type: 'assistant', message: { role: 'assistant', model: 'claude-sonnet-5', usage: { input_tokens: 50_000 } } })}\n`)
  await write(path.join(home, 'working', `${worker}.json`), { sessionId: worker, cwd: home, at: Date.now(), state: 'working', transcriptPath: transcript })
  const links = [{ url: 'https://example.com/run/1', label: 'run' }]
  await write(path.join(home, 'links', `${worker}.json`), { sessionId: worker, links })

  const server = await startServer({ ZARVIS_HOME: home, ZARVIS_DESKTOP_SESSIONS: desktop })
  try {
    const get = (route) => fetch(server.base + route)
    const { queue } = await (await get('/api/queue')).json()
    const tree = await (await get('/api/tree')).json()
    const row = (id) => queue.find((r) => r.sessionId === id)
    assert.equal(row(iface)?.state, 'unknown')
    const node = [...tree.orphans, ...tree.unclassified].find((n) => n.sessionId === worker)
    for (const r of [row(worker), node]) {
      assert.equal(r.ctx.tokens, 50_000)
      assert.deepEqual(r.links.map((l) => l.url), [links[0].url])
    }
    assert.ok(!JSON.stringify([queue, tree]).includes(transcript), 'the transcript path stays on the server')
    assert.match((await (await get('/api/version')).json()).version, /\w/)
    for (const [file, type] of [['/icon.svg', 'image/svg+xml'], ['/apple-touch-icon.png', 'image/png'], ['/manifest.webmanifest', 'application/manifest+json']]) {
      assert.ok((await get(file)).headers.get('content-type').startsWith(type), file)
    }
  } finally {
    await server.stop()
  }
})

test('server: /api/tree enriches aged-out Antigravity role-only workers with title and antigravity runtime', async () => {
  const home = await tmp()
  const desktop = await tmp()
  const agy = await tmp()
  const mgrId = '22222222-2222-4222-8222-222222222222'
  const workerId = '33333333-3333-4333-8333-333333333333'

  await fsp.mkdir(path.join(home, 'roles'), { recursive: true })
  await fsp.writeFile(path.join(home, 'roles', `${mgrId}.json`), JSON.stringify({ sessionId: mgrId, role: 'manager', parent: '' }))
  await fsp.writeFile(path.join(home, 'roles', `${workerId}.json`), JSON.stringify({ sessionId: workerId, role: 'worker', parent: mgrId }))
  await fsp.mkdir(path.join(agy, 'annotations'), { recursive: true })
  await fsp.writeFile(path.join(agy, 'annotations', `${mgrId}.pbtxt`), 'title:"Strategy Manager"')
  await fsp.mkdir(path.join(agy, 'brain', workerId, '.system_generated', 'logs'), { recursive: true })
  await fsp.writeFile(
    path.join(agy, 'brain', workerId, '.system_generated', 'logs', 'transcript.jsonl'),
    `${JSON.stringify({
      type: 'SYSTEM_MESSAGE',
      content: `[Message] sender=${mgrId} content=You have just started. Your assignment (recorded on the board as #1 for @accuracy): Evaluate accuracy`,
    })}\n`,
  )

  const server = await startServer({ ZARVIS_HOME: home, ZARVIS_DESKTOP_SESSIONS: desktop, ANTIGRAVITY_HOME: agy })

  try {
    const tRes = await fetch(`${server.base}/api/tree`)
    assert.equal(tRes.status, 200)
    const tree = await tRes.json()
    const mgr = tree.managers.find((m) => m.sessionId === mgrId)
    assert.ok(mgr, 'manager present in /api/tree')
    assert.equal(mgr.runtime, 'antigravity')
    assert.equal(mgr.children.length, 1)
    assert.equal(mgr.children[0].sessionId, workerId)
    assert.equal(mgr.children[0].runtime, 'antigravity')
    assert.equal(mgr.children[0].title, '@accuracy: Evaluate accuracy')
  } finally {
    await server.stop()
    await Promise.all([
    ])
  }
})
