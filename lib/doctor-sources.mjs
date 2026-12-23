// doctor: the session and transcript folders Zarvis reads, and whether the hooks are actually firing.
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { readMarkers, hookStatus } from './markers.mjs'
import { claudeHookFiring, CLAUDE_ACTIVE_MS } from './hook-firing.mjs'
import { agoShort } from './doctor-shared.mjs'

async function checkDirReadable(dir) {
  try {
    const st = await fsp.stat(dir)
    if (!st.isDirectory()) return { status: 'fail', detail: `${dir} is not a directory` }
    await fsp.access(dir, fs.constants.R_OK)
    await fsp.readdir(dir)
    return { status: 'ok', detail: `${dir} is readable` }
  } catch (err) {
    if (err.code === 'ENOENT') return { status: 'skipped', detail: `${dir} not present (not-installed)` }
    return { status: 'fail', detail: `${dir} is not readable (${err.code || err.message})` }
  }
}

export async function sourceChecks({ now, zarvisHome, desktopSessionsDir, cliProjectsDir, antigravityBrainRoots, antigravitySidecarsDir }) {
  const checks = []
  const desktopCheck = await checkDirReadable(desktopSessionsDir)
  checks.push({ id: 'source-desktop', label: 'Claude Desktop sessions', ...desktopCheck })

  const cliCheck = await checkDirReadable(cliProjectsDir)
  checks.push({ id: 'source-cli', label: 'Claude CLI projects', ...cliCheck })

  const agyBrainResults = await Promise.all(antigravityBrainRoots.map(checkDirReadable))
  const readableBrains = antigravityBrainRoots.filter((_, i) => agyBrainResults[i].status === 'ok')
  const failedBrains = agyBrainResults.filter((r) => r.status === 'fail')
  if (failedBrains.length > 0 && readableBrains.length === 0) {
    checks.push({ id: 'source-agy-brain', label: 'Antigravity brain/', status: 'fail', detail: failedBrains.map((f) => f.detail).join('; ') })
  } else if (readableBrains.length > 0) {
    checks.push({ id: 'source-agy-brain', label: 'Antigravity brain/', status: 'ok', detail: `readable: ${readableBrains.join(', ')}` })
  } else {
    checks.push({ id: 'source-agy-brain', label: 'Antigravity brain/', status: 'skipped', detail: 'not-installed (no brain/ directory found)' })
  }

  const sidecarsCheck = await checkDirReadable(antigravitySidecarsDir)
  checks.push({ id: 'source-agy-sidecars', label: 'Antigravity sidecars/', ...sidecarsCheck })

  const [blockedMarkers, workingMarkers] = await Promise.all([
    readMarkers(path.join(zarvisHome, 'blocked')),
    readMarkers(path.join(zarvisHome, 'working')),
  ])
  // Per runtime: one runtime's fresh signals must not hide the other's silence.
  const allMarkers = [...blockedMarkers, ...workingMarkers]
  for (const [runtime, label] of [['claude', 'Claude Code'], ['antigravity', 'Antigravity']]) {
    const id = `hook-activity-${runtime}`
    const hs = hookStatus(allMarkers.filter((m) => (m.runtime || 'claude') === runtime), now)
    if (hs.status === 'live') {
      checks.push({ id, label: `${label} hook activity`, status: 'ok', detail: `live (last signal ${agoShort(now - hs.lastAt)} ago)` })
    } else if (hs.status === 'stale') {
      checks.push({ id, label: `${label} hook activity`, status: 'info', detail: `quiet (last signal ${agoShort(now - hs.lastAt)} ago)` })
    } else {
      checks.push({ id, label: `${label} hook activity`, status: 'info', detail: 'absent (no active blocked/working markers)' })
    }
  }
  // Configured is not firing: Claude transcripts being written with no Claude hook signal means Claude Code is not
  // running the hooks (a managed policy, a stale install). Sessions that ended clear their markers, so only flag
  // a session whose transcript moved in the last few minutes, and only when no Claude signal arrived for a while.
  const firing = await claudeHookFiring({ projectsDir: cliProjectsDir, markers: allMarkers, now })
  const { claudeLast, active } = firing
  const silent = firing.unmarked
  if (firing.silent) {
    checks.push({
      id: 'hook-firing-claude',
      label: 'Claude Code hooks firing',
      status: 'warn',
      detail: `${silent.length} Claude session${silent.length > 1 ? 's' : ''} wrote a transcript in the last ${agoShort(CLAUDE_ACTIVE_MS)} but no Claude hook signal arrived in ${claudeLast ? agoShort(now - claudeLast) : 'any marker'}: the hooks are configured but not running`,
      fix: 'Restart Claude Code sessions; if it persists, a managed policy may block settings.json hooks: npm run setup -- --mode plugin --write-env',
    })
  } else if (active.length) {
    checks.push({ id: 'hook-firing-claude', label: 'Claude Code hooks firing', status: 'ok', detail: `${active.length - silent.length} of ${active.length} recently active Claude session${active.length > 1 ? 's' : ''} have a hook signal` })
  }

  return { checks, markers: allMarkers }
}
