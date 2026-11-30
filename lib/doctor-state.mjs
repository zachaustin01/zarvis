// Safe state.json / lock / role-cleanup helpers for lib/doctor.mjs.
import fsp from 'node:fs/promises'
import { withState } from './state.mjs'

export async function readStateStrictSafe(file) {
  let text
  try {
    text = await fsp.readFile(file, 'utf8')
  } catch (err) {
    if (err.code === 'ENOENT') return { exists: false, data: null, error: null }
    return { exists: true, data: null, error: err.message }
  }
  try {
    const data = JSON.parse(text)
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return { exists: true, data: null, error: 'state.json root must be an object' }
    }
    return { exists: true, data, error: null }
  } catch (err) {
    return { exists: true, data: null, error: err.message }
  }
}

export async function stateLockStatus(lockFile, now, isPidAlive, staleMs = 10_000) {
  let st
  try {
    st = await fsp.stat(lockFile)
  } catch (err) {
    if (err.code === 'ENOENT') return { exists: false }
    return { exists: true, owner: null, deadPid: false, stale: false, ageMs: 0 }
  }
  const raw = await fsp.readFile(lockFile, 'utf8').catch(() => '')
  const owner = Number.parseInt(raw, 10)
  const validOwner = Number.isInteger(owner) && owner > 0
  const deadPid = validOwner && owner !== process.pid && !isPidAlive(owner)
  const ageMs = Math.max(0, now - st.mtimeMs)
  const stale = ageMs > staleMs
  return { exists: true, owner: validOwner ? owner : null, deadPid, stale, ageMs }
}

export async function cleanGhostInterfaceRole(stateFile, sessionId) {
  return withState((state) => {
    if (state.roles?.[sessionId]?.role === 'interface') {
      delete state.roles[sessionId]
    }
  }, stateFile)
}
