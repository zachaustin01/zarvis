// Read-only PR/MR & CI status observer (GitHub via `gh api`, GitLab via `glab api`).
// Strictly read-only: GET endpoints only, host-allowlisted, zero external dependencies,
// runs asynchronously off the 1s tick() loop, and stores only minimal durable facts
// (never raw comment bodies or CI logs).

import fsp from 'node:fs/promises'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { writeAtomic } from './files.mjs'
import { ZARVIS_HOME } from './markers.mjs'
import { oneLine } from './text.mjs'

export const DEFAULT_SCM_HOSTS = ['github.com', 'gitlab.com']
export const DEFAULT_POLL_SEC = 60
export const CLI_TIMEOUT_MS = 10_000
export const AUTH_COOLDOWN_MS = 10 * 60_000
export const RATE_LIMIT_COOLDOWN_MS = 5 * 60_000
export const MAX_FAILING_CHECKS = 20
export const CLOSED_RECHECK_MS = 60 * 60_000 // a closed PR may be reopened; a merged one is final

export const SCM_EVENT_STATES = new Set([
  'ci_failed',
  'conflicts',
  'changes_requested',
  'ready_to_merge',
  'merged',
  'closed',
])

export const SCM_ACTIONABLE_STATES = new Set([
  'ci_failed',
  'conflicts',
  'changes_requested',
  'unresolved',
  'ready_to_merge',
  'merged',
  'closed',
])

/**
 * Parse a GitHub PR or GitLab MR URL.
 * Returns `{ url, provider, host, number, owner?, repo?, projectPath? }` or `null`.
 */
