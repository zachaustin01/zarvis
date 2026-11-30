// CLI logic for `npm run cue`:
//   add "<name>" [--project <p>] [--role worker|manager] --prompt "..."
//   list [--project <p>] [--json]
//   remove "<name>" [--project <p>]
import { zarvisHome } from './claims.mjs'
import { addCue, readCues, removeCue, MAX_CUES } from './cues.mjs'

const USAGE = 'usage: npm run cue -- add "<name>" [--project <p>] [--role worker|manager] --prompt "..." | list [--project <p>] [--json] | remove "<name>" [--project <p>]'
const refuse = (msg) => Object.assign(new Error(msg), { refusal: true })
const FLAGS = { '--project': 'project', '--role': 'role', '--prompt': 'prompt' }

export function parseArgs(argv) {
  const out = { cmd: argv[0] || '', arg: '', project: '', role: '', prompt: '', json: false }
  const rest = argv.slice(1)
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]
    if (FLAGS[a]) {
      if (i + 1 >= rest.length) throw refuse(`${a} needs a value`)
      out[FLAGS[a]] = rest[++i]
    } else if (a === '--json') out.json = true
    else if (a.startsWith('--')) throw refuse(`unknown option ${a}`)
    else if (!out.arg) out.arg = a
    else throw refuse(`unexpected argument ${a}`)
  }
  return out
}

export async function runCue(argv, { home = zarvisHome(), log = console.log, err = console.error } = {}) {
  let usage = false
  try {
    const a = parseArgs(argv)
    if (!['add', 'list', 'remove'].includes(a.cmd)) {
      usage = true
      throw refuse(a.cmd ? `unknown command ${a.cmd}` : 'no command given')
    }
    if (a.cmd === 'list') {
      const cues = await readCues(home, a.project ? { project: a.project } : undefined)
      if (a.json) log(JSON.stringify({ cues }, null, 2))
      else if (!cues.length) log('no cues')
      else cues.forEach((c, i) => log(`${i + 1}. ${c.name}${c.project ? ` [${c.project}]` : ' [global]'}${c.role ? ` (${c.role})` : ''} — ${c.prompt}`))
      return 0
    }
    if (!a.arg) {
      usage = true
      throw refuse(`${a.cmd} needs a cue name`)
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
  } catch (e) {
    err(`cue: ${e.message}`)
    if (usage) err(USAGE)
    return e.refusal ? 1 : 2
  }
}
