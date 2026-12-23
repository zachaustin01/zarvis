// Read-only, mtime-cached Git workspace telemetry.
// Always invokes `git -C <root> --no-optional-locks status --porcelain=v2 --branch` via execFile
// with a 3s timeout and bounded concurrency (max 4 in flight). Never writes or locks the repo.
import fsp from 'node:fs/promises'
import path from 'node:path'
import { execFile } from 'node:child_process'

export const GIT_TIMEOUT_MS = 3000
export const SAFETY_REFRESH_MS = 30_000
export const MAX_IN_FLIGHT = 4

/** Whether git workspace telemetry is enabled (disabled by ZARVIS_GIT_STATUS=0 or state.gitStatus === false). */
export function isGitStatusEnabled(state, env = process.env) {
  if (env?.ZARVIS_GIT_STATUS === '0') return false
  if (state?.gitStatus === false) return false
  return true
}

/**
 * Pure parser for `git status --porcelain=v2 --branch`.
 * @param {string} stdout
 * @param {{ root?: string, op?: 'rebase'|'merge'|'cherry-pick'|'', checkedAt?: number }} [gitDirFlags]
 */
export function parsePorcelainV2(stdout, gitDirFlags = {}) {
  const root = gitDirFlags.root || ''
  const op = gitDirFlags.op || ''
  const checkedAt = gitDirFlags.checkedAt ?? Date.now()

  let branchOid = ''
  let branch = ''
  let upstream = ''
  let ahead = 0
  let behind = 0
  let staged = 0
  let unstaged = 0
  let untracked = 0
  let conflicted = 0

  const lines = String(stdout || '').split(/\r?\n/)
  for (const line of lines) {
    if (!line) continue
    if (line.startsWith('# ')) {
      if (line.startsWith('# branch.oid ')) {
        branchOid = line.slice('# branch.oid '.length).trim()
      } else if (line.startsWith('# branch.head ')) {
        const head = line.slice('# branch.head '.length).trim()
        branch = head === '(detached)' ? '' : head
      } else if (line.startsWith('# branch.upstream ')) {
        upstream = line.slice('# branch.upstream '.length).trim()
      } else if (line.startsWith('# branch.ab ')) {
        const m = /^\+(\d+)\s+-(\d+)$/.exec(line.slice('# branch.ab '.length).trim())
        if (m) {
          ahead = Number(m[1])
          behind = Number(m[2])
        }
      }
      continue
    }

    if (line.startsWith('1 ') || line.startsWith('2 ')) {
      const xy = line.slice(2, 4)
      if (xy.length === 2) {
        if (xy[0] !== '.') staged++
        if (xy[1] !== '.') unstaged++
      }
    } else if (line.startsWith('u ')) {
      conflicted++
    } else if (line.startsWith('? ')) {
      untracked++
    }
  }

  if (!branch && branchOid && branchOid !== '(initial)') {
    branch = `detached@${branchOid.slice(0, 7)}`
  }

  const dirty = Boolean(staged || unstaged || untracked || conflicted || op)
  return {
    root,
    branch,
    upstream,
    ahead,
    behind,
    staged,
    unstaged,
    untracked,
    conflicted,
    op,
    dirty,
    checkedAt,
  }
}

async function statMtime(p) {
  try {
    const st = await fsp.stat(p)
    return `${st.mtimeMs}`
  } catch {
    return ''
  }
}

/** Resolve the gitdir for a checkout root (supports both regular `.git/` dirs and linked worktree `.git` files). */
async function resolveGitDir(root) {
  const dotGit = path.join(root, '.git')
  const st = await fsp.stat(dotGit)
  if (st.isDirectory()) return { gitDir: dotGit, pointerMtime: `${st.mtimeMs}` }
  if (st.isFile()) {
    const text = await fsp.readFile(dotGit, 'utf8')
    const m = /^gitdir:\s*(.+)$/m.exec(text)
    if (!m) return null
    return { gitDir: path.resolve(root, m[1].trim()), pointerMtime: `${st.mtimeMs}` }
  }
  return null
}

/** Read stat mtimes and in-progress operation flags from the resolved gitdir. */
async function probeGitDirState(root) {
  const resolved = await resolveGitDir(root)
  if (!resolved) return null
  const { gitDir, pointerMtime } = resolved
  const [indexM, headM, mergeM, rebaseM, cherryM, rebaseMergeM, rebaseApplyM] = await Promise.all([
    statMtime(path.join(gitDir, 'index')),
    statMtime(path.join(gitDir, 'HEAD')),
    statMtime(path.join(gitDir, 'MERGE_HEAD')),
    statMtime(path.join(gitDir, 'REBASE_HEAD')),
    statMtime(path.join(gitDir, 'CHERRY_PICK_HEAD')),
    statMtime(path.join(gitDir, 'rebase-merge')),
    statMtime(path.join(gitDir, 'rebase-apply')),
  ])
  // A rebase is in progress only while rebase-merge/ or rebase-apply/ exists. REBASE_HEAD alone is often
  // left behind after a rebase finishes (or is aborted), so it is part of the cache signature but not the op.
  const op =
    rebaseMergeM || rebaseApplyM
      ? 'rebase'
      : mergeM
      ? 'merge'
      : cherryM
      ? 'cherry-pick'
      : ''
  const sig = `${pointerMtime}:${indexM}:${headM}:${mergeM}:${rebaseM}:${cherryM}:${rebaseMergeM}:${rebaseApplyM}`
  return { sig, op }
}

