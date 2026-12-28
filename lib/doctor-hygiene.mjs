// doctor: stale or orphaned entries under ZARVIS_HOME (what --fix may clean), and settings worth adding to.
import fsp from 'node:fs/promises'
import path from 'node:path'
import { cleanGhostInterfaceRole } from './doctor-state.mjs'
import { withState } from './state.mjs'
import { claimsDir, readClaims, holderLive, STALE_MS, realDeps } from './claims.mjs'
import { ROLES } from './roles.mjs'
import { isGhostInterface } from './roster.mjs'
import { UUID, scanDesktopRecords } from './sessions.mjs'
import { createUsageScanner, E } from './usage.mjs'
import { loadPricing, priceFor, baseModelId } from './pricing.mjs'
import { readAllLinks } from './links.mjs'
import { parseScmUrl, allowedHosts } from './scm.mjs'
import { readJobs, jobScheduleRuns, pruneAutoJobs } from './schedule.mjs'
import { dqEscape } from './shell.mjs'
import { worktreeCheck } from './doctor-worktrees.mjs'

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000

/**
 * Why the session scan may be incomplete, or ''. The scans skip what they cannot list, so without this a missing or
 * unreadable desktop dir would make every parked/done entry look orphaned.
 */
async function sessionScanGap(desktopDir, brainRoots) {
  const walk = async (dir, depth) => {
    const entries = await fsp.readdir(dir, { withFileTypes: true })
    if (depth) for (const e of entries) if (e.isDirectory()) await walk(path.join(dir, e.name), depth - 1)
  }
  try {
    await walk(desktopDir, 2) // account/org/records
    for (const root of brainRoots) {
      await walk(root, 0).catch((err) => {
        if (err.code !== 'ENOENT') throw err // no brain/ only means Antigravity is not installed
      })
    }
    return ''
  } catch (err) {
    return `${err.path || desktopDir} ${err.code === 'ENOENT' ? 'is missing' : `cannot be read (${err.code || err.message})`}`
  }
}

async function scanAgyTranscriptIds(brainRoots) {
  const sessions = new Map()
  for (const root of brainRoots) {
    let entries
    try {
      entries = await fsp.readdir(root, { withFileTypes: true })
    } catch {
      continue
    }
    for (const e of entries) {
      if (!e.isDirectory() || !UUID.test(e.name)) continue
      const tr = path.join(root, e.name, '.system_generated', 'logs', 'transcript.jsonl')
      try {
        const st = await fsp.stat(tr)
        if (st.isFile() && !sessions.has(e.name)) {
          sessions.set(e.name, { sessionId: e.name, lastActivityAt: st.mtimeMs, transcriptPath: tr })
        }
      } catch {
        /* no transcript */
      }
    }
  }
  return sessions
}

async function readRoleTagsFromDir(rolesDir) {
  let names = []
  try {
    names = await fsp.readdir(rolesDir)
  } catch {
    return []
  }
  const out = []
  for (const n of names) {
    if (!n.endsWith('.json')) continue
    try {
      const t = JSON.parse(await fsp.readFile(path.join(rolesDir, n), 'utf8'))
      if (ROLES.includes(t?.role) && `${t.sessionId}.json` === n) {
        out.push({ ...t, file: path.join(rolesDir, n) })
      }
    } catch {
      /* ignore malformed */
    }
  }
  return out
}

