// CLI helper to manage allowlisted self-managed SCM hosts in ~/.zarvis/state.json.
import { commandOf, parseFlags, refuse, runCli } from './cli.mjs'
import path from 'node:path'
import { readState, withState } from './state.mjs'
import { allowedHosts } from './scm.mjs'
import { ZARVIS_HOME } from './markers.mjs'

const HOST_RE = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/
const USAGE = 'usage: npm run scm -- allow-host <host> | remove-host <host> | list-hosts [--json]'

export function normalizeScmHost(raw) {
  const s = String(raw || '').trim().toLowerCase()
  if (!s) throw refuse('host is required')
  if (s.includes('/') || s.includes(':')) throw refuse(`invalid host ${raw}: pass bare hostname without scheme, port, or path`)
  if (!HOST_RE.test(s) || s.includes('..') || !s.includes('.')) throw refuse(`invalid host: ${raw}`)
  return s
}

export async function runScmCli(argv = process.argv.slice(2), deps = {}) {
  const log = deps.log ?? console.log
  const errLog = deps.errLog ?? console.error
  const home = deps.home ?? ZARVIS_HOME
  const stateFile = deps.stateFile ?? path.join(home, 'state.json')
  const env = deps.env ?? process.env
  return runCli(async () => {
    const [cmd, rest] = commandOf(argv, 'list-hosts')
    const listing = cmd === 'list-hosts' || cmd === 'list'
    const { opts, args } = parseFlags(rest, { flags: listing ? ['json'] : [], max: listing ? 0 : 1 })
    if (listing) {
      const state = await readState(stateFile)
      const all = [...allowedHosts(state, env)].sort()
      const configured = Array.isArray(state.scmAllowedHosts) ? state.scmAllowedHosts : []
      if (opts.json) log(JSON.stringify({ allowed: all, configured }))
      else log(all.join('\n'))
      return 0
    }
    if (cmd === 'allow-host' || cmd === 'add-host') {
      const host = normalizeScmHost(args[0])
      await withState((s) => {
        const cur = Array.isArray(s.scmAllowedHosts) ? s.scmAllowedHosts.map((h) => String(h).toLowerCase()) : []
        if (!cur.includes(host)) s.scmAllowedHosts = [...cur, host]
      }, stateFile)
      log(`Allowlisted SCM host: ${host}`)
      return 0
    }
    if (cmd === 'remove-host' || cmd === 'rm-host') {
      const host = normalizeScmHost(args[0])
      await withState((s) => {
        const cur = Array.isArray(s.scmAllowedHosts) ? s.scmAllowedHosts.map((h) => String(h).toLowerCase()) : []
        const next = cur.filter((h) => h !== host)
        if (next.length) s.scmAllowedHosts = next
        else delete s.scmAllowedHosts
      }, stateFile)
      log(`Removed SCM host from allowlist: ${host}`)
      return 0
    }
    throw refuse(USAGE)
  }, { name: 'zarvis scm', usage: USAGE, log, err: errLog })
}