function defaultExecGit(root) {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      ['-C', root, '--no-optional-locks', 'status', '--porcelain=v2', '--branch'],
      { timeout: GIT_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout) => (err ? reject(err) : resolve(stdout)),
    )
  })
}

/**
 * Create an isolated git workspace inspector with its own mtime cache and concurrency limiter.
 * Useful in tests or custom runners; the module also exports a default shared inspector.
 */
export function createGitInspector({ execGit = defaultExecGit, maxInFlight = MAX_IN_FLIGHT, safetyRefreshMs = SAFETY_REFRESH_MS } = {}) {
  const cache = new Map() // root -> { sig, result }
  const inFlight = new Map() // root -> Promise<result | null>
  const waiters = []
  let active = 0

  function acquire() {
    if (active < maxInFlight) {
      active++
      return Promise.resolve()
    }
    return new Promise((resolve) => waiters.push(resolve))
  }

  function release() {
    active--
    const next = waiters.shift()
    if (next) {
      active++
      next()
    }
  }

  function getCached(root) {
    return cache.get(root)?.result ?? null
  }

  function invalidate(root) {
    if (root) cache.delete(root)
    else cache.clear()
  }

  async function inspect(root, { force = false, now = Date.now(), state, env = process.env } = {}) {
    if (!root || !isGitStatusEnabled(state, env)) return null
    let dirState
    try {
      dirState = await probeGitDirState(root)
    } catch {
      cache.delete(root)
      return null
    }
    if (!dirState) {
      cache.delete(root)
      return null
    }

    const cached = cache.get(root)
    if (!force && cached && cached.sig === dirState.sig && now - cached.result.checkedAt < safetyRefreshMs) {
      return cached.result
    }

    if (inFlight.has(root)) return inFlight.get(root)

    const p = (async () => {
      await acquire()
      try {
        const stdout = await execGit(root)
        const result = parsePorcelainV2(stdout, { root, op: dirState.op, checkedAt: Date.now() })
        if (cache.size > 500) cache.clear()
        cache.set(root, { sig: dirState.sig, result })
        return result
      } catch {
        return null
      } finally {
        release()
        inFlight.delete(root)
      }
    })()

    inFlight.set(root, p)
    return p
  }

  return { inspect, getCached, invalidate }
}

const defaultInspector = createGitInspector()

export const inspectWorkspace = (root, opts) => defaultInspector.inspect(root, opts)
export const cachedWorkspace = (root) => defaultInspector.getCached(root)
export const invalidateWorkspace = (root) => defaultInspector.invalidate(root)

/** Strip filesystem root from a git status result before attaching to API/CLI payloads. */
export function gitSummary(git) {
  if (!git) return null
  const { root: _root, ...rest } = git
  return rest
}

/** Compact one-line summary for roster.md and CLI output (e.g. "conflict · 3 dirty · ↑2" or "clean"). */
export function formatGitSummary(git) {
  if (!git) return ''
  const parts = []
  if (git.op === 'rebase') parts.push('rebasing')
  else if (git.op === 'merge') parts.push('merging')
  else if (git.op === 'cherry-pick') parts.push('cherry-picking')
  if (git.conflicted > 0) parts.push(`${git.conflicted} conflict`)
  const dirtyCount = (git.staged || 0) + (git.unstaged || 0) + (git.untracked || 0)
  if (dirtyCount > 0) parts.push(`${dirtyCount} dirty`)
  if (git.ahead > 0) parts.push(`↑${git.ahead} unpushed`)
  else if (!git.upstream && git.branch && !git.branch.startsWith('detached@')) parts.push('no upstream')
  if (!parts.length) return 'clean'
  return parts.join(' · ')
}

/** The git summary a row shows for `cwd`, from the cache alone; null when unknown or telemetry is off. */
export const gitFor = (cwd, state) => (cwd && isGitStatusEnabled(state) ? gitSummary(cachedWorkspace(cwd)) : null)

/** The branch the checkout is on now, from live git telemetry; '' when unknown or detached. Wins over the
 * branch recorded when the session started (desktop record or first transcript line), which goes stale. */
export const liveBranch = (git) => (git?.branch && !git.branch.startsWith('detached@') ? git.branch : '')
