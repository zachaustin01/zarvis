// Approximate context-window usage per session, from the tail of its transcript.
//
// The last real assistant message carries `message.usage`; input + cache_read + cache_creation tokens is the
// context that turn sent. The window size is NOT recorded anywhere Zarvis can read (model ids carry no 1M
// marker and sessions already run past 200k), so the percentage is against a stated reference window
// (ZARVIS_CONTEXT_WINDOW, default 1,000,000) and the UI says "~". The token count itself is exact.
// Read-only, tail only, cached by path + mtime + size. Never throws.
import fsp from 'node:fs/promises'
import path from 'node:path'
import { TAIL_BYTES, readJsonSync, readTail, zarvisHome } from './files.mjs'

export const DEFAULT_WINDOW = 1_000_000
export const DEFAULT_WORKER_WARN_TOKENS = 200_000
export { TAIL_BYTES }
export const AMBER_PCT = 70
export const RED_PCT = 90

function parseWarnThreshold(val) {
  if (val === false || val === 0) return 0
  if (val === true || val === 1) return DEFAULT_WORKER_WARN_TOKENS
  if (typeof val === 'number') return Number.isSafeInteger(val) && val > 1 ? val : null
  if (typeof val !== 'string') return null
  const s = val.trim().toLowerCase()
  if (!s) return null
  if (s === '0' || s === 'false' || s === 'off' || s === 'none') return 0
  if (s === '1' || s === 'true' || s === 'on') return DEFAULT_WORKER_WARN_TOKENS
  if (!/^\d+$/.test(s)) return null
  const n = Number(s)
  return Number.isSafeInteger(n) && n > 1 ? n : null
}

/**
 * Worker context warning threshold in tokens (default 200,000; 0 disables).
 * Reads ZARVIS_WORKER_WARN_TOKENS first, then state.json `workerWarnTokens`.
 */
export function workerWarnTokens(home, env = process.env) {
  const fromEnv = parseWarnThreshold(env?.ZARVIS_WORKER_WARN_TOKENS)
  if (fromEnv !== null) return fromEnv
  const state = readJsonSync(path.join(home || zarvisHome(env ?? {}), 'state.json'))
  return parseWarnThreshold(state?.workerWarnTokens) ?? DEFAULT_WORKER_WARN_TOKENS
}

/** The reference window: a positive integer from the environment, else the default. */
export function contextWindow(env = process.env) {
  const raw = String(env.ZARVIS_CONTEXT_WINDOW ?? '').trim()
  if (!/^\d+$/.test(raw)) return DEFAULT_WINDOW
  const n = Number(raw)
  return Number.isSafeInteger(n) && n > 0 ? n : DEFAULT_WINDOW
}

const count = (v) => (Number.isFinite(v) && v >= 0 ? v : 0)
const isResponse = (r) => r?.type === 'assistant' && !r.isSidechain && r.message && typeof r.message === 'object' && r.message.model !== '<synthetic>' && Boolean(r.message.usage)

/** Cache lifetime a response wrote with (the larger share when it wrote both), or 0 when it wrote nothing or does not say. */
function writtenTtl(usage) {
  const h1 = count(usage.cache_creation?.ephemeral_1h_input_tokens)
  const m5 = count(usage.cache_creation?.ephemeral_5m_input_tokens)
  return h1 || m5 ? (h1 > m5 ? 60 : 5) * 60_000 : 0
}

/**
 * The last real main-thread response in a transcript tail, or null when it has no usage. Skips sidechains and synthetic
 * records. { tokens: context it sent, respondedAt: ms or 0, model, ttlMs: cache lifetime from the most recent response
 * that wrote to the cache, or 0 when none in the tail says, compacted: the context was compacted after it }.
 * Antigravity records only give tokens.
 */
