// Shared writing rules for the small JSON files under ~/.zarvis that several processes change (the server, the
// hooks, the CLIs): take `<file>.lock` around the whole read-modify-write, replace the file with an atomic rename, and
// never treat a corrupt file as empty when about to write over it.
import fsp from 'node:fs/promises'
import path from 'node:path'

const LOCK_STALE_MS = 10_000
const LOCK_TIMEOUT_MS = 15_000
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const pidAlive = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return e.code === 'EPERM'
  }
}

/** Whether `lock` was left behind: its owner is gone, or it is stale. */
async function abandoned(lock) {
  const read = () => fsp.readFile(lock, 'utf8').catch(() => null)
  const token = await read()
  const st = await fsp.stat(lock).catch(() => null)
  if (token === null || !st) return false // released meanwhile
  const owner = Number.parseInt(token, 10)
  const dead = Number.isInteger(owner) && owner !== process.pid && !pidAlive(owner)
  if (!dead && Date.now() - st.mtimeMs <= LOCK_STALE_MS) return false
  // Look again: a short-lived holder may have released and exited since the read, and this be the next one's lock.
  return (await read()) === token
}

/** Remove an abandoned lock. Breakers take turns, so none removes the lock taken after another broke the old one. */
async function breakLock(lock) {
  const turn = `${lock}.break`
  try {
    await fsp.writeFile(turn, '', { flag: 'wx' })
  } catch (e) {
    if (e.code !== 'EEXIST') throw e
    const st = await fsp.stat(turn).catch(() => null)
    if (st && Date.now() - st.mtimeMs > LOCK_STALE_MS) await fsp.rm(turn, { force: true }) // its breaker died
    return
  }
  try {
    if (await abandoned(lock)) await fsp.rm(lock, { force: true })
  } finally {
    await fsp.rm(turn, { force: true })
  }
}

/** Take `lock` (an exclusive create), waiting for the holder; break one that was left behind. */
async function acquire(lock) {
  const token = `${process.pid}.${Math.random().toString(36).slice(2)}`
  const start = Date.now()
  for (;;) {
    try {
      const h = await fsp.open(lock, 'wx')
      await h.writeFile(token)
      await h.close()
      return token
    } catch (e) {
      if (e.code !== 'EEXIST') throw e
    }
    if (await abandoned(lock)) await breakLock(lock)
    if (Date.now() - start > LOCK_TIMEOUT_MS) throw new Error(`timed out waiting for the lock on ${lock}`)
    await sleep(5 + Math.random() * 25)
  }
}

async function release(lock, token) {
  if ((await fsp.readFile(lock, 'utf8').catch(() => '')) === token) await fsp.rm(lock, { force: true })
}

/** Run `fn` while holding the cross-process lock on `file` (creating its folder). Not re-entrant. */
export async function withLock(file, fn) {
  await fsp.mkdir(path.dirname(file), { recursive: true })
  const lock = `${file}.lock`
  const token = await acquire(lock)
  try {
    return await fn()
  } finally {
    await release(lock, token).catch(() => {})
  }
}

/** Replace `file` with `text` in one rename, so a reader sees the old content or the new, never half of it. */
export async function writeAtomic(file, text) {
  await fsp.mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
  await fsp.writeFile(tmp, text)
  await fsp.rename(tmp, file)
}

/**
 * For writers: the parsed file, or undefined when there is none. Throws if it exists but is not valid JSON after a
 * few short retries. (Writes are atomic renames, so a torn read should clear at once; a file that stays garbage is
 * real, and the caller must not overwrite it.)
 */
export async function readJsonStrict(file) {
  for (let i = 0; ; i++) {
    let text
    try {
      text = await fsp.readFile(file, 'utf8')
    } catch (e) {
      if (e.code === 'ENOENT') return undefined
      throw e
    }
    try {
      return JSON.parse(text)
    } catch {
      if (i >= 4) throw Object.assign(new Error(`${file} is not valid JSON; not overwriting it, fix or remove it by hand`), { status: 500 })
      await sleep(25)
    }
  }
}
