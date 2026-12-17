// The resource CLI's logic: a session requests, holds and releases a named outside resource (a deploy
// slot, a shared service, a fixture), queueing behind its current holder. Writes only
// ~/.zarvis/resources/ and, when someone reaches the front of a queue, a notification and a ticker line.
//
//   request <key> --by <session> [--wait [--timeout <sec>]] [--dry-run] [--json]
//   release <key> --by <session> [--dry-run] [--json]      (the holder releases; a waiter leaves the queue)
//   status <key> [--by <session>] [--json]
//   list [--json]
//
// `--by` takes the CLI session id or the app's `local_…` id; without it the calling session is CLAUDE_CODE_SESSION_ID.
// Exit codes: 0 done (held, queued, released, listed), 3 `request --wait --timeout` gave up still queued,
// 1 refused (a failed check, a bad key), 2 internal error. `--json` output carries `action` either way.
import { SAFE_ID, zarvisHome, realDeps, sessionName, sessionProcess, STALE_MS } from './claims.mjs'
import { resolveBy } from './events-cli.mjs'
import { appendNotifications } from './notifications.mjs'
import { appendEvent, buildEvent } from './events.mjs'
import { cleanResourceKey, readChecks, checkFor, readResource, readResources, resourceView, requestResource, releaseResource, readyNotification } from './resources.mjs'

const USAGE =
  'usage: npm run resource -- request <key> --by <session> [--wait [--timeout <sec>]] [--dry-run] [--json] | release <key> --by <session> [--dry-run] [--json] | status <key> [--by <session>] [--json] | list [--json]'
const refuse = (msg) => Object.assign(new Error(msg), { refusal: true })
const FLAGS = { '--by': 'by', '--timeout': 'timeout' }
export const QUEUED_EXIT = 3
const POLL_MS = 2000

export function parseArgs(argv) {
  const out = { cmd: argv[0] || '', key: '', by: '', json: false, dryRun: false, wait: false, timeout: '' }
  const rest = argv.slice(1)
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]
    if (FLAGS[a]) {
      if (i + 1 >= rest.length) throw refuse(`${a} needs a value`)
      out[FLAGS[a]] = rest[++i]
    } else if (a === '--json') out.json = true
    else if (a === '--dry-run') out.dryRun = true
    else if (a === '--wait') out.wait = true
    else if (a.startsWith('--')) throw refuse(`unknown option ${a}`)
    else if (!out.key && out.cmd !== 'list') out.key = a
    else throw refuse(`unexpected argument ${a}`)
  }
  return out
}

const ago = (ms) => {
  const m = Math.max(0, Math.round(ms / 60000))
  return m < 1 ? 'just now' : m < 60 ? `${m}m ago` : `${Math.round(m / 60)}h ago`
}

function describeView(v, now, sid = '') {
  const h = v.holder
  const holder = !h ? 'free' : `held by ${h.name}${h.sessionId === sid ? ' (you)' : ''}${h.status === 'granted' ? ' (granted, check pending)' : ''}${h.live ? '' : h.stale ? ` (stale: no write for ${Math.round(STALE_MS / 3600000)}h+)` : ' (dead)'} since ${ago(now - h.since)}`
  const queue = v.queue.length ? ` · queue: ${v.queue.map((q) => `${q.position}. ${q.name}${q.sessionId === sid ? ' (you)' : ''}`).join(', ')}` : ''
  const free = v.free ? ` · free for ${v.queue[0].name}: its next request takes it` : ''
  return `${v.key}  ${holder}${queue}${free}`
}

/**
 * Run one command. Returns the exit code; prints result lines (or one refusal line).
 * opts: home, now(), env, deps (records for --by), probes (liveness), self(), name(id), sleep(ms), log, err.
 */