export function lastUsage(tailText) {
  const lines = tailText.split('\n')
  let compacted = false
  for (let i = lines.length - 1; i >= 0; i--) {
    let r
    try {
      r = JSON.parse(lines[i])
    } catch {
      continue // the partial first line of a tail, or junk
    }
    if (r?.type === 'PLANNER_RESPONSE' || r?.type === 'CHECKPOINT' || (r?.input_tokens !== undefined && r?.output_tokens !== undefined && !r?.message)) {
      if (r.input_tokens === undefined && r.cache_read_tokens === undefined && r.cache_read_input_tokens === undefined) continue
      const tokens = count(r.input_tokens) + count(r.cache_read_tokens ?? r.cache_read_input_tokens) + count(r.cache_creation_tokens ?? r.cache_creation_input_tokens)
      return tokens > 0 ? { tokens, respondedAt: 0, model: '', ttlMs: 0, compacted } : null
    }
    if (r?.type === 'system' && r.subtype === 'compact_boundary' && !r.isSidechain) compacted = true
    if (!isResponse(r)) continue
    const u = r.message.usage
    const tokens = count(u.input_tokens) + count(u.cache_read_input_tokens) + count(u.cache_creation_input_tokens)
    if (!tokens) return null
    return { tokens, respondedAt: Date.parse(r.timestamp) || 0, model: String(r.message.model || ''), ttlMs: lastTtl(lines, i), compacted }
  }
  return null
}

/** The cache lifetime of the newest response at or before line `from` that wrote to the cache, or 0. */
function lastTtl(lines, from) {
  for (let i = from; i >= 0; i--) {
    if (!lines[i].includes('"cache_creation"')) continue // cheap: most lines are not responses
    try {
      const r = JSON.parse(lines[i])
      const ttl = isResponse(r) ? writtenTtl(r.message.usage) : 0
      if (ttl) return ttl
    } catch {
      /* the partial first line */
    }
  }
  return 0
}

/** Tokens sent on the last real assistant turn in a transcript tail, or null (no usage yet). */
export const lastUsageTokens = (tailText) => lastUsage(tailText)?.tokens ?? null

/** Upgrade a worker's ctx object when its tokens reach the handoff threshold (preserving 'red' if already red). */
export function applyWorkerWarn(ctx, warnTokens = 0) {
  if (!ctx || !(warnTokens > 0) || ctx.tokens < warnTokens) return ctx
  return {
    ...ctx,
    level: ctx.level || 'amber',
    workerWarn: true,
    warnAt: compactTokens(warnTokens),
  }
}

/**
 * { tokens, window, pct, level, label, winLabel } for a token count: pct is an integer (can pass 100 on a small
 * reference), level '' | 'amber' | 'red', label like "235k" and winLabel like "1M" for the UI (it never formats numbers itself).
 */
export function ctxView(tokens, window = DEFAULT_WINDOW, { warnTokens = 0 } = {}) {
  if (!Number.isFinite(tokens) || tokens <= 0) return null
  const exact = (tokens / window) * 100 // thresholds use the exact share, so rounding never tips a level
  const base = { tokens, window, pct: Math.round(exact), level: exact >= RED_PCT ? 'red' : exact >= AMBER_PCT ? 'amber' : '', label: compactTokens(tokens), winLabel: compactTokens(window) }
  return warnTokens > 0 ? applyWorkerWarn(base, warnTokens) : base
}

/** "235k", "1.2M": a compact token count. */
export function compactTokens(n) {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1).replace(/\.0$/, '')}M`
  if (n >= 1000) return `${Math.round(n / 1000)}k`
  return String(n)
}

const cache = new Map() // file -> { key: 'mtime:size', facts }

/** lastUsage() for a transcript file (cached by mtime + size), or null: missing, unreadable, or no usage yet. */
export async function contextFacts(file) {
  if (!file || typeof file !== 'string') return null
  try {
    const st = await fsp.stat(file)
    const key = `${st.mtimeMs}:${st.size}`
    const hit = cache.get(file)
    if (hit && hit.key === key) return hit.facts
    const facts = lastUsage(await readTail(file))
    if (cache.size > 2000) cache.clear()
    cache.set(file, { key, facts })
    return facts
  } catch {
    return null
  }
}

/** Tokens for a transcript file, or null. */
export const contextTokens = async (file) => (await contextFacts(file))?.tokens ?? null

/** The ctx object for a transcript file, or null (never a zero). */
export async function contextOf(file, window = contextWindow()) {
  return ctxView(await contextTokens(file), window)
}
