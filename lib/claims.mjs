// Checkout claims: which session is working in which git checkout (worktree root), so two sessions
// don't edit the same files unknowingly. State lives in ~/.zarvis/claims/<id>.json (ZARVIS_HOME aware),
// id = first 16 hex of sha1(realpath of the checkout root). Shared by the hook (guard / guardpost /
// SessionEnd), the claims CLI, the server and the roster.
//
// The hook side is on the hot path of every tool call, so everything here is synchronous fs reads on
// small files and no process spawns. The exceptions are `ps -o lstart=` (the process start time that
// tells a reused pid from the real one) and the ancestor walk, which run only when a claim is created
// or taken over, or when another session's claim is being judged (the conflict path), never otherwise.
//
// By default Zarvis only ever ASKS: a conflicting tool call gets permissionDecision "ask" naming the
// holder, and the user decides (an opt-in checkoutPolicy for worker sessions may also ask or deny on
// .claude/worktrees/ or protected primary checkouts). Every failure is the caller's to swallow.
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { DESKTOP_SESSIONS, findAntigravityTitleSync } from './sessions.mjs'
import { SAFE_ID, pidAlive, zarvisHome, createAtomicSync, writeAtomicSync, readJsonSync } from './files.mjs'
import { roleOf, managerOf } from './registry.mjs'

export { SAFE_ID, zarvisHome }

export const STALE_MS = 8 * 3600 * 1000 // nobody wrote there for this long: anyone may take it over
export const REFRESH_MS = 60 * 1000 // the holder's lastWrite is rewritten at most this often
const MAX_PENDING = 20
const MAX_SHARED = 20
const MAX_CLAIMS = 200 // readers look at no more files than this

export const claimsDir = (home = zarvisHome()) => path.join(home, 'claims')
export const claimId = (root) => crypto.createHash('sha1').update(root).digest('hex').slice(0, 16)

const str = (v, max = 300) => (typeof v === 'string' ? v.replace(/[\r\n]+/g, ' ').slice(0, max) : '')
const num = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : 0)

// --- checkout, branch, label ---

/** `p` with the symlinks in its existing part followed, as git sees it: a link out of one checkout can lead into another. */
function realNearest(p) {
  try {
    return fs.realpathSync(p)
  } catch {
    const up = path.dirname(p)
    return up === p ? p : path.join(realNearest(up), path.basename(p))
  }
}

/** The checkout root holding `from` (a file or directory, which need not exist): the nearest ancestor with a `.git` (a file means a linked worktree). */
export function findRoot(from) {
  let p = realNearest(path.resolve(from))
  for (;;) {
    if (fs.existsSync(path.join(p, '.git'))) {
      try {
        return fs.realpathSync(p)
      } catch {
        return p
      }
    }
    const up = path.dirname(p)
    if (up === p) return null
    p = up
  }
}

/** Branch name from `.git/HEAD` (following a linked worktree's `gitdir:` file); `detached@<sha7>` when detached. No git spawn. */
export function readBranch(root) {
  try {
    let gitDir = path.join(root, '.git')
    if (fs.statSync(gitDir).isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(gitDir, 'utf8'))
      if (!m) return ''
      gitDir = path.resolve(root, m[1].trim())
    }
    const head = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim()
    const ref = /^ref:\s*refs\/heads\/(.+)$/.exec(head)
    if (ref) return ref[1]
    return /^[0-9a-f]{7,}$/i.test(head) ? `detached@${head.slice(0, 7).toLowerCase()}` : ''
  } catch {
    return ''
  }
}

export const JIRA = /[A-Z][A-Z0-9]+-\d+/i
export const jiraKey = (text) => JIRA.exec(String(text ?? ''))?.[0].toUpperCase() || ''

/** A Jira key in the branch name, else the branch itself. A manual label (from `claim <KEY>`) overrides both. */
export function labelFor(branch, manual = '') {
  if (manual) return { label: manual, labelKind: 'manual' }
  const key = jiraKey(branch)
  if (key) return { label: key, labelKind: 'jira' }
  return { label: branch || '(no branch)', labelKind: 'branch' }
}

/** What `claim <KEY>` stores: a Jira-shaped key is upper-cased, anything else short and plain is kept. */
export function cleanKey(key) {
  const k = String(key ?? '').trim()
  if (/^[A-Z][A-Z0-9]+-\d+$/i.test(k)) return k.toUpperCase()
  if (/^[A-Za-z0-9][A-Za-z0-9._/-]{0,59}$/.test(k)) return k
  throw Object.assign(new Error('claim label must be a Jira key (PROJ-123) or a short plain word'), { refusal: true })
}

// --- the claim file ---

