// What the Zarvis CLIs share: refusals, flag parsing, the run wrapper and "which session is this".
import { parseArgs } from 'node:util'
import { SAFE_ID } from './markers.mjs'
import { DESKTOP_ID, scanDesktopRecords } from './sessions.mjs'
import { classify } from './roles.mjs'

/** An error the caller can fix: one line, exit 1. */
export const refuse = (msg, extra) => Object.assign(new Error(msg), { refusal: true, ...extra })
/** A refusal that also prints the usage line. */
export const misuse = (msg) => refuse(msg, { usage: true })

/** [command, the other arguments]: a leading flag (or nothing) means `fallback`. */
export const commandOf = (argv, fallback = '') => (!argv[0] || argv[0].startsWith('--') ? [fallback, argv] : [argv[0], argv.slice(1)])

const camel = (name) => name.replace(/-(\w)/g, (_, c) => c.toUpperCase())

/**
 * Parse `--flags` and positionals, refusing the first problem from the left.
 *   values: flags that take the next argument; lists: the same, repeatable; flags: on/off
 *   alias: other spelling -> name; missing: name -> message when its value is absent
 *   max: positionals allowed, `hint` added to the refusal of one more; unknown: builds the error for anything else
 * Returns { opts (camelCase names), args, given (names seen) }. A single-dash word is a positional.
 */
export function parseFlags(argv, { values = [], lists = [], flags = [], alias = {}, missing = {}, max = Infinity, hint = '', unknown } = {}) {
  const options = Object.fromEntries([...values, ...lists, ...Object.keys(alias)].map((n) => [n, { type: 'string' }]))
  for (const n of flags) options[n] = { type: 'boolean' }
  const { tokens } = parseArgs({ args: argv, options, strict: false, tokens: true, allowPositionals: true })
  const opts = {}
  const args = []
  const given = new Set()
  let last = -1
  for (const t of tokens) {
    if (t.kind === 'option-terminator') continue
    const word = argv[t.index]
    if (word === '--help') throw Object.assign(new Error('help'), { help: true })
    if (t.kind === 'positional' || !t.rawName.startsWith('--')) {
      if (t.index === last) continue // one `-abc` word comes back as three tokens
      last = t.index
      if (args.length >= max) throw unknown?.(word) ?? refuse(`unexpected argument ${word}${hint}`)
      args.push(word)
      continue
    }
    const name = Object.hasOwn(alias, t.name) ? alias[t.name] : t.name
    const key = camel(name)
    if (flags.includes(name) && t.value === undefined) opts[key] = true
    else if (values.includes(name) || lists.includes(name)) {
      // A flag where the value belongs means the value was left out: `--reason --dry-run` must not park for real.
      if (t.value === undefined || (!t.inlineValue && /^--[a-z][a-z-]*$/.test(t.value))) throw refuse(missing[name] || `${t.rawName} needs a value`)
      if (lists.includes(name)) (opts[key] ||= []).push(t.value)
      else opts[key] = t.value
    } else throw unknown?.(word) ?? refuse(`unknown option ${word}`)
    given.add(name)
  }
  return { opts, args, given }
}

/**
 * Run a command body and turn what it throws into one stderr line and an exit code: 1 for a refusal (or bad input),
 * 2 for anything else. `--help` prints the usage and exits 0. `onError` may return its own code.
 */
export async function runCli(body, { name, usage, log = console.log, err = console.error, onError }) {
  try {
    return await body()
  } catch (e) {
    if (e.help) {
      log(usage)
      return 0
    }
    const code = onError?.(e)
    if (code !== undefined) return code
    err(`${name}: ${e.message}`)
    if (e.usage) err(usage)
    return e.refusal || e.status === 400 ? 1 : 2
  }
}

/** A classified node by CLI/Antigravity id or the app's `local_…` id. */
export function find(nodes, id) {
  if (!id) return undefined
  if (nodes.has(id)) return nodes.get(id)
  return [...nodes.values()].find((n) => n.desktopSessionId && n.desktopSessionId === id)
}

/** The CLI session id for `--by`: a plain id as given, the app's `local_…` id looked up in its records. */
export async function resolveBy(by, deps, { what = '--by', invalid = `${what} must be a session id` } = {}) {
  if (DESKTOP_ID.test(by)) {
    const records = deps?.records || (await scanDesktopRecords()).records
    const node = find(classify({ records, roles: {} }), by)
    if (!node) throw refuse(`${what} ${by} is not a session Zarvis knows`)
    return node.sessionId
  }
  if (!SAFE_ID.test(by || '')) throw refuse(invalid)
  return by
}

/** The session running this command, from CLAUDE_CODE_SESSION_ID, or ''. */
export const callerId = (env) => (SAFE_ID.test(env.CLAUDE_CODE_SESSION_ID || '') ? env.CLAUDE_CODE_SESSION_ID : '')

/** `--by` when given, else the calling session, else ''. */
export const sessionFor = async (by, env, deps) => (by ? resolveBy(by, deps) : callerId(env))

/** sessionFor, refusing when neither says which session this is. */
export async function requireSession(by, env, deps) {
  const id = await sessionFor(by, env, deps)
  if (!id) throw refuse('cannot tell which session this is: pass --by <your session id>')
  return id
}

export const ago = (ms) => {
  const m = Math.max(0, Math.round(ms / 60000))
  return m < 1 ? 'just now' : m < 60 ? `${m}m ago` : `${Math.round(m / 60)}h ago`
}
