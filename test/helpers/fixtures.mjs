// Session records and CLI runs, as most test files need them.

/** A session id made of one repeated digit: id(1) is 11111111-0000-…. */
export const id = (n) => `${String(n).repeat(8)}-0000-4000-8000-000000000000`

/** A desktop session record; `extra` adds or overrides fields. */
export const rec = (n, extra = {}) => ({ sessionId: `local_${id(n)}`, cliSessionId: id(n), title: `S${n}`, cwd: `/r/${n}`, ...extra })

/** `rec` for a session in a project folder, on a branch, active a minute before `now`. */
export const workRec = (now) => (n, extra = {}) => rec(n, { title: `Title ${n}`, cwd: `/work/proj${n}`, branch: `br${n}`, lastActivityAt: now - 60_000, ...extra })

/** Run a CLI entry point (`runRoster`, `runLink`, …) and collect what it prints. */
export async function cli(run, argv, opts) {
  const out = []
  const err = []
  const code = await run(argv, { log: (l) => out.push(l), err: (l) => err.push(l), ...opts })
  return { code, out, err }
}
