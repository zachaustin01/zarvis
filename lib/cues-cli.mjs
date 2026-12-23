// CLI logic for `npm run cue`:
//   add "<name>" [--project <p>] [--role worker|manager] --prompt "..."
//   list [--project <p>] [--json]
//   remove "<name>" [--project <p>]
import { commandOf, misuse, parseFlags, refuse, runCli } from './cli.mjs'
import { zarvisHome } from './claims.mjs'
import { addCue, readCues, removeCue, MAX_CUES } from './cues.mjs'

const USAGE = 'usage: npm run cue -- add "<name>" [--project <p>] [--role worker|manager] --prompt "..." | list [--project <p>] [--json] | remove "<name>" [--project <p>]'
export function parseArgs(argv) {
  const [cmd, rest] = commandOf(argv)
  const { opts, args } = parseFlags(rest, { values: ['project', 'role', 'prompt'], flags: ['json'], max: 1 })
  return { cmd, arg: args[0] || '', project: '', role: '', prompt: '', json: false, ...opts }
}

export async function runCue(argv, { home = zarvisHome(), log = console.log, err = console.error } = {}) {
  return runCli(async () => {
    const a = parseArgs(argv)
    if (!['add', 'list', 'remove'].includes(a.cmd)) {
      throw misuse(a.cmd ? `unknown command ${a.cmd}` : 'no command given')
    }
    if (a.cmd === 'list') {
      const cues = await readCues(home, a.project ? { project: a.project } : undefined)
      if (a.json) log(JSON.stringify({ cues }, null, 2))
      else if (!cues.length) log('no cues')
      else cues.forEach((c, i) => log(`${i + 1}. ${c.name}${c.project ? ` [${c.project}]` : ' [global]'}${c.role ? ` (${c.role})` : ''} — ${c.prompt}`))
      return 0
    }
    if (!a.arg) {
      throw misuse(`${a.cmd} needs a cue name`)
    }
    if (a.cmd === 'add') {
      const saved = await addCue(home, { name: a.arg, project: a.project, role: a.role, prompt: a.prompt })
      log(`saved cue "${saved.name}"${saved.project ? ` [${saved.project}]` : ' [global]'} (up to ${MAX_CUES} cues)`)
      return 0
    }
    const gone = await removeCue(home, a.arg, { project: a.project })
    if (!gone) throw refuse(`no cue matches "${a.arg}"${a.project ? ` in project "${a.project}"` : ''}`)
    log(`removed cue "${gone.name}"${gone.project ? ` [${gone.project}]` : ' [global]'}`)
    return 0
  }, { name: 'cue', usage: USAGE, log, err })
}