/** Validate one parsed claim. Returns a clean object (sizes capped) or null. */
export function parseClaim(raw) {
  if (!raw || typeof raw !== 'object' || raw.v !== 1) return null
  const root = str(raw.root, 1000)
  const h = raw.holder
  if (!root || !path.isAbsolute(root) || !h || typeof h !== 'object' || !SAFE_ID.test(h.sessionId || '')) return null
  const shared = (Array.isArray(raw.shared) ? raw.shared : [])
    .filter((s) => s && SAFE_ID.test(s.sessionId || ''))
    .slice(0, MAX_SHARED)
    .map((s) => ({ sessionId: s.sessionId, name: str(s.name, 120), since: num(s.since) }))
  const pending = {}
  if (raw.pending && typeof raw.pending === 'object') {
    for (const [k, v] of Object.entries(raw.pending).slice(-MAX_PENDING)) if (SAFE_ID.test(k) && typeof v === 'string') pending[k] = v.slice(0, 200)
  }
  return {
    v: 1,
    root,
    label: str(raw.label, 120),
    labelKind: ['jira', 'branch', 'manual'].includes(raw.labelKind) ? raw.labelKind : 'branch',
    branch: str(raw.branch, 200),
    holder: { sessionId: h.sessionId, pid: Math.trunc(num(h.pid)), pidStart: str(h.pidStart, 100), name: str(h.name, 120), since: num(h.since), lastWrite: num(h.lastWrite) || num(h.since) },
    shared,
    pending,
  }
}

/**
 * One claim file: null when absent or empty (older code could leave one empty when killed mid-create), throws when
 * it is otherwise not a valid claim (the hook then does nothing at all).
 */
export function readClaim(file) {
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (e) {
    if (e.code === 'ENOENT') return null
    throw e
  }
  if (!text) return null
  const claim = parseClaim(JSON.parse(text))
  if (!claim) throw new Error(`${file} is not a valid claim`)
  return claim
}

/** Every valid claim in the directory, with its file; junk, unreadable files and names that don't match their root are skipped. */
export function readClaims(home = zarvisHome()) {
  let names = []
  try {
    names = fs.readdirSync(claimsDir(home))
  } catch {
    return []
  }
  const out = []
  for (const n of names.filter((n) => /^[0-9a-f]{16}\.json$/.test(n)).slice(0, MAX_CLAIMS)) {
    try {
      const file = path.join(claimsDir(home), n)
      const claim = readClaim(file)
      if (claim && claimId(claim.root) === n.slice(0, -5)) out.push({ file, id: n.slice(0, -5), claim })
    } catch {
      /* mid-write or junk */
    }
  }
  return out
}

export const writeClaim = (file, claim) => writeAtomicSync(file, JSON.stringify(claim))

/** Create a claim only if there is none: of two sessions racing, exactly one gets true. */
export function createClaim(file, claim) {
  if (createAtomicSync(file, JSON.stringify(claim))) return true
  if (fs.statSync(file).size) return false
  writeClaim(file, claim) // an empty file is nobody's claim
  return true
}

/** Replace `seen` by `next` only if the file still holds the same holder (re-read right before the rename). */
function takeOver(file, seen, next) {
  const now = readClaim(file)
  if (!now || now.holder.sessionId !== seen.holder.sessionId || now.holder.since !== seen.holder.since) return false
  writeClaim(file, next)
  return true
}

// --- processes ---

/** `ps -o lstart=` for a pid: the process start time as text, or null. One spawn; see the header for when. */
export function psLstart(pid) {
  try {
    return execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', timeout: 250, stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null
  } catch {
    return null
  }
}

function psParent(pid) {
  try {
    const m = /^\s*(\d+)\s+(.*)$/.exec(execFileSync('ps', ['-o', 'ppid=,comm=', '-p', String(pid)], { encoding: 'utf8', timeout: 250, stdio: ['ignore', 'pipe', 'ignore'] }).trim())
    return m ? { ppid: Number(m[1]), comm: m[2] } : null
  } catch {
    return null
  }
}

/** The nearest ancestor of `pid` (itself included) that looks like the `claude` process, or 0. */
export function findClaudeAncestor(pid, parentOf = psParent) {
  for (let hop = 0, p = pid; hop < 8 && p > 1; hop++) {
    const info = parentOf(p)
    if (!info) return 0
    if (/(^|\/)claude/i.test(info.comm)) return p
    p = info.ppid
  }
  return 0
}

/**
 * The long-lived `claude` process of the calling session. A hook's parent IS that process; a CLI run
 * from the Bash tool is deeper, so it trusts CLAUDE_PID and otherwise walks up. 0 = unknown (the
 * claim then expires only by staleness or release).
 */
export function sessionProcess({ env = process.env, ppid = process.ppid, pid = process.pid, from = 'hook', parentOf = psParent, lstart = psLstart } = {}) {
  const envPid = Number(env.CLAUDE_PID)
  const hasEnv = Number.isInteger(envPid) && envPid > 1
  let found = 0
  if (from === 'hook') found = !hasEnv || envPid === ppid ? ppid : findClaudeAncestor(ppid, parentOf) || ppid
  else found = hasEnv ? envPid : findClaudeAncestor(pid, parentOf)
  return { pid: found > 1 ? found : 0, pidStart: found > 1 ? lstart(found) || '' : '' }
}

/** Real liveness probes. Tests pass their own. */
export const realDeps = {
  kill: pidAlive,
  lstart: psLstart,
}

/**
 * Is the holder still there? Dead when nobody wrote for 8h, its pid is gone, or (with `verifyStart`, the
 * one place a `ps` is spawned) the pid now belongs to a process that started at another time. A holder with
 * no known pid is live until it goes stale.
 */
export function holderLive(claim, now, deps = realDeps, { verifyStart = true } = {}) {
  const h = claim.holder
  if (now - h.lastWrite > STALE_MS) return false
  if (!h.pid) return true
  if (!deps.kill(h.pid)) return false
  if (verifyStart && h.pidStart) {
    const started = deps.lstart(h.pid)
    if (started && started !== h.pidStart) return false
  }
  return true
}

