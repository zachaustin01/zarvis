// The event CLI's logic: push one line into the ticker (~/.zarvis/events.jsonl), or switch the automatic
// git-push / PR events on and off.
//
//   event "<text>" [--kind push|pr|info|done|warn|<word>] [--url <https://…>] [--by <sessionId>] [--dry-run]
//   event --auto on|off|status
//
// It must not break an agent: a bad argument exits 1 with one line, but trouble writing an event exits 0 with a
// stderr line (the event is only a log). `--auto on|off` that cannot be saved exits 2.
import { zarvisHome } from './claims.mjs'
import { parseFlags, refuse, runCli, sessionFor } from './cli.mjs'
import { buildEvent, appendEvent, autoEventsEnabled } from './events.mjs'
import { withState } from './state.mjs'
import path from 'node:path'

const USAGE = 'usage: npm run event -- "<text>" [--kind push|pr|info|done|warn|<word>] [--url <https://…>] [--by <session id>] [--dry-run] | --auto on|off|status'

export function parseArgs(argv) {
  const { opts, args } = parseFlags(argv, { values: ['kind', 'url', 'by', 'auto'], flags: ['dry-run'] })
  return { text: args.join(' '), kind: '', url: '', by: '', auto: '', dryRun: false, ...opts }
}

/** Run one command. Returns the exit code. `env` is read only for CLAUDE_CODE_SESSION_ID. */
export async function runEvent(argv, { home = zarvisHome(), now = Date.now(), env = process.env, deps, log = console.log, err = console.error } = {}) {
  let a
  return runCli(async () => {
    a = parseArgs(argv)
    if (a.auto) {
      if (!['on', 'off', 'status'].includes(a.auto)) throw refuse('--auto takes on, off or status')
      if (a.auto !== 'status') {
        await withState((s) => {
          if (a.auto === 'off') s.autoEvents = false
          else delete s.autoEvents
        }, path.join(home, 'state.json'))
      }
      const on = autoEventsEnabled(home, env)
      log(`automatic push / PR events: ${on ? 'on' : 'off'}${env.ZARVIS_AUTO_EVENTS === '0' ? ' (ZARVIS_AUTO_EVENTS=0 in this environment)' : ''}`)
      return 0
    }
    const sessionId = await sessionFor(a.by, env, deps)
    const ev = buildEvent({ text: a.text, kind: a.kind, url: a.url, sessionId }, now)
    if (a.dryRun) {
      log(`would log ${JSON.stringify(ev)}`)
      return 0
    }
    try {
      await appendEvent(home, ev)
    } catch (e) {
      err(`event: not logged (${e.code || e.message})`)
      return 0
    }
    log(`logged ${ev.kind}: ${ev.text}`)
    return 0
  }, {
    name: 'event',
    usage: USAGE,
    log,
    err,
    onError(e) {
      err(`event: ${e.message}`)
      // Anything unexpected (a lock timeout, say) must not fail the agent's command, except that `--auto`
      // changes a setting, so failing to save it must show.
      if (!e.refusal) return a?.auto ? 2 : 0
      if (!a || (!a.text && !a.auto)) err(USAGE)
      return 1
    },
  })
}
