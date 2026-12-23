// The report CLI's logic: a worker records a structured outcome (ready_for_review, checkpoint, stuck)
// to ~/.zarvis/reports/<sessionId>.json, or reads/clears it. Zero dependencies; works with server stopped.
import { misuse, parseFlags, refuse, requireSession, resolveBy, runCli } from './cli.mjs'
import { zarvisHome } from './claims.mjs'
import { addLink, fileUrlOf, safeLink } from './links.mjs'
import { writeReport, readReport, clearReport } from './reports.mjs'

export const USAGE =
  'usage: npm run report -- (--done|--checkpoint|--stuck) "summary" [--verified "..."] [--unverified "..."] [--open "..."] [--branch "..."] [--commits "..."] [--link <url|path>] [--by <session id>] | get <session id> [--json] | clear [--by <session id>]'

export function parseArgs(argv) {
  const { opts, args } = parseFlags(argv, {
    values: ['done', 'checkpoint', 'stuck', 'verified', 'unverified', 'open', 'branch', 'by'],
    lists: ['commits', 'link'],
    alias: { commit: 'commits' },
    flags: ['json'],
    missing: { link: '--link needs a URL or path' },
  })
  const { open = '', link = [], ...rest } = opts
  const out = { cmd: '', arg: '', done: '', checkpoint: '', stuck: '', verified: '', unverified: '', openItems: open, branch: '', commits: [], links: link, by: '', json: false, ...rest }
  for (const a of args) {
    if (!out.cmd && (a === 'get' || a === 'clear')) out.cmd = a
    else if (!out.arg) out.arg = a
    else throw refuse(`unexpected argument ${a}`)
  }
  return out
}

/** Run one report CLI invocation. Returns exit code (0 = ok, 1 = refusal, 2 = error). */
export async function runReport(
  argv,
  { home = zarvisHome(), env = process.env, cwd = process.cwd(), now = Date.now(), deps, log = console.log, err = console.error } = {},
) {
  return runCli(async () => {
    const a = parseArgs(argv)

    if (a.cmd === 'get') {
      const rawId = a.arg || a.by || env.CLAUDE_CODE_SESSION_ID || ''
      if (!rawId) {
        throw misuse('get needs a session id')
      }
      const id = await resolveBy(rawId, deps)
      const report = await readReport(home, id)
      if (a.json) {
        log(JSON.stringify({ sessionId: id, report }, null, 2))
      } else if (!report) {
        log('no report')
      } else {
        log(`[${report.status}] ${report.done}`)
        if (report.branch) log(`branch: ${report.branch}`)
        if (report.commits.length) log(`commits: ${report.commits.join('; ')}`)
        if (report.verified) log(`verified: ${report.verified}`)
        if (report.unverified) log(`only checked in code: ${report.unverified}`)
        if (report.openItems) log(`open items: ${report.openItems}`)
      }
      return 0
    }

    if (a.cmd === 'clear') {
      const id = await requireSession(a.by || a.arg, env, deps)
      await clearReport(home, id)
      log(a.json ? JSON.stringify({ sessionId: id, cleared: true }) : `cleared report for ${id}`)
      return 0
    }

    if (a.arg) {
      throw misuse(`unknown command ${a.arg}`)
    }

    const modes = [
      a.done ? ['ready_for_review', a.done] : null,
      a.checkpoint ? ['checkpoint', a.checkpoint] : null,
      a.stuck ? ['stuck', a.stuck] : null,
    ].filter(Boolean)

    if (modes.length > 1) {
      throw misuse('choose only one of --done, --checkpoint, or --stuck')
    }
    if (!modes.length) {
      throw misuse('specify --done, --checkpoint, --stuck, get, or clear')
    }

    const [status, done] = modes[0]
    const id = await requireSession(a.by, env, deps)
    // Every link is checked first: a report must not be saved by a command that then fails.
    const links = a.links.map((raw) => safeLink(fileUrlOf(raw, cwd) || raw))
    const report = await writeReport(
      home,
      id,
      {
        status,
        done,
        branch: a.branch,
        commits: a.commits,
        verified: a.verified,
        unverified: a.unverified,
        openItems: a.openItems,
      },
      now,
    )
    const linked = []
    for (const link of links) linked.push(await addLink(home, id, link))
    if (a.json) {
      log(JSON.stringify({ sessionId: id, report, links: linked }, null, 2))
    } else {
      log(`reported [${report.status}] ${report.done}${linked.length ? ` (+${linked.length} link${linked.length > 1 ? 's' : ''})` : ''}`)
    }
    return 0
  }, { name: 'report', usage: USAGE, log, err })
}
