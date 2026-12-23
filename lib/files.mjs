// Where Zarvis keeps its files and how they are read and written. Hooks import this on every tool call,
// so it stays tiny and depends on nothing else here.
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

export const TAIL_BYTES = 256 * 1024
export const HEAD_BYTES = 32 * 1024

/** Session and agent ids become file names, so they must be plain ids. */
export const SAFE_ID = /^[A-Za-z0-9_-]{8,80}$/
export const isSafeId = (id) => typeof id === 'string' && SAFE_ID.test(id)

/** `~/.zarvis`, or ZARVIS_HOME. Read on each call, so tests can point it elsewhere. */
export const zarvisHome = (env = process.env) => env.ZARVIS_HOME || path.join(os.homedir(), '.zarvis')

/** Whether a process with this pid is running (EPERM: it is, under another user). */
export function pidAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return e.code === 'EPERM'
  }
}

/** A scratch name beside `file`, unique to this process and call. */
export const tmpName = (file) => `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`

/** Replace `file` with `text` in one rename, so a reader sees the old content or the new, never half of it. */
export async function writeAtomic(file, text) {
  await fsp.mkdir(path.dirname(file), { recursive: true })
  const tmp = tmpName(file)
  await fsp.writeFile(tmp, text)
  await fsp.rename(tmp, file)
}

/** writeAtomic for the hot synchronous paths. */
export function writeAtomicSync(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = tmpName(file)
  fs.writeFileSync(tmp, text)
  fs.renameSync(tmp, file)
}

/**
 * Create `file` holding `text` unless it exists: true when this call made it. The text is written aside and linked
 * into place (exclusive, like `wx`), so a process killed mid-write leaves no half file that would count as made.
 */
export function createAtomicSync(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = tmpName(file)
  try {
    fs.writeFileSync(tmp, text)
    fs.linkSync(tmp, file)
    return true
  } catch (e) {
    if (e.code === 'EEXIST') return false
    throw e
  } finally {
    fs.rmSync(tmp, { force: true })
  }
}

/** The parsed JSON file, or null when it is missing or malformed. */
export async function readJson(file) {
  try {
    return JSON.parse(await fsp.readFile(file, 'utf8'))
  } catch {
    return null
  }
}

export function readJsonSync(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

/** A default-on setting: off when the environment variable is "0" or state.json has `key: false`. */
export const settingOn = (home, key, envValue) => String(envValue ?? '').trim() !== '0' && readJsonSync(path.join(home, 'state.json'))?.[key] !== false

/** Up to `maxBytes` from the end of a file as UTF-8. Throws when it cannot be read. */
export async function readTail(file, maxBytes = TAIL_BYTES) {
  const fh = await fsp.open(file, 'r')
  try {
    const { size } = await fh.stat()
    const len = Math.min(size, maxBytes)
    const buf = Buffer.alloc(len)
    await fh.read(buf, 0, len, size - len)
    return buf.toString('utf8')
  } finally {
    await fh.close()
  }
}

/** Up to `maxBytes` from the start of a file as UTF-8. Throws when it cannot be read. */
export async function readHead(file, maxBytes = HEAD_BYTES) {
  const fh = await fsp.open(file, 'r')
  try {
    const buf = Buffer.alloc(maxBytes)
    const { bytesRead } = await fh.read(buf, 0, maxBytes, 0)
    return buf.toString('utf8', 0, bytesRead)
  } finally {
    await fh.close()
  }
}
