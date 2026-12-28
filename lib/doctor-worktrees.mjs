// doctor: which linked git worktrees of the repos the sessions worked in are finished. Report only: it prints
// `git worktree remove` commands and never runs one, with or without --fix.
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { findRoot, holderLive, realDeps, STALE_MS } from './claims.mjs'
import { isArchived } from './roles.mjs'
import { allowedHosts, isHostAllowed, scmEnabled, parseRemoteUrl, findMergedPr } from './scm.mjs'
import { dq } from './shell.mjs'
import { oneLine } from './text.mjs'

const GIT_TIMEOUT_MS = 10_000
// How far back on the default branch a squash commit is looked for.
const SQUASH_SEARCH_COMMITS = 500
// Worktrees judged (and repositories listed) at once.
const CONCURRENCY = 8
// Git keeps these in a worktree's git dir while an operation is half done.
const OPERATIONS = [
  ['rebase-merge', 'rebase'],
  ['rebase-apply', 'rebase'],
  ['MERGE_HEAD', 'merge'],
  ['CHERRY_PICK_HEAD', 'cherry-pick'],
  ['REVERT_HEAD', 'revert'],
  ['BISECT_LOG', 'bisect'],
]

const real = (p) => {
  try {
    return fs.realpathSync(p)
  } catch {
    return path.resolve(p)
  }
}
const inside = (dir, p) => p === dir || p.startsWith(dir + path.sep)

/** `fn` over `list`, at most CONCURRENCY at a time, results in the list's order. */
async function mapPool(list, fn) {
  const out = new Array(list.length)
  let next = 0
  const worker = async () => {
    while (next < list.length) {
      const i = next++
      out[i] = await fn(list[i])
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, list.length) }, worker))
  return out
}

/** `make()` once per key; later and concurrent callers share the answer. */
function memo() {
  const made = new Map()
  return (key, make) => {
    if (!made.has(key)) made.set(key, make())
    return made.get(key)
  }
}

/** A checkout's git dir, read from its `.git` (a folder, or the file a linked worktree has), or ''. */
function gitDirOf(root) {
  const dotGit = path.join(root, '.git')
  try {
    if (fs.statSync(dotGit).isDirectory()) return dotGit
    const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, 'utf8'))
    return m ? path.resolve(root, m[1].trim()) : ''
  } catch {
    return ''
  }
}

/** The git dir a repository's checkouts share: what `rev-parse --git-common-dir` says, without spawning git. */
function commonDirOf(root) {
  const gitDir = gitDirOf(root)
  if (!gitDir) return ''
  try {
    return real(path.resolve(gitDir, fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim()))
  } catch {
    return real(gitDir)
  }
}

/** git's stdout, or null when it failed. */
function git(cwd, args, { input } = {}) {
  // Doctor may itself be run by git (an alias, a hook): an inherited GIT_DIR would answer for the wrong repository.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')))
  return new Promise((resolve) => {
    const child = execFile(
      'git',
      ['-C', cwd, '--no-optional-locks', '-c', 'core.fsmonitor=false', ...args],
      { env, timeout: GIT_TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024 },
      (err, stdout) => resolve(err ? null : stdout),
    )
    child.stdin.on('error', () => {})
    child.stdin.end(input ?? '')
  })
}