export async function hygieneChecks({ opts, now, fix, dryRun, pruneOrphans, zarvisHome, env, isPidAlive, desktopSessionsDir, cliProjectsDir, antigravityBrainRoots, fixActions, homeWritable, stateRes, stateFile, markers }) {
  const checks = []
  const claims = readClaims(zarvisHome)
  const claimDeps = { kill: isPidAlive, lstart: opts.holderLiveDeps?.lstart ?? realDeps.lstart }
  const deadClaims = []
  const staleClaims = []
  for (const entry of claims) {
    const stale = now - entry.claim.holder.lastWrite > STALE_MS
    const pidDead = Boolean(entry.claim.holder.pid && !claimDeps.kill(entry.claim.holder.pid))
    if (pidDead) deadClaims.push(entry)
    else if (stale || !holderLive(entry.claim, now, claimDeps, { verifyStart: false })) staleClaims.push(entry)
  }
  if (deadClaims.length || staleClaims.length) {
    if (fix && deadClaims.length) {
      for (const entry of deadClaims) {
        const file = path.join(claimsDir(zarvisHome), `${entry.id}.json`)
        if (!dryRun) await fsp.rm(file, { force: true })
        fixActions.push({
          kind: 'dead-claim',
          target: file,
          applied: !dryRun,
          detail: `${dryRun ? 'Would prune' : 'Pruned'} dead-PID claim for ${entry.claim.root} (PID ${entry.claim.holder.pid})`,
        })
      }
    }
    const remainingDead = fix && !dryRun ? 0 : deadClaims.length
    if (remainingDead === 0 && staleClaims.length === 0) {
      checks.push({
        id: 'hygiene-claims',
        label: 'Checkout claims',
        status: 'ok',
        detail: `pruned ${deadClaims.length} dead-PID claim(s); ${claims.length - deadClaims.length} remaining`,
      })
    } else {
      const parts = []
      if (remainingDead) parts.push(`${remainingDead} dead-PID`)
      if (staleClaims.length) parts.push(`${staleClaims.length} stale (>8h)`)
      const offending = [...(remainingDead ? deadClaims : []), ...staleClaims]
      const preview = offending.slice(0, 3).map((e) => e.claim.root)
      const extra = offending.length > 3 ? ` (+${offending.length - 3} more)` : ''
      const fixParts = []
      if (remainingDead) fixParts.push('npm run doctor -- --fix')
      if (staleClaims.length) {
        const s0 = staleClaims[0].claim
        fixParts.push(`npm run claims -- release --root "${dqEscape(s0.root)}" --by ${s0.holder?.sessionId || '<sessionId>'}`)
      }
      checks.push({
        id: 'hygiene-claims',
        label: 'Checkout claims',
        status: 'warn',
        detail: `${parts.join(', ')} claim(s) out of ${claims.length}: ${preview.join(', ')}${extra}`,
        items: offending.map((e) => ({
          id: e.id,
          root: e.claim.root,
          sessionId: e.claim.holder?.sessionId || '',
          lastWrite: e.claim.holder?.lastWrite || 0,
        })),
        fix: fixParts.join('; '),
      })
    }
  } else {
    checks.push({ id: 'hygiene-claims', label: 'Checkout claims', status: 'ok', detail: `${claims.length} claim(s), none dead or stale` })
  }

  // Load desktop records & Antigravity transcripts once for ghost-interface and parked/done checks
  // An unreadable folder is reported by the source checks and by sessionScanGap; doctor itself carries on.
  const { records: desktopRecords, deleted: deletedRecords } = await scanDesktopRecords(desktopSessionsDir).catch(() => ({ records: [], deleted: new Set() }))
  const agySessions = await scanAgyTranscriptIds(antigravityBrainRoots)
  const desktopByCli = new Map()
  const knownSessionIds = new Set()
  for (const r of desktopRecords) {
    if (r.cliSessionId) {
      desktopByCli.set(r.cliSessionId, r)
      knownSessionIds.add(r.cliSessionId)
    }
    if (r.sessionId) knownSessionIds.add(r.sessionId)
  }
  for (const id of agySessions.keys()) knownSessionIds.add(id)

  const markerBySid = new Map()
  for (const m of markers) markerBySid.set(m.sessionId, m)

  const stateData = stateRes.data || { overlays: {}, roles: {}, parked: {}, done: {} }
  const rolesDir = path.join(zarvisHome, 'roles')
  const roleTags = await readRoleTagsFromDir(rolesDir)
  const roleMap = new Map()
  for (const t of roleTags) roleMap.set(t.sessionId, { role: t.role, source: 'file', file: t.file })
  for (const [sid, r] of Object.entries(stateData.roles || {})) {
    const prev = roleMap.get(sid)
    roleMap.set(sid, { role: r?.role, source: prev ? 'both' : 'state', file: prev?.file || '' })
  }

  const ghostInterfaces = []
  for (const [sid, info] of roleMap.entries()) {
    if (info.role !== 'interface') continue
    const rec = desktopByCli.get(sid)
    const agy = agySessions.get(sid)
    const mk = markerBySid.get(sid)
    const candidate = {
      sessionId: sid,
      overlay: stateData.overlays?.[sid]?.name || '',
      title: rec?.title || '',
      desktopSessionId: rec?.sessionId || '',
      state: mk ? mk.state : 'unknown',
      lastActivityAt: rec?.lastActivityAt || agy?.lastActivityAt || 0,
      since: mk?.at || mk?.seen || 0,
    }
    if (isGhostInterface(candidate)) {
      ghostInterfaces.push({ sessionId: sid, ...info })
    }
  }

  if (ghostInterfaces.length > 0) {
    if (fix) {
      for (const g of ghostInterfaces) {
        if (g.file) {
          if (!dryRun) await fsp.rm(g.file, { force: true })
          fixActions.push({
            kind: 'ghost-interface',
            target: g.file,
            applied: !dryRun,
            detail: `${dryRun ? 'Would remove' : 'Removed'} ghost interface role file for ${g.sessionId}`,
          })
        }
        if ((g.source === 'state' || g.source === 'both') && !stateRes.error) {
          if (!dryRun && homeWritable) await cleanGhostInterfaceRole(stateFile, g.sessionId)
          fixActions.push({
            kind: 'ghost-interface',
            target: `${stateFile}#roles.${g.sessionId}`,
            applied: !dryRun && homeWritable,
            detail: `${dryRun ? 'Would clear' : 'Cleared'} ghost interface role in state.json for ${g.sessionId}`,
          })
        }
      }
    }
    const fixedAll = fix && !dryRun
    checks.push({
      id: 'hygiene-ghost-interface',
      label: 'Ghost interface tags',
      status: fixedAll ? 'ok' : 'warn',
      detail: fixedAll
        ? `cleared ${ghostInterfaces.length} ghost untitled zero-activity interface tag(s)`
        : `${ghostInterfaces.length} ghost untitled zero-activity interface tag(s): ${ghostInterfaces.map((g) => g.sessionId).join(', ')}`,
      ...(fixedAll ? {} : { fix: 'npm run doctor -- --fix' }),
    })
  } else {
    checks.push({ id: 'hygiene-ghost-interface', label: 'Ghost interface tags', status: 'ok', detail: 'no ghost interface role tags found' })
  }

  const missingParked = Object.keys(stateData.parked || {}).filter((id) => !knownSessionIds.has(id))
  const missingDone = Object.keys(stateData.done || {}).filter((id) => !knownSessionIds.has(id))
  const missingTotal = missingParked.length + missingDone.length
  const scanGap = missingTotal > 0 ? await sessionScanGap(desktopSessionsDir, antigravityBrainRoots) : ''
  if (scanGap) {
    checks.push({
      id: 'hygiene-missing-sessions',
      label: 'Parked/done session references',
      status: 'warn',
      detail: `cannot tell which sessions are gone because ${scanGap}; kept ${Object.keys(stateData.parked || {}).length} parked and ${Object.keys(stateData.done || {}).length} done entry/entries`,
    })
  } else if (missingTotal > 0) {
    if (fix && pruneOrphans) {
      if (!dryRun && homeWritable) {
        await withState((s) => {
          for (const id of missingParked) delete s.parked[id]
          for (const id of missingDone) delete s.done[id]
        }, stateFile)
      }
      for (const id of missingParked) {
        fixActions.push({
          kind: 'orphaned-parked',
          target: `${stateFile}#parked.${id}`,
          applied: !dryRun && homeWritable,
          detail: `${dryRun ? 'Would prune' : 'Pruned'} orphaned parked entry ${id}`,
        })
      }
      for (const id of missingDone) {
        fixActions.push({
          kind: 'orphaned-done',
          target: `${stateFile}#done.${id}`,
          applied: !dryRun && homeWritable,
          detail: `${dryRun ? 'Would prune' : 'Pruned'} orphaned done entry ${id}`,
        })
      }
    }
    const fixedOrphans = fix && pruneOrphans && !dryRun && homeWritable
    const missingIds = [...missingParked, ...missingDone]
    const preview = missingIds.slice(0, 3).join(', ') + (missingIds.length > 3 ? ` (+${missingIds.length - 3} more)` : '')
    checks.push({
      id: 'hygiene-missing-sessions',
      label: 'Parked/done session references',
      status: fixedOrphans ? 'ok' : 'warn',
      detail: fixedOrphans
        ? `pruned ${missingParked.length} parked and ${missingDone.length} done orphaned entry/entries`
        : `${missingParked.length} parked and ${missingDone.length} done entry/entries reference missing sessions: ${preview}`,
      ...(fixedOrphans ? {} : { items: { parked: missingParked, done: missingDone }, fix: 'npm run doctor -- --fix --prune-orphans' }),
    })
  } else {
    checks.push({
      id: 'hygiene-missing-sessions',
      label: 'Parked/done session references',
      status: 'ok',
      detail: 'all parked/done entries match known sessions',
    })
  }

  // Expired or legacy pre-fix date-pinned auto-schedules (>300d wrapped)
  const jobs = await readJobs(zarvisHome)
  const isStaleAutoJob = (j) => {
    if (!j || j.source === 'manual') return false
    const info = jobScheduleRuns(j, { now })
    if (info.expired) return true
    if (j.source === 'antigravity' && !j.expiresAt && !j.maxIterations) {
      const parts = String(j.cron || '').trim().split(/\s+/)
      const datePinned = parts.length === 5 && parts[2] !== '*' && parts[3] !== '*'
      if (datePinned && info.next && info.next - now > 300 * 24 * 3600000) return true
    }
    return false
  }
  const staleJobs = jobs.filter(isStaleAutoJob)
  if (staleJobs.length > 0) {
    if (fix) {
      const staleNames = new Set(staleJobs.map((j) => j.name.toLowerCase()))
      if (!dryRun && homeWritable) {
        await pruneAutoJobs(zarvisHome, (j) => staleNames.has(j.name.toLowerCase()))
      }
      for (const j of staleJobs) {
        fixActions.push({
          kind: 'stale-schedule',
          target: `${path.join(zarvisHome, 'schedules.json')}#${j.name}`,
          applied: !dryRun && homeWritable,
          detail: `${dryRun ? 'Would prune' : 'Pruned'} stale auto-schedule "${j.name}" (${j.source})`,
        })
      }
    }
    const fixedSchedules = fix && !dryRun && homeWritable
    const preview = staleJobs.slice(0, 3).map((j) => j.name).join(', ')
    const extra = staleJobs.length > 3 ? ` (+${staleJobs.length - 3} more)` : ''
    checks.push({
      id: 'hygiene-schedules',
      label: 'Auto-schedules',
      status: fixedSchedules ? 'ok' : 'warn',
      detail: fixedSchedules
        ? `pruned ${staleJobs.length} expired/legacy auto-schedule(s)`
        : `${staleJobs.length} expired/legacy auto-schedule(s): ${preview}${extra}`,
      ...(fixedSchedules ? {} : { items: staleJobs.map((j) => ({ name: j.name, source: j.source, cron: j.cron })), fix: 'npm run doctor -- --fix' }),
    })
  } else {
    checks.push({ id: 'hygiene-schedules', label: 'Auto-schedules', status: 'ok', detail: 'no expired or legacy auto-schedules found' })
  }

  // Unallowlisted self-hosted PR/MR hosts in pinned links
  const allLinks = await readAllLinks(zarvisHome)
  const hosts = allowedHosts(stateData, env)
  const unallowlistedHosts = new Set()
  for (const list of Object.values(allLinks)) {
    for (const l of list || []) {
      const parsed = parseScmUrl(l?.url)
      if (parsed && !hosts.has(parsed.host)) unallowlistedHosts.add(parsed.host)
    }
  }
  if (unallowlistedHosts.size > 0) {
    const list = [...unallowlistedHosts].sort()
    checks.push({
      id: 'hygiene-scm-hosts',
      label: 'SCM host allowlist',
      status: 'warn',
      detail: `unallowlisted self-hosted PR/MR host(s) in links: ${list.join(', ')}`,
      items: list,
      fix: `npm run scm -- allow-host ${list[0]} (or set scmAllowedHosts in state.json / ZARVIS_SCM_HOSTS=${list.join(',')})`,
    })
  } else {
    checks.push({ id: 'hygiene-scm-hosts', label: 'SCM host allowlist', status: 'ok', detail: 'all linked PR/MR hosts are allowlisted' })
  }

  // Unpriced models in last 7 days
  const scanner = createUsageScanner({ root: cliProjectsDir, agyRoots: antigravityBrainRoots })
  await scanner.refresh()
  const pricing = await loadPricing(zarvisHome)
  const cutoff = now - SEVEN_DAYS_MS
  const unpricedModels = new Set()
  for (const s of scanner.snapshot()) {
    for (const e of s.entries) {
      const ts = e[E.ts]
      if (ts && ts < cutoff) continue
      const tokens = (e[E.input] || 0) + (e[E.output] || 0) + (e[E.cacheRead] || 0) + (e[E.cw5] || 0) + (e[E.cw1] || 0)
      if (!tokens) continue
      const model = e[E.model]
      if (!priceFor(model, pricing.prices, ts || null)) {
        unpricedModels.add(baseModelId(model) || String(model))
      }
    }
  }
  if (unpricedModels.size > 0) {
    const list = [...unpricedModels].sort()
    checks.push({
      id: 'hygiene-unpriced-models',
      label: 'Model pricing (7d)',
      status: 'warn',
      detail: `unpriced model(s) seen in last 7 days: ${list.join(', ')}`,
      fix: `Add rates to ${path.join(zarvisHome, 'pricing.json')}`,
    })
  } else {
    checks.push({ id: 'hygiene-unpriced-models', label: 'Model pricing (7d)', status: 'ok', detail: 'all models seen in last 7 days have pricing' })
  }

  // Finished git worktrees. A desktop folder that is simply absent means no desktop app; one that cannot be read
  // hides who is using what.
  const useGap = await sessionScanGap(desktopSessionsDir, antigravityBrainRoots)
  checks.push(await worktreeCheck({
    now,
    records: desktopRecords,
    deleted: deletedRecords,
    markers,
    transcripts: scanner.snapshot().map((s) => ({ sessionId: s.sessionId, cwd: s.cwd, lastAt: s.entries.reduce((at, e) => Math.max(at, e[E.ts] || 0), 0) })),
    claims,
    claimDeps,
    state: stateData,
    env,
    execFileFn: opts.execFileFn,
    blind: useGap.includes('cannot be read') ? `cannot tell who uses it: ${useGap}` : '',
  }))

  return checks
}