// --- what a Bash command does to a checkout (best effort) ---

/**
 * Words of each simple command in a shell line. Quotes and backslashes respected; `&& || ; | & ( ) $( ` and newlines end a command.
 * With `operators`, the list also holds what stands between the segments ('&&', '||', ';', '(', ...), as strings. A word
 * cut short by a command substitution keeps a trailing `$`, so it still reads as a value nobody knows. Comments are
 * dropped, and so are the quotes in a heredoc body, where one apostrophe would otherwise swallow the commands after it.
 */
export function shellSegments(command, { operators = false } = {}) {
  const segs = []
  let words = []
  let cur = ''
  let has = false
  let q = ''
  let tick = false // inside backticks
  const endWord = () => {
    if (has) words.push(cur)
    cur = ''
    has = false
  }
  const endSeg = () => {
    endWord()
    if (words.length) segs.push(words)
    words = []
  }
  const operator = (op) => {
    endSeg()
    if (operators) segs.push(op)
  }
  const substitution = () => {
    cur += '$'
    has = true
    operator('(')
  }
  const s = String(command ?? '').replace(HEREDOC, (_, open, tag, body, end) => open + body.replace(/["'`]/g, ' ') + end)
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (q) {
      if (c === q) q = ''
      else if (c === '\\' && q === '"' && i + 1 < s.length) cur += s[++i]
      else cur += c
    } else if (c === "'" || c === '"') {
      q = c
      has = true
    } else if (c === '\\' && s[i + 1] === '\n') i++ // a continued line
    else if (c === '\\' && i + 1 < s.length) {
      cur += s[++i]
      has = true
    } else if (/\s/.test(c) && c !== '\n') endWord()
    else if (c === '#' && !has && /^$|[\s;&|(]/.test(s[i - 1] ?? '')) {
      while (i + 1 < s.length && s[i + 1] !== '\n') i++
    } else if (c === '$' && s[i + 1] === '(') {
      i++
      substitution()
    } else if (c === '`') {
      if ((tick = !tick)) substitution()
      else operator(')')
    } else if (c === '&' && (/[<>]/.test(s[i - 1] ?? '') || s[i + 1] === '>')) {
      cur += c // part of a redirect (`2>&1`, `&>log`), not a separator
      has = true
    } else if ((c === '&' || c === '|') && s[i + 1] === c) {
      i++
      operator(c + c)
    } else if ('\n;|&(){}'.includes(c)) operator(c)
    else {
      cur += c
      has = true
    }
  }
  endSeg()
  return segs
}

// A heredoc: its opening line (with the tag), the body, and the closing line.
const HEREDOC = /((?<!<)<<-?[ \t]*["']?([A-Za-z_]\w*)[^\n]*\n)([\s\S]*?)(^[ \t]*\2(?![\w]))/gm

const SKIP_WORDS = new Set(['env', 'command', 'time', 'sudo', 'nice', 'exec', 'then', 'do', 'else', 'if', 'while', 'until', '!', 'builtin'])
const OPT_WITH_VALUE = new Set(['-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env'])

/** Where a segment's command word is: past `sudo`, `env`, shell keywords and `VAR=value` assignments. */
export function commandStart(words) {
  let i = 0
  while (i < words.length && (SKIP_WORDS.has(words[i]) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]))) i++
  return i
}

/** Where `cd <args>` leads from `from`; `from` itself when the text cannot say (`cd -`, a variable, a substitution). */
function cdTarget(args, from) {
  const to = args.find((a) => a === '-' || !a.startsWith('-')) ?? '~'
  if (to === '-' || /[$`]/.test(to)) return from
  return path.resolve(from, to === '~' || to.startsWith('~/') ? os.homedir() + to.slice(1) : to)
}

/** A path the shell passes on as written: no variable, substitution, glob, brace, `-` or `~user`. */
const isLiteral = (p) => p !== '' && !p.startsWith('-') && !/[$`*?[\]{}]/.test(p) && (!p.startsWith('~') || p === '~' || p.startsWith('~/'))

function isDir(p) {
  try {
    return fs.statSync(p).isDirectory()
  } catch {
    return false
  }
}

const MAX_PLAUSIBLE = 32

/** The existing directories `to` can name from `from`: a glob is matched one path segment at a time, as the shell would. */
function directories(from, to) {
  if (!/[*?[]/.test(to)) return isLiteral(to) ? [cdTarget([to], from)].filter(isDir) : []
  if (/[$`]/.test(to)) return []
  const tilded = to.startsWith('~/')
  let found = [tilded ? os.homedir() : path.isAbsolute(to) ? path.parse(to).root : from]
  for (const part of to.slice(tilded ? 2 : 0).split('/').filter(Boolean)) {
    if (!/[*?[]/.test(part)) found = found.map((d) => path.resolve(d, part))
    else {
      const source = part.replace(/[.+^${}()|\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.').replace(/\[!/g, '[^')
      found = found.flatMap((d) => {
        try {
          const match = new RegExp(`^${source}$`)
          return fs.readdirSync(d).filter((n) => match.test(n) && (part.startsWith('.') || !n.startsWith('.'))).map((n) => path.join(d, n))
        } catch {
          return []
        }
      })
    }
    found = found.slice(0, MAX_PLAUSIBLE)
  }
  return found.filter(isDir)
}

/** Adds to `dirs` every existing directory that `cd <to>` could reach from one already there. */
function addTargets(dirs, to) {
  for (const from of [...dirs]) {
    for (const next of directories(from, to)) if (dirs.size < MAX_PLAUSIBLE) dirs.add(next)
  }
}

/**
 * Every `git` invocation in a command: [{ dir, dirs, sub, args }]. `dir` is the best reading of where it runs (cwd, after
 * any `cd`, plus any `-C`). `dirs` is every directory it might run in, which is what the claim guard checks, so it errs
 * towards too many: `cwd` is left out only when a `cd` to a literal, existing directory leads to the call through `&&`
 * alone, or `-C` names one outright. Any other shape keeps `cwd` alongside every directory the command names, and so
 * does a git call with `--git-dir`, `--work-tree` or a `GIT_*=` prefix.
 */
export function gitInvocations(command, cwd) {
  const out = []
  let here = cwd
  let sure = true // so far only `cd <dir> &&` and `git ... &&`: `here` is where the next command runs
  let last = ''
  const plausible = new Set([cwd])
  const outer = [] // the directory outside each open subshell: a `cd` inside one ends with it
  for (const words of shellSegments(command, { operators: true })) {
    if (typeof words === 'string') {
      if (words === '(') outer.push(here)
      if (words === ')') here = outer.pop() ?? here
      if (words !== '&&' && !(words === '\n' && last === '&&')) sure = false
      if (words !== '\n') last = words
      continue
    }
    last = ''
    let i = commandStart(words)
    if (words[i] === 'cd' || words[i] === 'pushd') {
      const args = words.slice(i + 1)
      addTargets(plausible, args.find((a) => !a.startsWith('-')) ?? '~')
      here = cdTarget(args, here)
      sure &&= words[0] === 'cd' && words.length === 2 && isLiteral(words[1]) && isDir(here)
      continue
    }
    if (path.basename(words[i] ?? '') !== 'git') {
      sure = false
      continue
    }
    let dir = here
    let dirs = sure ? [here] : [...plausible]
    // Where `GIT_DIR=` and `--git-dir` point git, which need not be where it runs.
    const named = words.slice(0, i).flatMap((w) => /^GIT_\w*=(.*)$/s.exec(w)?.[1] ?? [])
    for (i++; i < words.length; i++) {
      const w = words[i]
      const option = /^--(?:git-dir|work-tree)(?:=(.*))?$/s.exec(w)
      if (option) {
        named.push(option[1] ?? words[++i] ?? '')
        continue
      }
      if (w === '-C' && i + 1 < words.length) {
        const to = words[++i]
        dir = cdTarget([to], dir)
        const known = isLiteral(to) && dirs.every((d) => isDir(cdTarget([to], d)))
        const next = dirs.flatMap((d) => directories(d, to))
        dirs = known ? next : [cwd, ...dirs, ...next]
      } else if (OPT_WITH_VALUE.has(w)) i++
      else if (!w.startsWith('-')) break
    }
    if (named.length) {
      // A value may name a file (`GIT_INDEX_FILE`), so its folder counts too.
      const targets = dirs.flatMap((d) => named.flatMap((to) => [to, path.dirname(to)].flatMap((t) => directories(d, t))))
      dirs = [cwd, ...dirs, ...targets]
    }
    if (i < words.length) out.push({ dir, dirs: [...new Set(dirs)], sub: words[i], args: words.slice(i + 1) })
  }
  return out
}

const WHOLE_ALWAYS = new Set(['stash', 'checkout', 'switch', 'reset', 'clean', 'rebase', 'merge', 'cherry-pick', 'pull'])
const WITH_VALUE = new Set(['-m', '-F', '-C', '-c', '-S', '--message', '--file', '--author', '--date', '--reuse-message'])

/** Whole-tree git: can sweep another session's uncommitted changes (add -A/./-u, commit -a, stash, checkout, reset, ...). */
export function isWholeTree(sub, args) {
  if (WHOLE_ALWAYS.has(sub)) return true
  const flags = []
  const rest = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '--') rest.push(...args.slice(i + 1))
    else if (WITH_VALUE.has(a)) i++
    else if (a.startsWith('--')) flags.push(a)
    else if (/^-[A-Za-z]+$/.test(a)) flags.push(...[...a.slice(1)].map((f) => `-${f}`))
    else rest.push(a)
  }
  const dot = rest.some((a) => a === '.' || a === ':/' || a === '*')
  if (sub === 'add') return dot || flags.some((f) => ['-A', '-u', '--all', '--update'].includes(f))
  if (sub === 'commit') return flags.some((f) => f === '-a' || f === '--all')
  if (sub === 'restore') return dot
  return false
}

const READ_ONLY_GIT = new Set([
  'log', 'show', 'diff', 'status', 'grep', 'blame', 'annotate', 'rev-parse', 'rev-list', 'ls-files', 'ls-tree', 'cat-file', 'merge-base', 'describe', 'shortlog',
  'whatchanged', 'diff-tree', 'diff-index', 'diff-files', 'name-rev', 'show-ref', 'for-each-ref', 'show-branch', 'range-diff', 'cherry', 'ls-remote', 'check-ignore',
  'count-objects', 'verify-commit', 'verify-tag', 'version', 'help', 'var',
])
// Flag-only subcommands: listing is read-only, anything else (a positional that names something to create, -d, -m, ...) is not.
const BRANCH_FLAGS = new Set(['-a', '-r', '-v', '-i', '-l', '--all', '--remotes', '--verbose', '--list', '--ignore-case', '--show-current', '--column', '--no-column', '--color', '--no-color', '--abbrev', '--no-abbrev', '--contains', '--no-contains', '--merged', '--no-merged', '--points-at', '--sort', '--format'])
const TAG_FLAGS = new Set(['-l', '-i', '--list', '--ignore-case', '--column', '--no-column', '--color', '--no-color', '--contains', '--no-contains', '--merged', '--no-merged', '--points-at', '--sort', '--format'])
const LIST_MODE = new Set(['-l', '--list', '--show-current', '--contains', '--no-contains', '--merged', '--no-merged', '--points-at', '--sort', '--format'])

/** Flags (before any `--`) and positionals of a git command's arguments. `--opt=value` is split to its name; clustered short flags are expanded. */
function splitArgs(args) {
  const flags = []
  const rest = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '--') break
    if (a.startsWith('--')) flags.push(a.split('=')[0])
    else if (/^-[A-Za-z]+$/.test(a)) flags.push(...[...a.slice(1)].map((f) => `-${f}`))
    else if (/^-n\d*$/.test(a)) flags.push('-n')
    else if (a.startsWith('-')) flags.push(a)
    else rest.push(a)
  }
  return { flags, rest }
}

/**
 * Does this git invocation only read? Unknown subcommands and anything that could write count as writes
 * (the guard then behaves as before). `--output` (also abbreviated) turns diff/log/show into a writer.
 */
export function isReadOnlyGit(sub, args) {
  const writesOut = args.slice(0, args.indexOf('--') < 0 ? args.length : args.indexOf('--')).some((a) => a.startsWith('--out'))
  if (READ_ONLY_GIT.has(sub)) return !writesOut
  const { flags, rest } = splitArgs(args)
  if (sub === 'branch' || sub === 'tag') {
    const allowed = sub === 'branch' ? BRANCH_FLAGS : TAG_FLAGS
    if (!flags.every((f) => allowed.has(f) || (sub === 'tag' && f === '-n'))) return false
    return !rest.length || flags.some((f) => LIST_MODE.has(f))
  }
  if (sub === 'remote') return !flags.some((f) => f !== '-v' && f !== '--verbose') && (!rest.length || ['show', 'get-url'].includes(rest[0]))
  if (sub === 'stash') return ['list', 'show'].includes(rest[0])
  if (sub === 'worktree') return rest[0] === 'list'
  if (sub === 'reflog') return !rest.length || rest[0] === 'show'
  return false
}

const WRITE_TOOLS = {
  Edit: ['file_path'],
  Write: ['file_path'],
  MultiEdit: ['file_path'],
  NotebookEdit: ['notebook_path'],
  write_file: ['Path', 'path', 'file_path'],
  edit_file: ['Path', 'path', 'file_path'],
}

/** The file a write tool names, or ''. */
const writtenFile = (tool, input) => WRITE_TOOLS[tool]?.map((k) => input[k]).find((v) => typeof v === 'string' && v) || ''

/** The checkouts a tool call touches: [{ root, whole, sub }]. Only write tools and `git` commands count; other shell writes (sed -i, redirects) are not seen. */
export function touchedRoots(payload) {
  const cwd = typeof payload.cwd === 'string' && path.isAbsolute(payload.cwd) ? payload.cwd : process.cwd()
  const input = payload.tool_input && typeof payload.tool_input === 'object' ? payload.tool_input : {}
  const roots = new Map()
  const add = (from, whole, sub) => {
    const root = findRoot(from)
    if (!root) return
    const prev = roots.get(root)
    if (!prev || (whole && !prev.whole)) roots.set(root, { root, whole, sub: whole ? sub : prev?.sub || sub })
  }
  const tool = payload.tool_name
  if (WRITE_TOOLS[tool]) {
    const f = writtenFile(tool, input)
    if (f) add(path.dirname(path.resolve(cwd, f)), false, '')
  } else if ((tool === 'Bash' || tool === 'run_command') && typeof (input.command ?? input.CommandLine) === 'string') {
    const command = input.command ?? input.CommandLine
    if (/\bgit\b/.test(command)) {
      for (const g of gitInvocations(command, cwd)) {
        if (isReadOnlyGit(g.sub, g.args)) continue
        for (const dir of g.dirs) add(dir, isWholeTree(g.sub, g.args), g.sub)
      }
    }
  }
  return [...roots.values()]
}

// --- the decision ---

const ago = (ms) => {
  const m = Math.max(0, Math.round(ms / 60000))
  return m < 1 ? 'just now' : m < 60 ? `${m}m ago` : m < 48 * 60 ? `${Math.round(m / 60)}h ago` : `${Math.round(m / 1440)}d ago`
}
const tilde = (p) => (p === os.homedir() || p.startsWith(os.homedir() + path.sep) ? `~${p.slice(os.homedir().length)}` : p)
export const shortPath = tilde

/** The desktop app's title for a session (cheap: two readdirs and one file), else a short id. Used only when a claim is written. */
export function sessionName(sessionId, hostId = process.env.CLAUDE_CODE_HOST_SESSION_ID) {
  try {
    if (/^local_[0-9a-f-]{36}$/i.test(hostId || '')) {
      for (const a of fs.readdirSync(DESKTOP_SESSIONS)) {
        for (const o of fs.readdirSync(path.join(DESKTOP_SESSIONS, a))) {
          const f = path.join(DESKTOP_SESSIONS, a, o, `${hostId}.json`)
          if (fs.existsSync(f)) {
            const title = str(JSON.parse(fs.readFileSync(f, 'utf8')).title, 120).trim()
            if (title) return title
          }
        }
      }
    }
    const agyTitle = findAntigravityTitleSync(sessionId)
    if (agyTitle) return str(agyTitle, 120).trim()
  } catch {
    /* no desktop records: fall through */
  }
  return `session ${sessionId.slice(0, 8)}`
}

/** True when `root/.git` is a directory (primary checkout), false when it is a file (linked worktree) or missing. */
export function isPrimaryCheckout(root) {
  try {
    return fs.statSync(path.join(root, '.git')).isDirectory()
  } catch {
    return false
  }
}

function parseBoolFlag(v) {
  if (typeof v === 'boolean') return v
  if (typeof v === 'number') return v !== 0
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase()
    if (['1', 'true', 'yes', 'on'].includes(s)) return true
    if (['0', 'false', 'no', 'off', 'none', ''].includes(s)) return false
  }
  return null
}

function realOrResolved(p) {
  const expanded = p === '~' ? os.homedir() : p.startsWith(`~${path.sep}`) || p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p
  const abs = path.resolve(expanded)
  try {
    return fs.realpathSync(abs)
  } catch {
    return abs
  }
}

function parseProtectedSpec(raw) {
  if (raw === undefined || raw === null) return { all: false, roots: [] }
  const b = parseBoolFlag(raw)
  if (b !== null) return { all: b, roots: [] }
  if (typeof raw === 'string' && ['*', 'all'].includes(raw.trim().toLowerCase())) return { all: true, roots: [] }
  const items = Array.isArray(raw)
    ? raw.filter((x) => typeof x === 'string')
    : typeof raw === 'string'
      ? raw.split(new RegExp(`[,${path.delimiter === ';' ? ';' : ':'}]`))
      : []
  const roots = []
  for (const item of items) {
    const trimmed = item.trim()
    if (!trimmed) continue
    if (trimmed.includes('/') || trimmed.includes('\\') || trimmed === '~' || trimmed.startsWith('~/')) {
      roots.push({ kind: 'path', path: realOrResolved(trimmed) })
    } else {
      roots.push({ kind: 'name', name: trimmed })
    }
  }
  return { all: false, roots }
}

/** Read the optional worker checkout write policy from state.json and/or environment variables. */
export function readCheckoutPolicy(home, env = process.env) {
  const stateObj = readJsonSync(path.join(home, 'state.json'))
  const cfg = stateObj?.checkoutPolicy && typeof stateObj.checkoutPolicy === 'object' && !Array.isArray(stateObj.checkoutPolicy) ? stateObj.checkoutPolicy : {}
  const envDisallow = env?.ZARVIS_DISALLOW_DOT_CLAUDE_WORKTREES
  const disallowDotClaudeWorktrees =
    envDisallow !== undefined && String(envDisallow).trim() !== ''
      ? Boolean(parseBoolFlag(envDisallow))
      : Boolean(parseBoolFlag(cfg.disallowDotClaudeWorktrees ?? stateObj?.disallowDotClaudeWorktrees))

  const envProtected = env?.ZARVIS_PROTECTED_PRIMARY_CHECKOUTS
  const protectedPrimary =
    envProtected !== undefined && String(envProtected).trim() !== ''
      ? parseProtectedSpec(envProtected)
      : parseProtectedSpec(cfg.protectedPrimaryCheckouts ?? stateObj?.protectedPrimaryCheckouts)

  const rawDec = (env?.ZARVIS_CHECKOUT_POLICY_DECISION && String(env.ZARVIS_CHECKOUT_POLICY_DECISION).trim()) || cfg.decision || stateObj?.checkoutPolicyDecision || 'ask'
  const decision = String(rawDec).trim().toLowerCase() === 'deny' ? 'deny' : 'ask'

  return {
    enabled: disallowDotClaudeWorktrees || protectedPrimary.all || protectedPrimary.roots.length > 0,
    disallowDotClaudeWorktrees,
    protectedPrimary,
    decision,
  }
}

const decisionOutput = (decision, reason) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: decision, permissionDecisionReason: reason } })
const askOutput = (reason) => decisionOutput('ask', reason)
const DOT_CLAUDE_WT = /^(.*?[\\/]\.claude[\\/]worktrees(?:[\\/][^\\/]+)?)(?:[\\/]|$)/

function dotClaudeTargetOf(payload, touched) {
  for (const t of touched) {
    const m = DOT_CLAUDE_WT.exec(t.root)
    if (m) return m[1]
  }
  const cwd = typeof payload.cwd === 'string' && path.isAbsolute(payload.cwd) ? payload.cwd : process.cwd()
  const input = payload.tool_input && typeof payload.tool_input === 'object' ? payload.tool_input : {}
  const candidates = []
  if (payload.tool_name === 'Bash') {
    if (typeof input.command === 'string' && /\bgit\b/.test(input.command)) {
      for (const g of gitInvocations(input.command, cwd)) {
        if (isReadOnlyGit(g.sub, g.args)) continue
        candidates.push(...g.dirs)
        if (g.sub === 'worktree' && g.args[0] === 'add') {
          for (const a of g.args.slice(1)) if (a && !a.startsWith('-')) candidates.push(...g.dirs.map((d) => path.resolve(d, a)))
        }
      }
    }
  } else {
    const file = writtenFile(payload.tool_name, input)
    if (file) candidates.push(path.resolve(cwd, file))
  }
  for (const c of candidates) {
    const m = DOT_CLAUDE_WT.exec(c)
    if (m) return m[1]
  }
  return ''
}

function matchesProtectedPrimary(root, spec) {
  if (!isPrimaryCheckout(root)) return false
  if (spec.all) return true
  return spec.roots.some((r) => (r.kind === 'path' ? r.path === root : path.basename(root) === r.name))
}

function judgePolicy(payload, touched, sid, ctx) {
  const policy = readCheckoutPolicy(ctx.home, ctx.env)
  if (!policy.enabled || roleOf(ctx.home, sid) !== 'worker') return null
  const reasons = []
  const dotClaude = dotClaudeTargetOf(payload, touched)
  if (dotClaude && policy.disallowDotClaudeWorktrees) {
    reasons.push(`Zarvis: ${tilde(dotClaude)} is inside .claude/worktrees/, where worker writes are disallowed by checkout policy; use a sibling worktree instead.`)
  }
  for (const t of touched) {
    if (dotClaude && (t.root === dotClaude || dotClaude.startsWith(t.root + path.sep)) && policy.disallowDotClaudeWorktrees) continue
    if (DOT_CLAUDE_WT.test(t.root)) continue
    if (matchesProtectedPrimary(t.root, policy.protectedPrimary)) {
      reasons.push(`Zarvis: ${tilde(t.root)} is a protected primary checkout — direct worker writes are disallowed by checkout policy; use a sibling worktree instead.`)
    }
  }
  return reasons.length ? decisionOutput(policy.decision, [...new Set(reasons)].join('\n')) : null
}

function describe(claim, now) {
  const where = [claim.label, claim.branch && claim.branch !== claim.label ? `branch ${claim.branch}` : ''].filter(Boolean).join(', ')
  return `“${claim.holder.name || claim.holder.sessionId.slice(0, 8)}” (${where}; last write ${ago(now - claim.holder.lastWrite)})`
}

function freshClaim(root, ctx, sid, manual = '') {
  const now = ctx.now
  const branch = readBranch(root)
  const me = ctx.self()
  return {
    v: 1,
    root,
    ...labelFor(branch, manual),
    branch,
    holder: { sessionId: sid, pid: me.pid, pidStart: me.pidStart, name: ctx.name(sid), since: now, lastWrite: now },
    shared: [],
    pending: {},
  }
}

/**
 * Judge one touched checkout for session `sid`. Returns an ask reason string, or null for "no decision".
 * Claims it if free or abandoned; refreshes the holder's lastWrite; records a pending allow when it asks.
 */
function judge(file, root, sid, toolUseId, whole, ctx) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const claim = readClaim(file)
    if (!claim) {
      if (createClaim(file, freshClaim(root, ctx, sid))) return null
      continue // lost the race: judge the winner's claim
    }
    const h = claim.holder
    const sharing = claim.shared.some((s) => s.sessionId === sid)
    if (h.sessionId === sid) {
      const branch = readBranch(claim.root)
      const moved = branch && branch !== claim.branch
      if (moved || ctx.now - h.lastWrite >= REFRESH_MS) {
        const next = { ...claim, holder: { ...h, lastWrite: ctx.now }, ...(moved ? { branch, ...labelFor(branch, claim.labelKind === 'manual' ? claim.label : '') } : {}) }
        try {
          writeClaim(file, next)
        } catch {
          /* a refresh that fails changes nothing about the decision */
        }
      }
      // The holder's own manager sharing the checkout (it reviewed it) has no uncommitted work of its own to protect.
      const others = whole && claim.shared.length ? claim.shared.filter((s) => s.sessionId !== managerOf(ctx.home, sid)) : []
      return others.length ? wholeReason(claim, `sharing with ${others.map((s) => s.name || s.sessionId.slice(0, 8)).join(', ')}`) : null
    }
    // Someone else holds it. A sharer only checks cheaply (no ps); anyone else is the conflict path.
    if (!holderLive(claim, ctx.now, ctx.deps, { verifyStart: !sharing })) {
      if (takeOver(file, claim, freshClaim(root, ctx, sid))) return null
      continue
    }
    if (sharing) return whole ? wholeReason(claim, `held by ${describe(claim, ctx.now)}`) : null
    if (toolUseId) {
      try {
        const pending = Object.entries({ ...claim.pending, [sid]: toolUseId }).slice(-MAX_PENDING)
        writeClaim(file, { ...claim, pending: Object.fromEntries(pending) })
      } catch {
        /* the ask still goes out; Allow just won't be remembered */
      }
    }
    return `Zarvis: ${tilde(claim.root)} is claimed by ${describe(claim, ctx.now)}. Allow = share this checkout (while shared, whole-tree git such as add -A, commit -a, stash, checkout or reset asks every time).`
  }
  return null
}

const wholeReason = (claim, who) => `Zarvis: ${tilde(claim.root)} (${claim.label}) is shared — ${who}. This is whole-tree git, which can sweep up the other session's uncommitted changes; confirm each time.`

/**
 * PreToolUse: the output to print (an `ask` decision, or `deny` under an opt-in checkoutPolicy) or null for
 * "no decision". Throws on a corrupt claim file or other internal error; the hook catches that and prints nothing.
 * ctx: { home, now, env?, deps: { kill, lstart }, self(): { pid, pidStart }, name(sessionId): string }
 */
export function guard(payload, ctx) {
  const sid = payload.session_id // a subagent's call carries its parent's session_id, so it never conflicts with it
  if (!SAFE_ID.test(sid || '')) return null
  const touched = touchedRoots(payload)
  if (!touched.length) return null
  const policyOut = judgePolicy(payload, touched, sid, ctx)
  if (policyOut) return policyOut
  const reasons = []
  for (const t of touched) {
    const r = judge(path.join(claimsDir(ctx.home), `${claimId(t.root)}.json`), t.root, sid, payload.tool_use_id, t.whole, ctx)
    if (r) reasons.push(r)
  }
  return reasons.length ? askOutput(reasons.join('\n')) : null
}

/** PostToolUse: if the user allowed this very tool call (same tool_use_id as the pending ask), join the claim's sharers. */
export function guardPost(payload, ctx) {
  const sid = payload.session_id
  if (!SAFE_ID.test(sid || '') || typeof payload.tool_use_id !== 'string') return
  for (const t of touchedRoots(payload)) {
    const file = path.join(claimsDir(ctx.home), `${claimId(t.root)}.json`)
    const claim = readClaim(file)
    if (!claim || claim.pending[sid] !== payload.tool_use_id) continue
    const { [sid]: _gone, ...pending } = claim.pending
    const shared = claim.shared.some((s) => s.sessionId === sid) || claim.holder.sessionId === sid ? claim.shared : [...claim.shared, { sessionId: sid, name: ctx.name(sid), since: ctx.now }].slice(-MAX_SHARED)
    writeClaim(file, { ...claim, shared, pending })
  }
}

/** Drop `sessionId` from the claim's sharers (and its pending ask). Returns the claim as it was, or null when it was not sharing. */
export function unshare(home, root, sessionId) {
  const file = path.join(claimsDir(home), `${claimId(root)}.json`)
  const claim = readClaim(file)
  if (!claim || !claim.shared.some((s) => s.sessionId === sessionId)) return null
  const { [sessionId]: _gone, ...pending } = claim.pending
  writeClaim(file, { ...claim, shared: claim.shared.filter((s) => s.sessionId !== sessionId), pending })
  return claim
}

/** SessionEnd: release every claim the session holds and leave every claim it shares. Returns the released roots. */
export function releaseSession(home, sessionId, onlyRoot = '') {
  const released = []
  if (!SAFE_ID.test(sessionId || '')) return released
  for (const { file, claim } of readClaims(home)) {
    if (onlyRoot && claim.root !== onlyRoot) continue
    if (claim.holder.sessionId === sessionId) {
      fs.rmSync(file, { force: true })
      released.push(claim.root)
    } else if (claim.shared.some((s) => s.sessionId === sessionId) || sessionId in claim.pending) {
      const { [sessionId]: _gone, ...pending } = claim.pending
      writeClaim(file, { ...claim, shared: claim.shared.filter((s) => s.sessionId !== sessionId), pending })
      released.push(claim.root)
    }
  }
  return released
}

/**
 * `claim <KEY>`: the session takes (or relabels) the checkout under a manual label. Throws a refusal when
 * another live session holds it, or this session only shares it.
 */
export function claimManual(root, key, sid, ctx) {
  const file = path.join(claimsDir(ctx.home), `${claimId(root)}.json`)
  const label = cleanKey(key)
  for (let attempt = 0; attempt < 3; attempt++) {
    const claim = readClaim(file)
    const fresh = () => freshClaim(root, ctx, sid, label)
    if (!claim) {
      if (createClaim(file, fresh())) return { action: 'claimed', root, label }
      continue
    }
    if (claim.holder.sessionId === sid) {
      writeClaim(file, { ...claim, label, labelKind: 'manual', holder: { ...claim.holder, lastWrite: ctx.now } })
      return { action: 'relabelled', root, label }
    }
    if (!holderLive(claim, ctx.now, ctx.deps)) {
      if (takeOver(file, claim, fresh())) return { action: 'took over', root, label }
      continue
    }
    throw Object.assign(new Error(`${shortPath(root)} is claimed by ${describe(claim, ctx.now)}; it is theirs until released or abandoned`), { refusal: true })
  }
  throw Object.assign(new Error(`${shortPath(root)} changed while claiming it; try again`), { refusal: true })
}

/** A claim as the readers (server, roster, CLI) show it. `names` maps sessionId to a current display name. */
export function claimView({ id, claim }, now, deps = realDeps, names = {}) {
  const nm = (s) => names[s.sessionId] || s.name || s.sessionId.slice(0, 8)
  const stale = now - claim.holder.lastWrite > STALE_MS
  return {
    id,
    root: claim.root,
    label: claim.label,
    labelKind: claim.labelKind,
    branch: claim.branch,
    holder: { sessionId: claim.holder.sessionId, name: nm(claim.holder), since: claim.holder.since, lastWrite: claim.holder.lastWrite },
    shared: claim.shared.map((s) => ({ sessionId: s.sessionId, name: nm(s), since: s.since })),
    live: holderLive(claim, now, deps),
    stale,
  }
}
