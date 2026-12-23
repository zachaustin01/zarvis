// doctor: the optional programs Zarvis can use. Read-only; never echoes secrets.
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'

export async function defaultWhich(cmd, pathEnv = process.env.PATH || '') {
  const dirs = String(pathEnv || '').split(path.delimiter).filter(Boolean)
  const exts = process.platform === 'win32' ? ['', '.exe', '.cmd', '.bat'] : ['']
  for (const dir of dirs) {
    for (const ext of exts) {
      const full = path.join(dir, `${cmd}${ext}`)
      try {
        const st = await fsp.stat(full)
        if (!st.isFile()) continue
        await fsp.access(full, process.platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK)
        return full
      } catch {
        /* try next */
      }
    }
  }
  return null
}

export async function toolChecks({ which, pathEnv }) {
  const checks = []
  for (const [cmd, requiredFor] of [
    ['git', 'worktree and branch detection'],
    ['gh', 'GitHub PR links (optional)'],
    ['glab', 'GitLab MR links (optional)'],
  ]) {
    const found = await which(cmd, pathEnv)
    checks.push({
      id: `tool-${cmd}`,
      label: cmd,
      status: found ? 'ok' : cmd === 'git' ? 'warn' : 'info',
      detail: found ? `found on PATH (${found})` : `not found on PATH (${requiredFor})`,
    })
  }

  return checks
}