export async function runResource(argv, { home = zarvisHome(), now = () => Date.now(), env = process.env, deps, probes = realDeps, self, name, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = console.log, err = console.error } = {}) {
  let a = { json: false }
  try {
    a = parseArgs(argv)
    if (!['request', 'release', 'status', 'list'].includes(a.cmd)) throw Object.assign(refuse(`unknown command ${a.cmd || '(none)'}`), { usage: true })
    const print = (obj, text) => log(a.json ? JSON.stringify(obj, null, 2) : text)

    if (a.cmd === 'list') {
      const t = now()
      const views = readResources(home)
        .map((e) => resourceView(e, t, probes))
        .filter((v) => v.holder || v.queue.length)
      if (a.json) log(JSON.stringify(views, null, 2))
      else if (!views.length) log('no resources held or queued')
      else for (const v of views) log(describeView(v, t))
      return 0
    }

    if (!a.key) throw refuse(`${a.cmd} needs a resource key, for example: ${a.cmd} staging:api`)
    const key = cleanResourceKey(a.key)
    let sid = ''
    if (a.by) sid = await resolveBy(a.by, deps)
    else if (SAFE_ID.test(env.CLAUDE_CODE_SESSION_ID || '')) sid = env.CLAUDE_CODE_SESSION_ID

    if (a.cmd === 'status') {
      const t = now()
      const res = readResource(home, key)
      const v = res ? resourceView({ id: '', res }, t, probes) : { key, holder: null, queue: [], free: false }
      const mine = sid && v.holder?.sessionId === sid ? 'holder' : sid && v.queue.find((q) => q.sessionId === sid) ? 'queued' : ''
      const position = mine === 'queued' ? v.queue.find((q) => q.sessionId === sid).position : 0
      const yours = mine === 'holder' ? (v.holder.status === 'granted' ? ' · you are next: run request to confirm it' : ' · you hold it') : mine === 'queued' ? ` · you are #${position} in the queue` : ''
      print({ ...v, you: mine || null, ...(position ? { position } : {}) }, `${describeView(v, t, sid)}${yours}`)
      return 0
    }

    if (!sid) throw refuse('--by <your session id> is required')
    const ctx = {
      home,
      get now() {
        return now()
      },
      deps: probes,
      env,
      checks: readChecks(home, env.HOME || ''),
      self: self || (() => sessionProcess({ from: 'cli' })),
      name: name || ((id) => sessionName(id)),
      async notify(entry, k) {
        await appendNotifications(home, [readyNotification(k, entry, { now: now() })]).catch(() => {})
        await appendEvent(home, buildEvent({ text: `${k} → ${entry.name || entry.sessionId.slice(0, 8)} (next in line)`, kind: 'info', sessionId: entry.sessionId }, now())).catch(() => {})
      },
    }

    if (a.cmd === 'release') {
      const r = await releaseResource(key, sid, ctx, { dryRun: a.dryRun })
      const text =
        r.action === 'nothing' ? `nothing to release: this session neither holds nor waits for ${key}`
        : r.action === 'left queue' ? `left the queue for ${key}`
        : r.action === 'would leave queue' ? `would leave the queue for ${key} (position ${r.position})`
        : r.action === 'would release' ? `would release ${key}${r.check ? ` after its release check (${r.check})` : ''}`
        : `released ${key}${r.next ? ` · next: ${r.next.name || r.next.sessionId.slice(0, 8)} (notified)` : ''}`
      print({ ...r, next: r.next ? { sessionId: r.next.sessionId, name: r.next.name, status: r.next.status } : null }, text)
      if (!a.dryRun && r.action === 'released') await appendEvent(home, buildEvent({ text: `released ${key}`, kind: 'info', sessionId: sid }, now())).catch(() => {})
      return 0
    }

    // request
    if (a.wait && a.dryRun) throw refuse('--wait and --dry-run do not go together')
    const timeoutSec = a.timeout === '' ? 0 : Number(a.timeout)
    if (a.timeout !== '' && (!a.wait || !Number.isFinite(timeoutSec) || timeoutSec <= 0)) throw refuse('--timeout <seconds> goes with --wait and must be a positive number')
    const deadline = timeoutSec ? now() + timeoutSec * 1000 : Infinity
    for (let first = true; ; first = false) {
      const r = await requestResource(key, sid, ctx, { dryRun: a.dryRun })
      if (r.action === 'queued' && a.wait && now() < deadline) {
        if (first && !a.json) log(`queued for ${key} at position ${r.position} behind ${r.holder.name}; waiting…`)
        await sleep(POLL_MS)
        continue
      }
      const check = checkFor(ctx.checks, key)
      const text =
        r.action === 'held' ? `holding ${key}${r.check ? ` · check passed: ${r.check}` : ''}`
        : r.action === 'already held' ? `already holding ${key}`
        : r.action === 'would hold' ? `would hold ${key}`
        : r.action === 'would check' ? `would run the claim check (${r.check}) and then hold ${key}`
        : r.action === 'would queue' ? `would queue for ${key} at position ${r.position} behind ${r.holder.name}`
        : `queued for ${key} at position ${r.position} behind ${r.holder.name}${a.wait ? ' (gave up waiting)' : ''}. When it is your turn you become holder and get a Zarvis notification${check?.on.includes('claim') ? '; then run request again to pass its check' : ''}. Check with: npm run resource -- status ${key} --by <your session id>`
      print({ ...r, holder: r.holder ? { sessionId: r.holder.sessionId, name: r.holder.name, status: r.holder.status } : undefined }, text)
      if (r.action === 'held') await appendEvent(home, buildEvent({ text: `holding ${key}`, kind: 'info', sessionId: sid }, now())).catch(() => {})
      return r.action === 'queued' && a.wait ? QUEUED_EXIT : 0
    }
  } catch (e) {
    if (a.json && e.refusal) log(JSON.stringify({ error: e.message }))
    err(`resource: ${e.message}`)
    if (e.usage) err(USAGE)
    return e.refusal ? 1 : 2
  }
}
