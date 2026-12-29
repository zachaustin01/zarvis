// Is an existing session worth waking, or should a fresh one replace it? One advisory verdict, used by the roster CLI
// (`get`, `mine`) and the dashboard, so both always say the same.
//
// A message to a session re-sends its whole context. While the prompt cache is warm that is billed at the cheap
// cache-read rate; once it has expired the whole context is written again at the cache-write rate. So the verdict
// weighs two measured things: how big the context is, and whether its cache is still warm. It cannot tell whether that
// context is relevant to the next task, or hard to rebuild: that stays the caller's judgement. Nothing acts on it.
//
//   busy     mid-turn: message only if it can't wait
//   wake     cache warm and under WARM_FRESH_TOKENS, or any cache and under COLD_FRESH_TOKENS
//   quick    cache warm, WARM_FRESH_TOKENS or more: fine for a quick follow-up, start fresh for a new task
//   fresh    cache expired, COLD_FRESH_TOKENS or more: start fresh, unless the context is hard to rebuild
//   unknown  something needed was not measured; `reason` says what
import { compactTokens, contextFacts } from './context.mjs'
import { costOf, priceFor, tierFor } from './pricing.mjs'

export const WARM_FRESH_TOKENS = 150_000
export const COLD_FRESH_TOKENS = 100_000
export const TTL_5M_MS = 5 * 60_000
export const TTL_1H_MS = 60 * 60_000

const ADVICE = {
  busy: "message it only if it can't wait",
  wake: 'fine to wake',
  quick: 'fine for a quick follow-up; start fresh for a new task',
  fresh: 'start fresh, unless its context is hard to rebuild',
  unknown: '',
}

/**
 * What a session's own turn is doing, from its queue row: 'working', 'prompt' (mid-turn, held on a permission prompt)
 * or ''. A manager shown as working or waiting only because of its workers is not mid-turn itself; background tasks
 * count as working, because they wake the session by themselves and a replacement would not get their results.
 */
export function turnOf(row) {
  const state = row?.ownState ?? row?.state
  if (state === 'working') return 'working'
  return state === 'blocked' && row.kind !== 'question' ? 'prompt' : ''
}

/**
 * 'warm', 'cold', or 'unsure'. Each response refreshes the cache, so its age is the time since the last one. A
 * lifetime that was not recorded is not assumed: under 5 minutes the cache is warm and from 1 hour it is cold whichever
 * of the two lifetimes applies; in between it is unsure.
 */
export function cacheState(ageMs, ttlMs) {
  if (ttlMs) return ageMs < ttlMs ? 'warm' : 'cold'
  return ageMs < TTL_5M_MS ? 'warm' : ageMs >= TTL_1H_MS ? 'cold' : 'unsure'
}

/** Dollars to re-send the context once, before any new work, or null when the model, or the cache rate that applies, is not known. */
function wakeCost({ tokens, model, ttlMs }, cache, prices, now) {
  const hit = priceFor(model, prices, now)
  const bucket = cache === 'warm' ? 'cacheRead' : cache === 'cold' && ttlMs ? (ttlMs === TTL_5M_MS ? 'cacheWrite5m' : 'cacheWrite1h') : ''
  return hit && bucket ? costOf({ [bucket]: tokens }, tierFor(hit.price, tokens)) : null
}

/**
 * The verdict. `facts` is contextFacts() (lib/context.mjs) or null, `turn` is turnOf(). Returns
 * { verdict, cache, tokens, respondedAt, expiresAt, cost, reason, advice }. It changes with time alone, but only when
 * the cache expires: it holds times, never ages, so the server's push stays quiet in between.
 */
export function wakeVerdict({ facts = null, turn = '', runtime = 'claude', now = Date.now(), prices } = {}) {
  const tokens = facts?.tokens || 0
  const respondedAt = facts?.respondedAt || 0
  const base = { cache: '', tokens, respondedAt, expiresAt: 0, cost: null }
  const say = (verdict, reason, extra) => ({ verdict, ...base, ...extra, reason, advice: ADVICE[verdict] })
  if (turn) return say('busy', turn === 'prompt' ? 'waiting on a permission prompt' : 'working now')
  if (runtime === 'antigravity') return say('unknown', 'Antigravity does not record its cache')
  if (!tokens) return say('unknown', 'no context size in its transcript')
  if (facts.compacted) return say('unknown', 'compacted since its last response')
  if (!respondedAt) return say('unknown', 'no time on its last response')

  const ttlMs = facts.ttlMs || 0
  const cache = cacheState(Math.max(0, now - respondedAt), ttlMs)
  const extra = { cache, expiresAt: ttlMs ? respondedAt + ttlMs : 0, cost: wakeCost(facts, cache, prices, now) }
  const size = compactTokens(tokens)
  if (cache === 'unsure') {
    const reason = `${size} tokens, cache lifetime not recorded`
    return tokens < COLD_FRESH_TOKENS ? say('wake', reason, extra) : say('unknown', reason, extra)
  }
  if (cache === 'warm') return say(tokens < WARM_FRESH_TOKENS ? 'wake' : 'quick', `${size} tokens, cache warm`, extra)
  return say(tokens < COLD_FRESH_TOKENS ? 'wake' : 'fresh', `${size} tokens, cache expired`, extra)
}

/** The verdict for a transcript file. */
export const wakeOf = async (file, opts) => wakeVerdict({ ...opts, facts: await contextFacts(file) })

const age = (ms) => {
  const m = Math.max(0, Math.floor(ms / 60_000))
  return m < 1 ? '<1m' : m < 60 ? `${m}m` : m < 48 * 60 ? `${Math.floor(m / 60)}h` : `${Math.floor(m / 1440)}d`
}

/** One line for the CLI: `fresh: 210k tokens, idle 3h, about $1.70 to wake`. */
export function wakeText(w, now = Date.now()) {
  if (!w) return ''
  if (w.verdict === 'busy' || w.verdict === 'unknown') return `${w.verdict}: ${w.reason}`
  const cost = w.cost === null ? 'cost to wake unknown' : w.cost < 0.01 ? 'under $0.01 to wake' : `about $${w.cost.toFixed(2)} to wake`
  return `${w.verdict}: ${compactTokens(w.tokens)} tokens, idle ${age(now - w.respondedAt)}, ${cost}`
}