/** The blocks of `git worktree list --porcelain -z`, the main checkout first. */
function parseWorktreeList(stdout) {
  const out = []
  let cur = null
  for (const field of stdout.split('\0')) {
    if (!field) {
      cur = null
      continue
    }
    const space = field.indexOf(' ')
    const key = space < 0 ? field : field.slice(0, space)
    const value = space < 0 ? '' : field.slice(space + 1)
    if (key === 'worktree') out.push((cur = { path: value, head: '', branch: '', locked: null, prunable: false, bare: false }))
    else if (!cur) continue
    else if (key === 'HEAD') cur.head = value
    else if (key === 'branch') cur.branch = value.replace(/^refs\/heads\//, '')
    else if (key === 'locked') cur.locked = value
    else if (key === 'prunable') cur.prunable = true
    else if (key === 'bare') cur.bare = true
  }
  return out
}

/** Each repository the folders belong to, once, as { main, worktrees } (linked ones only). */
async function reposOf(dirs) {
  const roots = new Set()
  for (const dir of dirs) {
    if (!dir || !path.isAbsolute(dir)) continue
    const root = findRoot(dir) // a removed worktree under the repo still leads to it
    if (root) roots.add(root)
  }
  const byCommon = new Map() // common git dir -> its roots
  for (const root of [...roots].sort()) {
    const key = commonDirOf(root)
    if (!key) continue
    if (!byCommon.has(key)) byCommon.set(key, [])
    byCommon.get(key).push(root)
  }
  const found = await mapPool([...byCommon.values()], async (candidates) => {
    for (const root of candidates) {
      const list = await git(root, ['worktree', 'list', '--porcelain', '-z'])
      if (list === null) continue
      const [main, ...linked] = parseWorktreeList(list)
      return main && linked.length ? { main: main.path, worktrees: linked } : null
    }
    return null
  })
  const repos = new Map() // main checkout -> repo (a junk `.git` folder can lead git to a repo already listed)
  for (const repo of found) if (repo && !repos.has(repo.main)) repos.set(repo.main, repo)
  return [...repos.values()]
}

/** The default branch as { name, refs: [{ ref, oid }] }: the remote-tracking ref and the local one, whichever exist. */
async function defaultBranchOf(repo) {
  const head = (await git(repo, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD']))?.trim()
  const names = head ? [head.replace('refs/remotes/origin/', '')] : ['main', 'master']
  const wanted = names.flatMap((name) => [`refs/remotes/origin/${name}`, `refs/heads/${name}`])
  const out = await git(repo, ['for-each-ref', '--format=%(refname) %(objectname)', ...wanted])
  const oids = new Map((out || '').split('\n').filter(Boolean).map((l) => l.split(' ')))
  for (const name of names) {
    const refs = [`refs/remotes/origin/${name}`, `refs/heads/${name}`].filter((r) => oids.has(r)).map((ref) => ({ ref, oid: oids.get(ref) }))
    if (refs.length) return { name, refs }
  }
  return null
}

const shortRef = (ref) => ref.replace(/^refs\/(heads|remotes)\//, '')

/** patch-id's output for some `git log -p` or `git diff` text, as [patch id, commit] pairs. */
async function patchIds(repo, patch) {
  const out = await git(repo, ['patch-id', '--stable'], { input: patch })
  return (out || '').split('\n').filter(Boolean).map((l) => l.split(' '))
}

const DIFF_ARGS = ['--no-ext-diff', '--no-textconv', '--no-renames', '--full-index', '--no-color']

/**
 * One repository's commit patch ids, each computed once however many worktrees look through the same history.
 * `has(commits, id)` says whether any of them makes that patch.
 */
function patchCache(repo) {
  const known = new Map() // commit -> patch id, '' for an empty one
  let filling = Promise.resolve()
  const fill = async (commits) => {
    const missing = commits.filter((c) => !known.has(c))
    if (!missing.length) return
    const log = await git(repo, ['log', '-p', '--no-walk=unsorted', '--stdin', ...DIFF_ARGS], { input: `${missing.join('\n')}\n` })
    if (log === null) return // not remembered: the next worktree asks again
    for (const c of missing) known.set(c, '')
    for (const [id, commit] of await patchIds(repo, log)) known.set(commit, id)
  }
  return async (commits, id) => {
    const turn = filling.then(() => fill(commits))
    filling = turn.catch(() => {})
    await turn
    return commits.some((c) => known.get(c) === id)
  }
}

/** Whether one commit on `tip` is the whole of `head`'s changes (a squash merge). Writes nothing. */
async function squashedInto(repo, head, tip, inHistory) {
  const base = (await git(repo, ['merge-base', tip, head]))?.trim()
  if (!base) return false
  const diff = await git(repo, ['diff', ...DIFF_ARGS, base, head])
  if (!diff) return false
  const [want] = await patchIds(repo, diff)
  if (!want) return false
  const commits = (await git(repo, ['rev-list', '--no-merges', `--max-count=${SQUASH_SEARCH_COMMITS}`, `${base}..${tip}`]))?.split('\n').filter(Boolean)
  return commits?.length ? inHistory(commits, want[0]) : false
}

/** How `head` reached the default branch, or ''. Offline first; then GitHub, through the SCM observer's `gh` path. */
async function mergedHow(repo, head, base, { inHistory, github }) {
  // A local branch level with its remote one needs looking at only once.
  const tips = base.refs.filter((r, i) => base.refs.findIndex((o) => o.oid === r.oid) === i)
  for (const { ref, oid } of tips) {
    if ((await git(repo, ['merge-base', '--is-ancestor', head, oid])) !== null) return `merged into ${shortRef(ref)}`
  }
  for (const { ref, oid } of tips) {
    if (await squashedInto(repo, head, oid, inHistory)) return `squash-merged into ${shortRef(ref)}`
  }
  const pr = await github(repo, head, base.name)
  return pr ? `merged as PR #${pr}` : ''
}

/**
 * (repo, head, baseName) -> merged PR number or 0. One failure that would repeat stops the asking for this run: until
 * a call has succeeded they go one at a time, so a missing or signed-out `gh` is run once.
 */
function githubLookup({ state, env, execFileFn }) {
  let off = !scmEnabled(state, env)
  let proven = false
  let queue = Promise.resolve()
  const hosts = allowedHosts(state, env)
  const remotes = memo()
  const answers = memo()
  const ask = async (remote, head, baseName) => {
    if (off) return 0
    try {
      const pr = await findMergedPr(remote, head, baseName, execFileFn ? { execFileFn } : {})
      proven = true
      return pr
    } catch {
      off = true
      return 0
    }
  }
  return async (repo, head, baseName) => {
    if (off) return 0
    const remote = await remotes(repo, async () => parseRemoteUrl((await git(repo, ['remote', 'get-url', 'origin']))?.trim()))
    if (!remote || !isHostAllowed(remote.host, hosts)) return 0
    // Other hosts may be GitLab, which this does not ask.
    if (remote.host !== 'github.com' && !remote.host.includes('github')) return 0
    return answers(`${repo}\0${head}\0${baseName}`, () => {
      if (proven) return ask(remote, head, baseName)
      const turn = queue.then(() => ask(remote, head, baseName))
      queue = turn
      return turn
    })
  }
}

/**
 * The folders sessions are using, as [{ dir, why }]. A session counts while it has a fresh hook signal, while its
 * desktop record is neither archived nor marked done, or (without a record) while its transcript is recent.
 */
function sessionUses({ now, markers, records, deleted, transcripts, state }) {
  const uses = []
  const add = (dir, why) => dir && path.isAbsolute(dir) && uses.push({ dir: real(dir), why })
  const short = (id) => String(id).slice(0, 8)
  for (const m of markers) {
    if (!m.ended && now - (m.seen || m.at) <= STALE_MS) add(m.cwd, `session ${short(m.sessionId)} is running there`)
  }
  const recorded = new Set()
  for (const r of records) {
    recorded.add(r.cliSessionId)
    if (deleted.has(r.sessionId)) continue
    const parked = state.parked?.[r.cliSessionId]
    if (!parked && (isArchived(r) || state.done?.[r.cliSessionId])) continue
    const who = r.title ? `"${oneLine(r.title, 60)}"` : short(r.cliSessionId || r.sessionId)
    const why = parked ? `session ${who} is parked` : `session ${who} is still open (archive it or mark it done)`
    add(r.cwd, why)
    add(r.worktreePath, why)
  }
  for (const t of transcripts) {
    if (recorded.has(t.sessionId) || state.done?.[t.sessionId]) continue
    if (now - t.lastAt <= STALE_MS) add(t.cwd, `session ${short(t.sessionId)} wrote there in the last 8h`)
  }
  return uses
}

function operationIn(dir) {
  const gitDir = gitDirOf(dir)
  return (gitDir && OPERATIONS.find(([file]) => fs.existsSync(path.join(gitDir, file)))?.[1]) || ''
}

const some = (list) => `${list.slice(0, 3).join(', ')}${list.length > 3 ? ` (+${list.length - 3} more)` : ''}`

/** One linked worktree as { safe, reasons, ignored, merged }. */
async function judge(repo, wt, { base, others, claims, claimDeps, uses, now, inHistory, github, blind }) {
  const dir = real(wt.path)
  const reasons = []
  let ignored = []
  if (wt.locked !== null) reasons.push(`locked${wt.locked ? `: ${oneLine(wt.locked, 100)}` : ''}`)
  if (others.some((o) => o !== dir && inside(dir, o))) reasons.push('another worktree is inside it')
  const claim = claims.find((c) => real(c.claim.root) === dir)?.claim
  if (claim && holderLive(claim, now, claimDeps)) reasons.push(`claimed by ${oneLine(claim.holder.name || claim.holder.sessionId.slice(0, 8), 60)}`)
  if (inside(dir, real(process.cwd()))) reasons.push('doctor is running in it')
  reasons.push(...new Set(uses.filter((u) => inside(dir, u.dir)).map((u) => u.why)))

  // Ignored files are only named for a safe worktree, so one already kept does not look for them.
  const args = ['status', '--porcelain', '-z', '--untracked-files=normal', '--ignore-submodules=none']
  const status = await git(dir, reasons.length || !base || !wt.head ? args : [...args, '--ignored'])
  if (status === null) reasons.push('git status failed')
  else {
    const changed = []
    let untracked = 0
    const fields = status.split('\0')
    for (let i = 0; i < fields.length; i++) {
      const code = fields[i].slice(0, 2)
      const file = fields[i].slice(3)
      if (!file) continue
      if (code === '!!') ignored.push(oneLine(file))
      else if (code === '??') untracked++
      else changed.push(oneLine(file))
      if (code[0] === 'R' || code[0] === 'C') i++ // the next field is the old name
    }
    if (changed.length) reasons.push(`${changed.length} uncommitted change(s): ${some(changed)}`)
    if (untracked) reasons.push(`${untracked} untracked file(s) or folder(s)`)
    const op = operationIn(dir)
    if (op) reasons.push(`a ${op} is in progress`)
  }

  let merged = ''
  if (!base) reasons.push('the default branch is not known')
  else if (!wt.head) reasons.push('no commit checked out')
  else if (!reasons.length) {
    merged = await mergedHow(repo, wt.head, base, { inHistory, github })
    if (!merged) reasons.push(`not merged into ${base.name}`)
  }
  if (!reasons.length && blind) reasons.push(blind)
  return { safe: !reasons.length, reasons, ignored, merged }
}

/**
 * The 'hygiene-worktrees' check. `records` / `deleted` / `markers` / `transcripts` say which repos there are and who
 * is using them; `blind` is why that picture is incomplete (then nothing is called safe).
 */
export async function worktreeCheck({ now, records, deleted, markers, transcripts, claims, claimDeps, state, env, execFileFn, blind }) {
  const dirs = [
    ...records.flatMap((r) => [r.cwd, r.originCwd, r.worktreePath]),
    ...markers.map((m) => m.cwd),
    ...transcripts.map((t) => t.cwd),
    ...claims.map((c) => c.claim.root),
  ]
  const repos = await reposOf(new Set(dirs))
  const uses = sessionUses({ now, markers, records, deleted, transcripts, state })
  const github = githubLookup({ state, env, execFileFn })
  const deps = { kill: claimDeps.kill, lstart: claimDeps.lstart ?? realDeps.lstart }

  // Every linked worktree of every repo through one pool; the answers keep the order they were listed in.
  const perRepo = memo()
  const contextOf = (repo) =>
    perRepo(repo.main, async () => ({ base: await defaultBranchOf(repo.main), others: repo.worktrees.map((w) => real(w.path)), inHistory: patchCache(repo.main) }))
  const jobs = repos.flatMap((repo) => repo.worktrees.map((wt) => ({ repo, wt })))
  const judged = await mapPool(jobs, async ({ repo, wt }) => {
    const branch = wt.branch || (wt.head ? `detached@${wt.head.slice(0, 7)}` : '')
    const item = { repo: repo.main, path: wt.path, branch }
    const exists = await fsp.stat(wt.path).then(() => true, () => false)
    if (!exists || wt.prunable) {
      return {
        item: { ...item, safe: false, reasons: ['its folder is gone'] },
        lines: [`gone: ${oneLine(wt.path)} (${oneLine(branch)}): the folder is missing; git -C ${dq(repo.main)} worktree prune`],
      }
    }
    const v = await judge(repo.main, wt, { ...(await contextOf(repo)), claims, claimDeps: deps, uses, now, github, blind })
    if (!v.safe) return { item: { ...item, safe: false, reasons: v.reasons }, lines: [`kept: ${oneLine(wt.path)} (${oneLine(branch)}): ${v.reasons.join('; ')}`] }
    const command = `git -C ${dq(repo.main)} worktree remove ${dq(wt.path)}`
    const extra = v.ignored.length ? `; also deletes ignored ${some(v.ignored)}` : ''
    return {
      item: { ...item, safe: true, reasons: [], merged: v.merged, ignored: v.ignored, command },
      lines: [`safe: ${oneLine(wt.path)} (${oneLine(branch)}): ${v.merged}, clean, unused${extra}`, `  ${command}`],
    }
  })
  const items = judged.map((j) => j.item)
  const lines = judged.flatMap((j) => j.lines)

  const safe = items.filter((i) => i.safe).length
  return {
    id: 'hygiene-worktrees',
    label: 'Git worktrees',
    status: safe ? 'warn' : 'ok',
    detail: items.length ? `${safe} of ${items.length} linked worktree(s) safe to remove (nothing is removed for you)` : 'no linked worktrees in the repos sessions worked in',
    ...(items.length ? { items, lines } : {}),
  }
}
