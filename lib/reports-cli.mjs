// The report CLI's logic: a worker records a structured outcome (ready_for_review, checkpoint, stuck)
// to ~/.zarvis/reports/<sessionId>.json, or reads/clears it. Zero dependencies; works with server stopped.
import { SAFE_ID } from './markers.mjs'
import { zarvisHome } from './claims.mjs'
import { resolveBy } from './events-cli.mjs'
import { addLink, fileUrlOf } from './links.mjs'
import { writeReport, readReport, clearReport } from './reports.mjs'

export const USAGE =
  'usage: npm run report -- (--done|--checkpoint|--stuck) "summary" [--verified "..."] [--unverified "..."] [--open "..."] [--branch "..."] [--commits "..."] [--link <url|path>] [--by <session id>] | get <session id> [--json] | clear [--by <session id>]'

const refuse = (msg) => Object.assign(new Error(msg), { refusal: true })

const VALUE_FLAGS = {
  '--done': 'done',
  '--checkpoint': 'checkpoint',
  '--stuck': 'stuck',
  '--verified': 'verified',
  '--unverified': 'unverified',
  '--open': 'openItems',
  '--branch': 'branch',
  '--by': 'by',
}

export function parseArgs(argv) {
  const out = {
    cmd: '',
    arg: '',
    done: '',
    checkpoint: '',
    stuck: '',
    verified: '',
    unverified: '',
    openItems: '',
    branch: '',
    commits: [],
    links: [],
    by: '',
    json: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (VALUE_FLAGS[a]) {
      if (i + 1 >= argv.length) throw refuse(`${a} needs a value`)
      out[VALUE_FLAGS[a]] = argv[++i]
    } else if (a === '--commits' || a === '--commit') {
      if (i + 1 >= argv.length) throw refuse(`${a} needs a value`)
      out.commits.push(argv[++i])
    } else if (a === '--link') {
      if (i + 1 >= argv.length) throw refuse('--link needs a URL or path')
      out.links.push(argv[++i])
    } else if (a === '--json') {
      out.json = true
    } else if (a.startsWith('--')) {
      throw refuse(`unknown option ${a}`)
    } else if (!out.cmd && (a === 'get' || a === 'clear')) {
      out.cmd = a
    } else if (!out.arg) {
      out.arg = a
    } else {
      throw refuse(`unexpected argument ${a}`)
    }
  }
  return out
}

async function resolveSession(by, env, deps) {
  if (by) return resolveBy(by, deps)
  if (SAFE_ID.test(env.CLAUDE_CODE_SESSION_ID || '')) return env.CLAUDE_CODE_SESSION_ID
  throw refuse('cannot tell which session this is: pass --by <your session id>')
}

/** Run one report CLI invocation. Returns exit code (0 = ok, 1 = refusal, 2 = error). */
export async function runReport(
  argv,
  { home = zarvisHome(), env = process.env, cwd = process.cwd(), now = Date.now(), deps, log = console.log, err = console.error } = {},
) {
  let usage = false
  try {
    const a = parseArgs(argv)

    if (a.cmd === 'get') {
      const rawId = a.arg || a.by || env.CLAUDE_CODE_SESSION_ID || ''
      if (!rawId) {
        usage = true
        throw refuse('get needs a session id')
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
      const id = await resolveSession(a.by || a.arg, env, deps)
      await clearReport(home, id)
      log(a.json ? JSON.stringify({ sessionId: id, cleared: true }) : `cleared report for ${id}`)
      return 0
    }

    if (a.arg) {
      usage = true
      throw refuse(`unknown command ${a.arg}`)
    }

    const modes = [
      a.done ? ['ready_for_review', a.done] : null,
      a.checkpoint ? ['checkpoint', a.checkpoint] : null,
      a.stuck ? ['stuck', a.stuck] : null,
    ].filter(Boolean)

    if (modes.length > 1) {
      usage = true
      throw refuse('choose only one of --done, --checkpoint, or --stuck')
    }
    if (!modes.length) {
      usage = true
      throw refuse('specify --done, --checkpoint, --stuck, get, or clear')
    }

    const [status, done] = modes[0]
    const id = await resolveSession(a.by, env, deps)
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
    for (const rawLink of a.links) {
      linked.push(await addLink(home, id, fileUrlOf(rawLink, cwd) || rawLink, ''))
    }
    if (a.json) {
      log(JSON.stringify({ sessionId: id, report, links: linked }, null, 2))
    } else {
      log(`reported [${report.status}] ${report.done}${linked.length ? ` (+${linked.length} link${linked.length > 1 ? 's' : ''})` : ''}`)
    }
    return 0
  } catch (e) {
    err(`report: ${e.message}`)
    if (usage) err(USAGE)
    return e.refusal ? 1 : 2
  }
}
