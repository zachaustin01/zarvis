// The link CLI's logic: a session posts links (a dashboard, a served page, a PR, a report) that show as chips on its
// card. Writes only ~/.zarvis/links/<session>.json, so it works with the server stopped.
//
//   add <url|file path> [--label "text"] [--by <session id>]
//   list [--by <session id>] [--json]
//   remove <url|number> [--by <session id>]
//
// `--by` takes the CLI session id or the app's `local_…` id; without it the calling session is CLAUDE_CODE_SESSION_ID.
import { commandOf, misuse, parseFlags, refuse, requireSession, runCli } from './cli.mjs'
import { zarvisHome } from './claims.mjs'
import { addLink, readLinks, removeLink, fileUrlOf, MAX_LINKS } from './links.mjs'

const USAGE = 'usage: npm run link -- add <url|file path> [--label "text"] [--by <session id>] | list [--by <session id>] [--json] | remove <url|number> [--by <session id>]'
export function parseArgs(argv) {
  const [cmd, rest] = commandOf(argv)
  const { opts, args } = parseFlags(rest, { values: ['label', 'by'], flags: ['json'], max: 1 })
  return { cmd, arg: args[0] || '', label: '', by: '', json: false, ...opts }
}

/** Run one command. Returns the exit code. `env` is read only for CLAUDE_CODE_SESSION_ID. */
export async function runLink(argv, { home = zarvisHome(), env = process.env, cwd = process.cwd(), deps, log = console.log, err = console.error } = {}) {
  return runCli(async () => {
    const a = parseArgs(argv)
    if (!['add', 'list', 'remove'].includes(a.cmd)) {
      throw misuse(a.cmd ? `unknown command ${a.cmd}` : 'no command given')
    }
    const id = await requireSession(a.by, env, deps)
    if (a.cmd === 'list') {
      const links = await readLinks(home, id)
      if (a.json) log(JSON.stringify({ sessionId: id, links }, null, 2))
      else if (!links.length) log('no links')
      else links.forEach((l, i) => log(`${i + 1}. ${l.label} — ${l.url}`))
      return 0
    }
    if (!a.arg) {
      throw misuse(a.cmd === 'add' ? 'add needs a URL' : 'remove needs a URL or number')
    }
    if (a.cmd === 'add') {
      const l = await addLink(home, id, fileUrlOf(a.arg, cwd) || a.arg, a.label)
      log(`linked ${l.label} — ${l.url} (up to ${MAX_LINKS} per session; the oldest drops)`)
      return 0
    }
    const gone = await removeLink(home, id, fileUrlOf(a.arg, cwd) || a.arg)
    if (!gone) throw refuse(`no link matches ${a.arg}`)
    log(`removed ${gone.label} — ${gone.url}`)
    return 0
  }, { name: 'link', usage: USAGE, log, err })
}