export function parseScmUrl(rawUrl) {
  const s = String(rawUrl ?? '').trim()
  if (!s) return null
  let u
  try {
    u = new URL(s)
  } catch {
    return null
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null
  const host = u.hostname.toLowerCase()
  if (!host) return null

  const gh = /^\/([^/]+)\/([^/]+)\/pull\/(\d+)(?:\/.*)?$/.exec(u.pathname)
  if (gh) {
    const [, owner, repo, num] = gh
    return {
      url: `${u.origin}/${owner}/${repo}/pull/${num}`,
      provider: 'github',
      host,
      owner,
      repo,
      number: Number(num),
    }
  }

  const gl = /^\/(.+?)\/-\/merge_requests\/(\d+)(?:\/.*)?$/.exec(u.pathname)
  if (gl) {
    const [, projectPath, num] = gl
    return {
      url: `${u.origin}/${projectPath}/-/merge_requests/${num}`,
      provider: 'gitlab',
      host,
      projectPath,
      number: Number(num),
    }
  }

  return null
}

/** A git remote URL (https, ssh:// or `git@host:owner/repo`) as { host, owner, repo }, or null. */
export function parseRemoteUrl(rawUrl) {
  const s = String(rawUrl ?? '').trim()
  const m = /^(?:https?|ssh|git):\/\/(?:[^@/]*@)?([^/:]+)(?::\d+)?\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(s) || /^[^@/]+@([^/:]+):([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(s)
  return m ? { host: m[1].toLowerCase(), owner: m[2], repo: m[3] } : null
}

/** Build the host allowlist from defaults + `state.scmAllowedHosts` + `ZARVIS_SCM_HOSTS`. */
export function allowedHosts(state = {}, env = process.env) {
  const hosts = new Set(DEFAULT_SCM_HOSTS)
  if (Array.isArray(state?.scmAllowedHosts)) {
    for (const h of state.scmAllowedHosts) {
      const clean = String(h ?? '').trim().toLowerCase()
      if (clean) hosts.add(clean)
    }
  }
  const envHosts = String(env?.ZARVIS_SCM_HOSTS ?? '')
  for (const h of envHosts.split(',')) {
    const clean = h.trim().toLowerCase()
    if (clean) hosts.add(clean)
  }
  return hosts
}

export function isHostAllowed(host, allowlist) {
  return allowlist.has(String(host ?? '').trim().toLowerCase())
}

export function scmEnabled(state = {}, env = process.env) {
  const v = String(env?.ZARVIS_SCM_POLL ?? '').trim().toLowerCase()
  if (v === '0' || v === 'false') return false
  if (state?.scmPoll === false) return false
  return true
}

export function pollIntervalMs(env = process.env) {
  const raw = Number(env?.ZARVIS_SCM_POLL_SEC)
  const sec = Number.isFinite(raw) && raw > 0 ? Math.max(5, raw) : DEFAULT_POLL_SEC
  return sec * 1000
}

/**
 * Derive display status from minimal durable facts.
 * Precedence: merged > closed > ci_failed > conflicts > changes_requested > unresolved > draft > ci_pending > ready_to_merge > open.
 */
export function deriveScmStatus(facts) {
  if (!facts || typeof facts !== 'object') return 'open'
  if (facts.state === 'merged') return 'merged'
  if (facts.state === 'closed') return 'closed'
  if (facts.ci === 'fail') return 'ci_failed'
  if (facts.conflicts) return 'conflicts'
  if (facts.changesRequested) return 'changes_requested'
  if (Number(facts.unresolvedThreads) > 0) return 'unresolved'
  if (facts.draft) return 'draft'
  if (facts.ci === 'pending') return 'ci_pending'
  if ((facts.ci === 'pass' || facts.approved) && facts.mergeable !== false) return 'ready_to_merge'
  return 'open'
}

/** Normalize and sanitize durable facts so no raw bodies or logs are ever retained. */
export function normalizeFacts(raw) {
  if (!raw || typeof raw !== 'object') return null
  const parsed = parseScmUrl(raw.url)
  if (!parsed) return null
  const state = raw.state === 'merged' || raw.state === 'closed' ? raw.state : 'open'
  const ci = raw.ci === 'pass' || raw.ci === 'fail' || raw.ci === 'pending' ? raw.ci : 'none'
  const failingChecks = Array.isArray(raw.failingChecks)
    ? raw.failingChecks.map((c) => oneLine(c, 80)).filter(Boolean).slice(0, MAX_FAILING_CHECKS)
    : []
  return {
    url: parsed.url,
    provider: parsed.provider,
    number: parsed.number,
    state,
    draft: Boolean(raw.draft),
    ci,
    failingChecks,
    unresolvedThreads: Math.max(0, Math.floor(Number(raw.unresolvedThreads) || 0)),
    changesRequested: Boolean(raw.changesRequested),
    approved: Boolean(raw.approved),
    conflicts: Boolean(raw.conflicts),
    mergeable: raw.mergeable !== false,
    checkedAt: Number(raw.checkedAt) || 0,
  }
}

export const scmCacheFile = (home = ZARVIS_HOME) => path.join(home, 'scm-cache.json')

/** Read cached SCM facts from `~/.zarvis/scm-cache.json` as `{ [url]: facts }`. */
export async function readScmCache(home = ZARVIS_HOME) {
  try {
    const raw = JSON.parse(await fsp.readFile(scmCacheFile(home), 'utf8'))
    if (!raw || typeof raw !== 'object') return {}
    const entries = raw.items && typeof raw.items === 'object' ? raw.items : raw
    const out = {}
    for (const [k, v] of Object.entries(entries)) {
      const norm = normalizeFacts(v)
      if (norm) out[norm.url || k] = norm
    }
    return out
  } catch {
    return {}
  }
}

/** Atomically write SCM facts snapshot to `~/.zarvis/scm-cache.json`. */
export async function writeScmCache(home, cacheMap) {
  const items = {}
  for (const [k, v] of cacheMap instanceof Map ? cacheMap.entries() : Object.entries(cacheMap || {})) {
    const norm = normalizeFacts(v)
    if (norm) items[k] = norm
  }
  await writeAtomic(scmCacheFile(home), JSON.stringify({ updatedAt: Date.now(), items }, null, 2))
}

function defaultExecFile(cmd, args, opts) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: CLI_TIMEOUT_MS, maxBuffer: 2 * 1024 * 1024, ...opts }, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout
        err.stderr = stderr
        return reject(err)
      }
      resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
    })
  })
}

