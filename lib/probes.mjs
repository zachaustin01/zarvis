// The liveness probes the server judges claim and lock holders with: lib/claims.mjs's, with `ps` answers kept a
// while because the server asks every second.
import { realDeps } from './claims.mjs'

export const LSTART_TTL_MS = 30_000 // a reused pid is believed to be the old process for at most this long

export function cachedProbes(deps = realDeps, { ttlMs = LSTART_TTL_MS, now = Date.now } = {}) {
  const starts = new Map() // pid -> { at, lstart }
  return {
    kill(pid) {
      const alive = deps.kill(pid)
      if (!alive) starts.delete(pid) // the next process with this pid is another one
      return alive
    },
    lstart(pid) {
      const hit = starts.get(pid)
      if (hit && now() - hit.at < ttlMs) return hit.lstart
      if (starts.size > 500) starts.clear()
      const lstart = deps.lstart(pid)
      starts.set(pid, { at: now(), lstart })
      return lstart
    },
  }
}
