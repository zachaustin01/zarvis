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
  const repos = new Map() // common git dir -> repo
  for (const root of [...roots].sort()) {
    const common = (await git(root, ['rev-parse', '--git-common-dir']))?.trim()
    if (!common) continue
    const key = real(path.resolve(root, common))
    if (repos.has(key)) continue
    const list = await git(root, ['worktree', 'list', '--porcelain', '-z'])
    if (list === null) continue
    const [main, ...linked] = parseWorktreeList(list)
    if (main && linked.length) repos.set(key, { main: main.path, worktrees: linked })
  }
  return [...repos.values()]
}

/** The default branch as { name, refs }: the local and the remote-tracking ref, whichever exist. */
async function defaultBranchOf(repo) {
  const head = (await git(repo, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD']))?.trim()
  const names = head ? [head.replace('refs/remotes/origin/', '')] : ['main', 'master']
  for (const name of names) {
    const refs = []
    for (const ref of [`refs/remotes/origin/${name}`, `refs/heads/${name}`]) {
      if ((await git(repo, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])) !== null) refs.push(ref)
    }
    if (refs.length) return { name, refs }
  }
  return null
}

const shortRef = (ref) => ref.replace(/^refs\/(heads|remotes)\//, '')

/** patch-id's output for some `git log -p` or `git diff` text, as the ids alone. */
async function patchIds(repo, patch) {
  const out = await git(repo, ['patch-id', '--stable'], { input: patch })
  return new Set((out || '').split('\n').map((l) => l.split(' ')[0]).filter(Boolean))
}

const DIFF_ARGS = ['--no-ext-diff', '--no-textconv', '--no-renames', '--full-index', '--no-color']

/** Whether one commit on `ref` is the whole of `head`'s changes (a squash merge). Writes nothing. */
async function squashedInto(repo, head, ref) {
  const base = (await git(repo, ['merge-base', ref, head]))?.trim()
  if (!base) return false
  const diff = await git(repo, ['diff', ...DIFF_ARGS, base, head])
  if (!diff) return false
  const [want] = await patchIds(repo, diff)
  if (!want) return false
  const log = await git(repo, ['log', '-p', '--no-merges', `--max-count=${SQUASH_SEARCH_COMMITS}`, ...DIFF_ARGS, `${base}..${ref}`])
  return log ? (await patchIds(repo, log)).has(want) : false
}

/** How `head` reached the default branch, or ''. Offline first; then GitHub, through the SCM observer's `gh` path. */
async function mergedHow(repo, head, base, github) {
  for (const ref of base.refs) {
    if ((await git(repo, ['merge-base', '--is-ancestor', head, ref])) !== null) return `merged into ${shortRef(ref)}`
  }
  for (const ref of base.refs) {
    if (await squashedInto(repo, head, ref)) return `squash-merged into ${shortRef(ref)}`
  }
  const pr = await github(repo, head, base.name)
  return pr ? `merged as PR #${pr}` : ''
}

/** (repo, head, baseName) -> merged PR number or 0. One failure that would repeat stops the asking for this run. */
function githubLookup({ state, env, execFileFn }) {
  let off = !scmEnabled(state, env)
  const hosts = allowedHosts(state, env)
  return async (repo, head, baseName) => {
    if (off) return 0
    const remote = parseRemoteUrl((await git(repo, ['remote', 'get-url', 'origin']))?.trim())
    if (!remote || !isHostAllowed(remote.host, hosts)) return 0
    // Other hosts may be GitLab, which this does not ask.
    if (remote.host !== 'github.com' && !remote.host.includes('github')) return 0
    try {
      return await findMergedPr(remote, head, baseName, execFileFn ? { execFileFn } : {})
    } catch {
      off = true
      return 0
    }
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

async function operationIn(dir) {
  const gitDir = (await git(dir, ['rev-parse', '--git-dir']))?.trim()
  if (!gitDir) return ''
  return OPERATIONS.find(([file]) => fs.existsSync(path.resolve(dir, gitDir, file)))?.[1] || ''
}

const some = (list) => `${list.slice(0, 3).join(', ')}${list.length > 3 ? ` (+${list.length - 3} more)` : ''}`

/** One linked worktree as { safe, reasons, ignored, merged }. */
async function judge(repo, wt, { base, others, claims, claimDeps, uses, now, github, blind }) {
  const dir = real(wt.path)
  const reasons = []
  let ignored = []
  if (wt.locked !== null) reasons.push(`locked${wt.locked ? `: ${oneLine(wt.locked, 100)}` : ''}`)
  if (others.some((o) => o !== dir && inside(dir, o))) reasons.push('another worktree is inside it')
  const claim = claims.find((c) => real(c.claim.root) === dir)?.claim
  if (claim && holderLive(claim, now, claimDeps)) reasons.push(`claimed by ${oneLine(claim.holder.name || claim.holder.sessionId.slice(0, 8), 60)}`)
  if (inside(dir, real(process.cwd()))) reasons.push('doctor is running in it')
  reasons.push(...new Set(uses.filter((u) => inside(dir, u.dir)).map((u) => u.why)))

  const status = await git(dir, ['status', '--porcelain', '-z', '--untracked-files=normal', '--ignore-submodules=none', '--ignored'])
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
    const op = await operationIn(dir)
    if (op) reasons.push(`a ${op} is in progress`)
  }

  let merged = ''
  if (!base) reasons.push('the default branch is not known')
  else if (!wt.head) reasons.push('no commit checked out')
  else if (!reasons.length) {
    merged = await mergedHow(repo, wt.head, base, github)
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

  const items = []
  const lines = []
  for (const repo of repos) {
    const base = await defaultBranchOf(repo.main)
    const others = repo.worktrees.map((w) => real(w.path))
    for (const wt of repo.worktrees) {
      const branch = wt.branch || (wt.head ? `detached@${wt.head.slice(0, 7)}` : '')
      const item = { repo: repo.main, path: wt.path, branch }
      const exists = await fsp.stat(wt.path).then(() => true, () => false)
      if (!exists || wt.prunable) {
        items.push({ ...item, safe: false, reasons: ['its folder is gone'] })
        lines.push(`gone: ${oneLine(wt.path)} (${oneLine(branch)}): the folder is missing; git -C ${dq(repo.main)} worktree prune`)
        continue
      }
      const v = await judge(repo.main, wt, { base, others, claims, claimDeps: deps, uses, now, github, blind })
      if (v.safe) {
        const command = `git -C ${dq(repo.main)} worktree remove ${dq(wt.path)}`
        items.push({ ...item, safe: true, reasons: [], merged: v.merged, ignored: v.ignored, command })
        const extra = v.ignored.length ? `; also deletes ignored ${some(v.ignored)}` : ''
        lines.push(`safe: ${oneLine(wt.path)} (${oneLine(branch)}): ${v.merged}, clean, unused${extra}`, `  ${command}`)
      } else {
        items.push({ ...item, safe: false, reasons: v.reasons })
        lines.push(`kept: ${oneLine(wt.path)} (${oneLine(branch)}): ${v.reasons.join('; ')}`)
      }
    }
  }

  const safe = items.filter((i) => i.safe).length
  return {
    id: 'hygiene-worktrees',
    label: 'Git worktrees',
    status: safe ? 'warn' : 'ok',
    detail: items.length ? `${safe} of ${items.length} linked worktree(s) safe to remove (nothing is removed for you)` : 'no linked worktrees in the repos sessions worked in',
    ...(items.length ? { items, lines } : {}),
  }
}
