// doctor: the Node version, the loopback server and the health of ZARVIS_HOME and state.json.
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import http from 'node:http'
import path from 'node:path'
import { readStateStrictSafe, stateLockStatus } from './doctor-state.mjs'
import { agoShort } from './doctor-shared.mjs'

const LOCK_STALE_MS = 10_000

export function checkNodeVersion(version = process.versions.node) {
  const m = /^(\d+)\.(\d+)/.exec(String(version || ''))
  if (!m) return { ok: false, version: String(version || 'unknown') }
  const major = Number(m[1])
  const minor = Number(m[2])
  return { ok: major > 22 || (major === 22 && minor >= 13), version: String(version) }
}

export function defaultProbeServer(port = 5274, timeoutMs = 1000) {
  return new Promise((resolve) => {
    const req = http.get(
      { host: '127.0.0.1', port, path: '/api/version', timeout: timeoutMs },
      (res) => {
        let body = ''
        res.setEncoding('utf8')
        res.on('data', (chunk) => {
          if (body.length < 4096) body += chunk
        })
        res.on('end', () => {
          let version = ''
          try {
            const parsed = JSON.parse(body)
            if (typeof parsed?.version === 'string') version = parsed.version
          } catch {
            /* ignore non-JSON */
          }
          resolve({ running: res.statusCode >= 200 && res.statusCode < 500, status: res.statusCode, version })
        })
      },
    )
    req.on('timeout', () => {
      req.destroy()
      resolve({ running: false, error: 'timeout' })
    })
    req.on('error', (err) => {
      resolve({ running: false, error: err.code || err.message })
    })
  })
}

export async function environmentChecks({ opts, now, fix, dryRun, zarvisHome, port, probeServer, isPidAlive, fixActions }) {
  const envChecks = []
  const nodeCheck = checkNodeVersion(opts.nodeVersion ?? process.versions.node)
  envChecks.push({
    id: 'node-version',
    label: 'Node.js version',
    status: nodeCheck.ok ? 'ok' : 'fail',
    detail: nodeCheck.ok ? `v${nodeCheck.version} (>= 22.13)` : `v${nodeCheck.version} is below required >= 22.13`,
    ...(nodeCheck.ok ? {} : { fix: 'Install Node.js >= 22.13' }),
  })

  const srv = await probeServer(port, 1000)
  envChecks.push({
    id: 'server-probe',
    label: 'Loopback server',
    status: srv.running ? 'ok' : 'warn',
    detail: srv.running
      ? `running on 127.0.0.1:${port}${srv.version ? ` (version ${srv.version})` : ''}`
      : `stopped on 127.0.0.1:${port} (CLI tools still work)`,
    ...(srv.running ? {} : { fix: 'npm start' }),
  })

  let homeWritable = false
  try {
    const st = await fsp.stat(zarvisHome)
    if (!st.isDirectory()) {
      envChecks.push({ id: 'zarvis-home', label: 'ZARVIS_HOME', status: 'fail', detail: `${zarvisHome} is not a directory` })
    } else {
      await fsp.access(zarvisHome, fs.constants.R_OK | fs.constants.W_OK)
      homeWritable = true
      envChecks.push({ id: 'zarvis-home', label: 'ZARVIS_HOME', status: 'ok', detail: `${zarvisHome} exists and is writable` })
    }
  } catch (err) {
    if (err.code === 'ENOENT') {
      envChecks.push({
        id: 'zarvis-home',
        label: 'ZARVIS_HOME',
        status: 'warn',
        detail: `${zarvisHome} does not exist yet`,
        fix: `mkdir -p ${zarvisHome}`,
      })
    } else {
      envChecks.push({
        id: 'zarvis-home',
        label: 'ZARVIS_HOME',
        status: 'fail',
        detail: `${zarvisHome} is not writable (${err.code || err.message})`,
      })
    }
  }

  const stateFile = path.join(zarvisHome, 'state.json')
  const stateRes = await readStateStrictSafe(stateFile)
  if (!stateRes.exists) {
    envChecks.push({ id: 'state-json', label: 'state.json', status: 'ok', detail: 'not present yet (empty state)' })
  } else if (stateRes.error) {
    envChecks.push({
      id: 'state-json',
      label: 'state.json',
      status: 'fail',
      detail: `${stateFile} is invalid: ${stateRes.error}`,
      fix: `Fix or remove ${stateFile} by hand`,
    })
  } else {
    envChecks.push({ id: 'state-json', label: 'state.json', status: 'ok', detail: `${stateFile} parses cleanly` })
  }

  const lockFile = path.join(zarvisHome, 'state.json.lock')
  const lockInfo = await stateLockStatus(lockFile, now, isPidAlive, LOCK_STALE_MS)
  if (!lockInfo.exists) {
    envChecks.push({ id: 'state-lock', label: 'state.json.lock', status: 'ok', detail: 'no lock file present' })
  } else if (lockInfo.deadPid || lockInfo.stale) {
    const reason = lockInfo.deadPid ? `dead PID ${lockInfo.owner}` : `stale (${agoShort(lockInfo.ageMs)} old)`
    if (fix && lockInfo.deadPid) {
      if (!dryRun) await fsp.rm(lockFile, { force: true })
      fixActions.push({
        kind: 'stale-lock',
        target: lockFile,
        applied: !dryRun,
        detail: `${dryRun ? 'Would remove' : 'Removed'} state.json.lock owned by ${reason}`,
      })
      envChecks.push({
        id: 'state-lock',
        label: 'state.json.lock',
        status: dryRun ? 'warn' : 'ok',
        detail: dryRun ? `held by ${reason} (would remove)` : `removed lock owned by ${reason}`,
        ...(dryRun ? { fix: 'npm run doctor -- --fix' } : {}),
      })
    } else {
      envChecks.push({
        id: 'state-lock',
        label: 'state.json.lock',
        status: 'warn',
        detail: `stale lock present (${reason})`,
        ...(lockInfo.deadPid ? { fix: 'npm run doctor -- --fix' } : {}),
      })
    }
  } else {
    envChecks.push({
      id: 'state-lock',
      label: 'state.json.lock',
      status: 'info',
      detail: `held by live PID ${lockInfo.owner}`,
    })
  }

  return { checks: envChecks, homeWritable, stateRes, stateFile }
}