/**
 * Parse CLI output that may have HTTP headers (from `gh api -i` / `glab api -i`)
 * or plain JSON (e.g. from `glab api` or mocked responses).
 */
export function parseApiOutput(stdout) {
  const text = String(stdout ?? '')
  const trimmed = text.trimStart()
  if (/^HTTP\/\d(?:\.\d)?\s+\d{3}/i.test(trimmed)) {
    const sep = trimmed.search(/\r?\n\r?\n/)
    const head = sep >= 0 ? trimmed.slice(0, sep) : trimmed
    const body = sep >= 0 ? trimmed.slice(sep).replace(/^\r?\n\r?\n/, '') : ''
    const statusMatch = /^HTTP\/\d(?:\.\d)?\s+(\d{3})/i.exec(head)
    const status = statusMatch ? Number(statusMatch[1]) : 200
    const headers = {}
    for (const line of head.split(/\r?\n/).slice(1)) {
      const idx = line.indexOf(':')
      if (idx > 0) headers[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim()
    }
    return { status, headers, data: body.trim() ? JSON.parse(body) : null }
  }
  return { status: 200, headers: {}, data: trimmed ? JSON.parse(trimmed) : null }
}

/**
 * The part of a failed call that says what went wrong: stderr, and the status line and body of the response. Not the
 * headers (`Authentication-Token-Expiration` is on every answer to some tokens), nor the command line execFile quotes
 * (a repository may be called `authentication`).
 */
function failureText(err) {
  const out = String(err?.stdout || '')
  const reply = /^\s*(HTTP\/[\d.]+\s+\d{3}[^\r\n]*)(?:[^]*?\r?\n\r?\n([^]*))?/i.exec(out)
  const message = String(err?.message || '').replace(/^Command failed:.*$/m, '')
  return `${message} ${err?.stderr || ''} ${reply ? `${reply[1]} ${reply[2] || ''}` : out}`
}

function classifyCliError(err) {
  const msg = failureText(err)
  if (err?.code === 'ENOENT') return { kind: 'missing', cooldownMs: AUTH_COOLDOWN_MS }
  if (/\b429\b|rate limit|too many requests|secondary rate limit/i.test(msg)) {
    const retryMatch = /retry-after:\s*(\d+)/i.exec(`${msg} ${err?.stdout || ''}`)
    const ms = retryMatch ? Math.max(5_000, Number(retryMatch[1]) * 1000) : RATE_LIMIT_COOLDOWN_MS
    return { kind: 'rate_limit', cooldownMs: ms }
  }
  if (/\b401\b|not logged|auth login|authentication|bad credentials|token.*expired|unauthorized/i.test(msg)) {
    return { kind: 'auth', cooldownMs: AUTH_COOLDOWN_MS }
  }
  if (/\b304\b|not modified/i.test(msg)) return { kind: 'not_modified', cooldownMs: 0 }
  return { kind: 'error', cooldownMs: 0 }
}

/**
 * One GET. With an `etagStore` it is conditional: `etagStore` keeps each answer under `cacheKey`, so a 304 returns the
 * body it stands for. Null when the server says 304 and there is no such body.
 */
async function callApi(execFileFn, cmd, args, etagStore, cacheKey) {
  const hit = etagStore?.get(cacheKey)
  const fullArgs = hit ? [...args, '-H', `If-None-Match: ${hit.etag}`] : args
  try {
    const { stdout } = await execFileFn(cmd, fullArgs, { timeout: CLI_TIMEOUT_MS })
    const parsed = parseApiOutput(stdout)
    if (parsed.status === 304) return hit?.data ?? null
    if (parsed.status === 429) {
      const retry = Number(parsed.headers['retry-after'])
      throw Object.assign(new Error('HTTP 429 rate limit'), {
        rateLimited: true,
        cooldownMs: Number.isFinite(retry) && retry > 0 ? retry * 1000 : RATE_LIMIT_COOLDOWN_MS,
      })
    }
    if (parsed.headers.etag && etagStore) etagStore.set(cacheKey, { etag: parsed.headers.etag, data: parsed.data })
    return parsed.data
  } catch (err) {
    if (err?.rateLimited) throw err
    const info = classifyCliError(err)
    if (info.kind === 'not_modified') return hit?.data ?? null
    err._scmError = info
    throw err
  }
}

/** A sub-request's body, or null when it failed: the caller then keeps what it knew. A rate limit or auth failure throws. */
const optional = (request) =>
  request.catch((e) => {
    if (e?._scmError?.cooldownMs || e?.rateLimited) throw e
    return null
  })

export async function fetchGitHubFacts(parsed, { execFileFn = defaultExecFile, etagStore, prevFacts, now = Date.now() } = {}) {
  const { owner, repo, number, host } = parsed
  const hostArgs = host !== 'github.com' ? ['--hostname', host] : []
  const prKey = `gh:${host}:${owner}/${repo}#${number}`
  // Checks and reviews change without the pull request's ETag changing, so each is asked for on every poll.
  const get = (path, key) => callApi(execFileFn, 'gh', ['api', '-i', ...hostArgs, `repos/${owner}/${repo}/${path}`], etagStore, key)
  const pr = await get(`pulls/${number}`, prKey)
  if (!pr || typeof pr !== 'object') return null

  const state = pr.merged || pr.merged_at ? 'merged' : pr.state === 'closed' ? 'closed' : 'open'
  const draft = Boolean(pr.draft)
  const conflicts = pr.mergeable_state === 'dirty'
  const mergeable = pr.mergeable !== false && !conflicts

  let ci = 'none'
  let failingChecks = []
  const sha = pr.head?.sha
  if (sha) {
    const checks = await optional(get(`commits/${sha}/check-runs?per_page=100`, `${prKey}:checks`))
    const runs = Array.isArray(checks?.check_runs) ? checks.check_runs : []
    if (!checks) {
      ci = prevFacts?.ci ?? ci
      failingChecks = prevFacts?.failingChecks ?? failingChecks
    } else if (runs.length) {
      const failConclusions = new Set(['failure', 'timed_out', 'action_required', 'startup_failure', 'cancelled'])
      const failed = runs.filter((r) => r.status === 'completed' && failConclusions.has(r.conclusion))
      const pending = runs.some((r) => r.status !== 'completed')
      if (failed.length) {
        ci = 'fail'
        failingChecks = failed.map((r) => oneLine(r.name, 80)).filter(Boolean).slice(0, MAX_FAILING_CHECKS)
      } else if (pending) {
        ci = 'pending'
      } else {
        ci = 'pass'
      }
    }
  }

  let changesRequested = false
  let approved = false
  const reviewsData = await optional(get(`pulls/${number}/reviews?per_page=100`, `${prKey}:reviews`))
  const reviews = Array.isArray(reviewsData) ? reviewsData : []
  if (!reviewsData) {
    changesRequested = Boolean(prevFacts?.changesRequested)
    approved = Boolean(prevFacts?.approved)
  } else if (reviews.length) {
    const latestByUser = new Map()
    for (const r of reviews) {
      const user = r.user?.login
      const st = String(r.state ?? '').toUpperCase()
      if (!user) continue
      if (st === 'APPROVED' || st === 'CHANGES_REQUESTED' || st === 'DISMISSED') {
        latestByUser.set(user, st)
      }
    }
    for (const st of latestByUser.values()) {
      if (st === 'CHANGES_REQUESTED') changesRequested = true
      if (st === 'APPROVED') approved = true
    }
    if (changesRequested) approved = false
  }

  return normalizeFacts({
    url: parsed.url,
    provider: 'github',
    number,
    state,
    draft,
    ci,
    failingChecks,
    unresolvedThreads: 0,
    changesRequested,
    approved,
    conflicts,
    mergeable,
    checkedAt: now,
  })
}

/**
 * The number of the merged pull request whose head is exactly `sha` and whose base is `base`, else 0. One GET.
 * A commit GitHub does not have answers 0; a missing or signed-out `gh`, or a rate limit, throws.
 */
export async function findMergedPr({ host, owner, repo }, sha, base, { execFileFn = defaultExecFile } = {}) {
  const hostArgs = host !== 'github.com' ? ['--hostname', host] : []
  let prs
  try {
    prs = await callApi(execFileFn, 'gh', ['api', '-i', ...hostArgs, `repos/${owner}/${repo}/commits/${sha}/pulls`])
  } catch (err) {
    if (err?.rateLimited || err?._scmError?.cooldownMs) throw err
    return 0
  }
  const hit = Array.isArray(prs) ? prs.find((p) => p?.merged_at && p.head?.sha === sha && p.base?.ref === base) : null
  return Number(hit?.number) || 0
}

export async function fetchGitLabFacts(parsed, { execFileFn = defaultExecFile, etagStore, prevFacts, now = Date.now() } = {}) {
  const { projectPath, number, host } = parsed
  const encoded = encodeURIComponent(projectPath)
  const hostArgs = host !== 'gitlab.com' ? ['--hostname', host] : []
  const mrKey = `gl:${host}:${projectPath}!${number}`
  const get = (path, key) => callApi(execFileFn, 'glab', ['api', ...hostArgs, `projects/${encoded}/${path}`], etagStore, key)
  const mr = await get(`merge_requests/${number}`, mrKey)
  if (!mr || typeof mr !== 'object') return null

  const state = mr.state === 'merged' ? 'merged' : mr.state === 'closed' ? 'closed' : 'open'
  const draft = Boolean(mr.draft || mr.work_in_progress)
  const conflicts = Boolean(mr.has_conflicts || mr.detailed_merge_status === 'conflict')
  const mergeable = !conflicts && mr.merge_status !== 'cannot_be_merged'

  let ci = 'none'
  let failingChecks = []
  const pipe = mr.head_pipeline
  if (pipe && typeof pipe === 'object') {
    const pst = String(pipe.status ?? '').toLowerCase()
    if (pst === 'failed') ci = 'fail'
    else if (pst === 'running' || pst === 'pending' || pst === 'created' || pst === 'waiting_for_resource' || pst === 'preparing') ci = 'pending'
    else if (pst === 'success') ci = 'pass'

    if (ci === 'fail' && pipe.id) {
      const jobsData = await optional(get(`pipelines/${pipe.id}/jobs?per_page=100`, `${mrKey}:jobs`))
      failingChecks = Array.isArray(jobsData)
        ? jobsData
            .filter((j) => j.status === 'failed' && !j.allow_failure)
            .map((j) => oneLine(j.name, 80))
            .filter(Boolean)
            .slice(0, MAX_FAILING_CHECKS)
        : (prevFacts?.failingChecks ?? [])
    }
  }

  let unresolvedThreads = 0
  const discussions = await optional(get(`merge_requests/${number}/discussions?per_page=100`, `${mrKey}:discussions`))
  if (Array.isArray(discussions)) {
    for (const d of discussions) {
      const notes = Array.isArray(d?.notes) ? d.notes : []
      if (notes.some((n) => n?.resolvable && !n?.resolved)) unresolvedThreads++
    }
  } else if (mr.blocking_discussions_resolved === false) {
    unresolvedThreads = prevFacts?.unresolvedThreads || 1
  }

  const approvals = await optional(get(`merge_requests/${number}/approvals`, `${mrKey}:approvals`))
  let approved = !approvals && Boolean(prevFacts?.approved)
  if (approvals && typeof approvals === 'object') {
    approved = Boolean(approvals.approved || (approvals.approvals_left === 0 && approvals.approved_by?.length > 0))
  }

  const changesRequested = mr.detailed_merge_status === 'requested_changes'

  return normalizeFacts({
    url: parsed.url,
    provider: 'gitlab',
    number,
    state,
    draft,
    ci,
    failingChecks,
    unresolvedThreads,
    changesRequested,
    approved,
    conflicts,
    mergeable,
    checkedAt: now,
  })
}

/** Build concise `pr` summary objects for a session's `links` array using a cache object/Map. */
export function prSummariesForLinks(links, cache) {
  if (!Array.isArray(links) || !links.length || !cache) return []
  const get = cache instanceof Map ? (k) => cache.get(k) : (k) => cache[k]
  const out = []
  const seen = new Set()
  for (const l of links) {
    const parsed = parseScmUrl(l?.url)
    if (!parsed || seen.has(parsed.url)) continue
    seen.add(parsed.url)
    const facts = get(parsed.url)
    if (!facts) continue
    out.push({
      url: facts.url,
      provider: facts.provider,
      number: facts.number,
      status: deriveScmStatus(facts),
      ci: facts.ci,
      failingChecks: facts.failingChecks,
      unresolvedThreads: facts.unresolvedThreads,
      changesRequested: facts.changesRequested,
      approved: facts.approved,
      conflicts: facts.conflicts,
      draft: facts.draft,
      state: facts.state,
      checkedAt: facts.checkedAt,
    })
  }
  return out
}

const ROSTER_STATUS_TEXT = {
  merged: 'merged',
  closed: 'closed',
  ci_failed: 'CI fail',
  conflicts: 'conflict',
  changes_requested: 'changes requested',
  unresolved: 'unresolved',
  draft: 'draft',
  ci_pending: 'CI pending',
  ready_to_merge: 'ready',
  open: 'open',
}

/** Format concise PR/MR state tags for `~/.zarvis/roster.md`. */
export function formatScmRosterTags(prList) {
  if (!Array.isArray(prList) || !prList.length) return ''
  return prList
    .map((p) => {
      const prefix = p.provider === 'gitlab' ? `MR !${p.number}` : `PR #${p.number}`
      let label = ROSTER_STATUS_TEXT[p.status] || p.status
      if (p.status === 'ci_failed' && p.failingChecks?.length) label = `CI fail (${p.failingChecks.length})`
      else if (p.status === 'unresolved' && p.unresolvedThreads > 0) label = `${p.unresolvedThreads} thread${p.unresolvedThreads > 1 ? 's' : ''}`
      return `${prefix}: ${label}`
    })
    .join(', ')
}

/**
 * Create an asynchronous SCM observer that polls pinned PR/MR URLs for non-done sessions
 * off the 1s tick() loop, updates an in-memory map + `~/.zarvis/scm-cache.json`,
 * and invokes `onTransition` when a watched PR/MR enters an actionable/notable state.
 */
export function createScmObserver({
  home = ZARVIS_HOME,
  env = process.env,
  execFileFn = defaultExecFile,
  readLinksFn,
  readStateFn,
  onTransition,
  nowFn = () => Date.now(),
} = {}) {
  const cache = new Map()
  const etags = new Map()
  const cooldowns = new Map() // `${provider}:${host}` -> { until, reason }
  const emittedSignatures = new Map() // url -> last emitted transition signature
  let timer = null
  let polling = false

  async function init() {
    const disk = await readScmCache(home)
    for (const [url, facts] of Object.entries(disk)) {
      cache.set(url, facts)
      const st = deriveScmStatus(facts)
      if (SCM_EVENT_STATES.has(st)) {
        emittedSignatures.set(url, `${url}:${st}`)
      }
    }
  }

  async function pollOnce() {
    if (polling) return false
    polling = true
    try {
      const state = readStateFn ? await readStateFn() : {}
      if (!scmEnabled(state, env)) return false

      const allowlist = allowedHosts(state, env)
      const allLinks = readLinksFn ? await readLinksFn(home) : {}
      const done = state?.done || {}
      const watched = new Map() // url -> { parsed, sessionIds: string[] }

      for (const [sessionId, list] of Object.entries(allLinks || {})) {
        if (done[sessionId] || !Array.isArray(list)) continue
        for (const item of list) {
          const parsed = parseScmUrl(item?.url)
          if (!parsed) continue
          if (!isHostAllowed(parsed.host, allowlist)) continue
          const existing = watched.get(parsed.url)
          if (existing) existing.sessionIds.push(sessionId)
          else watched.set(parsed.url, { parsed, sessionIds: [sessionId] })
        }
      }

      if (!watched.size) return false

      let changed = false
      const now = nowFn()

      for (const { parsed, sessionIds } of watched.values()) {
        const providerKey = `${parsed.provider}:${parsed.host}`
        const cd = cooldowns.get(providerKey)
        if (cd && now < cd.until) continue

        const prevFacts = cache.get(parsed.url)
        if (prevFacts?.state === 'merged') continue
        if (prevFacts?.state === 'closed' && now - prevFacts.checkedAt < CLOSED_RECHECK_MS) continue
        const prevStatus = prevFacts ? deriveScmStatus(prevFacts) : null

        let nextFacts = null
        try {
          nextFacts = parsed.provider === 'github'
            ? await fetchGitHubFacts(parsed, { execFileFn, etagStore: etags, prevFacts, now: nowFn() })
            : await fetchGitLabFacts(parsed, { execFileFn, etagStore: etags, prevFacts, now: nowFn() })
        } catch (err) {
          const info = err?._scmError || classifyCliError(err)
          if (err?.rateLimited || info.cooldownMs > 0) {
            cooldowns.set(providerKey, {
              until: nowFn() + (err?.cooldownMs || info.cooldownMs),
              reason: info.kind || 'rate_limit',
            })
          }
          continue
        }

        if (!nextFacts) continue
        const nextStatus = deriveScmStatus(nextFacts)
        cache.set(parsed.url, nextFacts)
        changed = true

        if (SCM_EVENT_STATES.has(nextStatus) && nextStatus !== prevStatus) {
          const sig = `${parsed.url}:${nextStatus}`
          if (emittedSignatures.get(parsed.url) !== sig) {
            emittedSignatures.set(parsed.url, sig)
            if (onTransition) {
              await onTransition({
                url: parsed.url,
                provider: parsed.provider,
                number: parsed.number,
                status: nextStatus,
                prevStatus,
                facts: nextFacts,
                sessionId: sessionIds[0] || '',
                sessionIds,
                signature: sig,
              }).catch(() => {})
            }
          }
        } else if (!SCM_EVENT_STATES.has(nextStatus)) {
          emittedSignatures.delete(parsed.url)
        }
      }

      if (changed) {
        await writeScmCache(home, cache).catch(() => {})
      }
      return changed
    } finally {
      polling = false
    }
  }

  function start() {
    if (timer) return
    const ms = pollIntervalMs(env)
    pollOnce().catch(() => {})
    timer = setInterval(() => { pollOnce().catch(() => {}) }, ms)
    timer.unref?.()
  }

  function stop() {
    if (timer) {
      clearInterval(timer)
      timer = null
    }
  }

  return {
    init,
    pollOnce,
    start,
    stop,
    getCache: () => cache,
    getCooldowns: () => cooldowns,
    summariesFor: (links) => prSummariesForLinks(links, cache),
  }
}
