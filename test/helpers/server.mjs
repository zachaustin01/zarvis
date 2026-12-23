// The one way tests start server.mjs: a throwaway HOME, no background scans, and a port the OS picks.
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpDir } from './tmp.mjs'

const SERVER = fileURLToPath(new URL('../../server.mjs', import.meta.url))

// Anything here points the server at a real directory or changes how it behaves, so none of it is inherited.
const INHERITED = /^(ZARVIS_|ANTIGRAVITY_|CLAUDE_|GEMINI_|XDG_|APPDATA$|LOCALAPPDATA$)/

/**
 * Start a server and wait until it listens. `env` adds to (or overrides) the sandbox defaults.
 * Returns { base, port, stop }; `stop` kills the server and removes the temp HOME.
 * `onStderr` receives what it logs instead of the test's own stderr.
 */
export async function startServer(env = {}, { onStderr } = {}) {
  const userHome = tmpDir('zarvis-server-home-')
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !INHERITED.test(k)))
  const proc = spawn(process.execPath, [SERVER], {
    env: {
      ...clean,
      HOME: userHome,
      USERPROFILE: userHome,
      ZARVIS_HOME: path.join(userHome, '.zarvis'),
      ZARVIS_DESKTOP_SESSIONS: path.join(userHome, 'desktop'),
      ZARVIS_PORT: '0',
      ZARVIS_DRY_OPEN: '1',
      ZARVIS_COSTS_WARM: '0',
      ZARVIS_SCM_POLL: '0',
      ...env,
    },
    stdio: ['ignore', 'pipe', onStderr ? 'pipe' : 'inherit'],
  })
  if (onStderr) proc.stderr.on('data', (d) => onStderr(String(d)))
  const exited = new Promise((resolve) => proc.once('exit', resolve))
  const stop = async () => {
    proc.kill()
    await exited
    fs.rmSync(userHome, { recursive: true, force: true })
  }
  let timer
  try {
    const port = await new Promise((resolve, reject) => {
      let out = ''
      proc.stdout.on('data', (d) => {
        out += d
        const m = /Zarvis → http:\/\/127\.0\.0\.1:(\d+)/.exec(out)
        if (m) resolve(Number(m[1]))
      })
      proc.once('error', reject)
      exited.then((code) => reject(new Error(`server exited (${code})`)))
      timer = setTimeout(() => reject(new Error('server did not start')), 20_000)
    })
    return { base: `http://127.0.0.1:${port}`, port, stop }
  } catch (err) {
    await stop()
    throw err
  } finally {
    clearTimeout(timer)
  }
}
