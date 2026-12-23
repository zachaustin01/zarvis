// The claims CLI's logic: a session labels the checkout it works in (usually with its Jira key) or
// gives it up. Writes the same ~/.zarvis/claims/<id>.json the hook does. Never writes to Claude's files.
//
//   claim <KEY> [--root <dir>] --by <sessionId> [--dry-run]
//   release [--root <dir>] --by <sessionId> [--dry-run]     (no --root: every checkout the session holds or shares)
//   unshare <root> <session> --by <sessionId> [--dry-run]    (drop a sharer; the holder or the sharer itself)
//   list [--json]
import { ago, commandOf, misuse, parseFlags, refuse, resolveBy, runCli } from './cli.mjs'
import path from 'node:path'
import {
  zarvisHome,
  claimsDir,
  claimId,
  findRoot,
  readClaim,
  readClaims,
  claimManual,
  releaseSession,
  unshare,
  holderLive,
  claimView,
  cleanKey,
  sessionName,
  sessionProcess,
  shortPath,
  realDeps,
  STALE_MS,
} from './claims.mjs'
import { readState, STATE_FILE } from './state.mjs'
import { inspectWorkspace, gitSummary, formatGitSummary } from './git-status.mjs'

const USAGE = 'usage: npm run claims -- claim <KEY> --by <session> [--root <dir>] [--dry-run] | release --by <session> [--root <dir>] [--dry-run] | unshare <root> <session> --by <session> [--dry-run] | list [--json]'

export function parseArgs(argv) {
  const [cmd, rest] = commandOf(argv)
  const { opts, args } = parseFlags(rest, { values: ['by', 'root'], flags: ['json', 'dry-run'], max: cmd === 'claim' ? 1 : cmd === 'unshare' ? 2 : 0 })
  return { cmd, key: (cmd === 'claim' && args[0]) || '', by: '', root: '', json: false, dryRun: false, pos: cmd === 'unshare' ? args : [], ...opts }
}

/** Run one command. Returns the exit code; prints result lines (or one refusal line). */
export async function runClaims(argv, { home = zarvisHome(), now = Date.now(), cwd = process.cwd(), deps, probes = realDeps, name, self, log = console.log, err = console.error } = {}) {
  return runCli(async () => {
    const a = parseArgs(argv)
    if (!['claim', 'release', 'unshare', 'list'].includes(a.cmd)) throw misuse(`unknown command ${a.cmd || '(none)'}`)

    if (a.cmd === 'list') {
      const state = deps?.state ?? (await readState(path.join(home, 'state.json')))
      const rawViews = readClaims(home).map((c) => claimView(c, now, probes)).sort((x, y) => y.holder.lastWrite - x.holder.lastWrite)
      const views = await Promise.all(
        rawViews.map(async (v) => {
          const git = gitSummary(await inspectWorkspace(v.root, { state }))
          return git ? { ...v, git } : v
        }),
      )
      if (a.json) log(JSON.stringify(views, null, 2))
      else if (!views.length) log('no checkouts claimed')
      for (const v of a.json ? [] : views) {
        const stateLabel = v.live ? 'live' : v.stale ? `stale (no write for ${Math.round(STALE_MS / 3600000)}h+)` : 'dead'
        const sharers = v.shared.length ? ` · sharing: ${v.shared.map((s) => s.name).join(', ')}` : ''
        const gitText = v.git ? ` · ${formatGitSummary(v.git)}` : ''
        log(`${v.label}  ${shortPath(v.root)}${v.branch && v.branch !== v.label ? `  [${v.branch}]` : ''}  held by ${v.holder.name} (${stateLabel}) · last write ${ago(now - v.holder.lastWrite)}${sharers}${gitText}`)
      }
      return 0
    }

    if (!a.by) throw refuse('--by <your session id> is required')
    const sid = await resolveBy(a.by, deps, { invalid: '--by must be your own session id' })
    if (a.cmd === 'unshare') {
      if (a.pos.length < 2) throw refuse('unshare needs a checkout and a session: unshare <root> <session> --by <your session id>')
      const dir = path.resolve(cwd, a.pos[0])
      const target = findRoot(dir)
      if (!target) throw refuse(`${dir} is not inside a git checkout`)
      const who = await resolveBy(a.pos[1], deps, { what: 'session' })
      const claim = readClaim(path.join(claimsDir(home), `${claimId(target)}.json`))
      const sharer = claim?.shared.find((s) => s.sessionId === who)
      if (!claim) throw refuse(`${shortPath(target)} is not claimed`)
      if (!sharer) throw refuse(`${a.pos[1]} is not sharing ${shortPath(target)}`)
      if (sid !== who && sid !== claim.holder.sessionId) throw refuse(`only the holder (“${claim.holder.name}”) or the sharer itself may unshare ${shortPath(target)}`)
      if (!a.dryRun) unshare(home, target, who)
      log(`${a.dryRun ? 'would unshare' : 'unshared'} ${sharer.name || who.slice(0, 8)} from ${claim.label} ${shortPath(target)}`)
      return 0
    }
    const root = a.root ? findRoot(path.resolve(cwd, a.root)) : a.cmd === 'claim' ? findRoot(cwd) : ''
    if ((a.cmd === 'claim' || a.root) && !root) throw refuse(`${a.root ? path.resolve(cwd, a.root) : cwd} is not inside a git checkout`)
    const ctx = { home, now, deps: probes, name: name || ((id) => sessionName(id)), self: self || (() => sessionProcess({ from: 'cli' })) }

    if (a.cmd === 'release') {
      const mine = readClaims(home).filter(({ claim }) => (!root || claim.root === root) && (claim.holder.sessionId === sid || claim.shared.some((s) => s.sessionId === sid)))
      if (!mine.length) {
        log(`nothing to release${root ? ` at ${shortPath(root)}` : ''}`)
        return 0
      }
      if (!a.dryRun) releaseSession(home, sid, root)
      for (const { claim } of mine) log(`${a.dryRun ? 'would release' : 'released'} ${claim.label} ${shortPath(claim.root)}`)
      return 0
    }

    // claim
    if (!a.key) throw refuse('claim needs a label: claim <KEY> (a Jira key such as PROJ-123)')
    const key = cleanKey(a.key)
    if (a.dryRun) {
      const cur = readClaim(path.join(claimsDir(home), `${claimId(root)}.json`))
      if (cur && cur.holder.sessionId !== sid && holderLive(cur, now, probes)) throw refuse(`${shortPath(root)} is claimed by “${cur.holder.name}”; it is theirs until released or abandoned`)
      log(`would ${!cur ? 'claim' : cur.holder.sessionId === sid ? 'relabel' : 'take over'} ${shortPath(root)} as ${key}`)
      return 0
    }
    const r = claimManual(root, key, sid, ctx)
    log(`${r.action} ${shortPath(r.root)} as ${r.label}`)
    return 0
  }, { name: 'claims', usage: USAGE, log, err })
}
