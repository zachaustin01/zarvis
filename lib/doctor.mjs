// Zarvis self-diagnostic engine: read-only by default, with a strict --fix boundary limited to
// Zarvis-owned hygiene under ZARVIS_HOME. All paths and probes are injectable for temp-dir testing.
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { HOOK_SCRIPT, HOOK_EVENTS, hasHooks } from './hook-config.mjs'
import { ANTIGRAVITY_HOOK_SCRIPT, hasAntigravityHooks } from './antigravity-hook-config.mjs'
import { ZARVIS_HOME, SAFE_ID, readMarkers, hookStatus } from './markers.mjs'
import { readStateStrictSafe, stateLockStatus, cleanGhostInterfaceRole } from './doctor-state.mjs'
import { withState } from './state.mjs'
import { claimsDir, readClaims, holderLive, STALE_MS, realDeps } from './claims.mjs'
import { ROLES } from './roles.mjs'
import { isGhostInterface } from './roster.mjs'
import { DESKTOP_SESSIONS, CLI_PROJECTS, UUID, scanDesktopRecords, getAntigravityBrainRoots } from './sessions.mjs'
import { createUsageScanner, E } from './usage.mjs'
import { loadPricing, priceFor, baseModelId } from './pricing.mjs'
import { readAllLinks } from './links.mjs'
import { parseScmUrl, allowedHosts } from './scm.mjs'
import { readJobs, jobScheduleRuns, pruneAutoJobs } from './schedule.mjs'
import { dqEscape } from './shell.mjs'
import { claudeHookFiring, CLAUDE_ACTIVE_MS } from './hook-firing.mjs'
import { pluginPaths, pluginEnvSource, pluginHooksText, existingPluginRoot, policyEffects, defaultReadManaged, managedSettingsFile, PLUGIN_DIRS_ENV } from './plugin-install.mjs'

const DEFAULT_CLONE_DIR = fileURLToPath(new URL('..', import.meta.url)).replace(/[\\/]$/, '')
const SKILLS = ['zarvis-interface', 'zarvis-manager', 'zarvis-worker']
const PLACEHOLDER = '{{ZARVIS_DIR}}'
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000
const LOCK_STALE_MS = 10_000

const pidAliveDefault = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return e.code === 'EPERM'
  }
}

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

function isRenderedTemplate(text, template) {
  const esc = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const [head, ...tail] = template.split(PLACEHOLDER).map(esc)
  if (!tail.length) return text === template
  return new RegExp(`^${head}([^\\n]+?)${tail.join('\\1')}$`).test(text)
}

function extractCommandScript(command, scriptName) {
  if (typeof command !== 'string') return ''
  const idx = command.indexOf(scriptName)
  if (idx < 0) return ''
  const before = command.slice(0, idx + scriptName.length)
  const after = command.slice(idx + scriptName.length)
  const quoted = /"([^"]+)"$/.exec(before + (after.startsWith('"') ? '"' : ''))
  if (quoted) return quoted[1]
  const parts = before.trim().split(/\s+/)
  return parts[parts.length - 1].replace(/^["']|["']$/g, '')
}

async function readJsonFile(file) {
  let text
  try {
    text = await fsp.readFile(file, 'utf8')
  } catch (err) {
    if (err.code === 'ENOENT') return { exists: false, data: null, error: null }
    return { exists: true, data: null, error: err.message }
  }
  if (!text.trim()) return { exists: true, data: {}, error: null }
  try {
    const data = JSON.parse(text)
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return { exists: true, data: null, error: 'JSON root must be an object' }
    }
    return { exists: true, data, error: null }
  } catch (err) {
    return { exists: true, data: null, error: err.message }
  }
}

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

function summarize(groups, fixActions) {
  const summary = { ok: 0, warn: 0, fail: 0, info: 0, skipped: 0, fixed: 0 }
  for (const g of groups) {
    for (const c of g.checks) {
      if (summary[c.status] !== undefined) summary[c.status]++
    }
  }
  summary.fixed = fixActions.filter((a) => a.applied).length
  const exitCode = summary.fail > 0 ? 2 : summary.warn > 0 ? 1 : 0
  return { summary, exitCode, ok: exitCode === 0 }
}

function agoShort(ms) {
  const s = Math.max(0, Math.floor(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m`
  const h = Math.floor(m / 60)
  if (h < 48) return `${h}h`
  return `${Math.floor(h / 24)}d`
}

/**
 * Run all Zarvis self-diagnostic checks.
 * Never mutates ~/.claude or ~/.gemini. Only mutates ZARVIS_HOME when `fix: true` and `dryRun: false`.
 */
export async function runDoctorChecks(opts = {}) {
  const now = opts.now ?? Date.now()
  const fix = Boolean(opts.fix)
  const dryRun = Boolean(opts.dryRun)
  const pruneOrphans = Boolean(opts.pruneOrphans)
  const zarvisHome = opts.zarvisHome ?? ZARVIS_HOME
  const cloneDir = (opts.cloneDir ?? DEFAULT_CLONE_DIR).replace(/[\\/]$/, '')
  const port = Number(opts.port ?? process.env.ZARVIS_PORT ?? 5274) || 5274
  const probeServer = opts.probeServer ?? defaultProbeServer
  const which = opts.which ?? defaultWhich
  const isPidAlive = opts.isPidAlive ?? pidAliveDefault
  const env = opts.env ?? process.env
  const pathEnv = opts.pathEnv ?? (env.PATH || '')
  const claudeSettings = opts.claudeSettings ?? (process.env.CLAUDE_SETTINGS || path.join(os.homedir(), '.claude', 'settings.json'))
  const claudeSkillsDir = opts.claudeSkillsDir ?? (process.env.CLAUDE_SKILLS_DIR || path.join(path.dirname(claudeSettings), 'skills'))
  const antigravityHooks = opts.antigravityHooks ?? (process.env.ANTIGRAVITY_HOOKS || path.join(os.homedir(), '.gemini', 'config', 'hooks.json'))
  const antigravitySkillsDir = opts.antigravitySkillsDir ?? (process.env.ANTIGRAVITY_SKILLS_DIR || path.join(path.dirname(antigravityHooks), 'skills'))
  const desktopSessionsDir = opts.desktopSessionsDir ?? DESKTOP_SESSIONS
  const cliProjectsDir = opts.cliProjectsDir ?? CLI_PROJECTS
  const antigravityBrainRoots = opts.antigravityBrainRoots ?? getAntigravityBrainRoots()
  const antigravitySidecarsDir = opts.antigravitySidecarsDir ?? path.join(process.env.GEMINI_CONFIG_DIR || path.join(os.homedir(), '.gemini', 'config'), 'sidecars')

  const fixActions = []

  // --- 1. Environment & Server ---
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

  // --- 2. Hooks & Skills (Claude Code + Antigravity) ---
  const hooksChecks = []
  const expectedClaudeHook = path.join(cloneDir, 'hooks', HOOK_SCRIPT)
  const expectedAgyHook = path.join(cloneDir, 'hooks', ANTIGRAVITY_HOOK_SCRIPT)

  const claudeCfg = await readJsonFile(claudeSettings)
  // Plugin mode (#43): skills, and maybe hooks, live in one sideloaded plugin instead of ~/.claude/.
  const plugin = pluginPaths(
    opts.pluginDir ?? ((await existingPluginRoot(claudeCfg.data || {}, env)) || env.ZARVIS_PLUGIN_DIR || path.join(zarvisHome, 'plugin')),
  )
  const pluginHooks = await fsp.readFile(plugin.hooksFile, 'utf8').catch(() => null)
  const managedFile = opts.managedSettingsFile ?? managedSettingsFile()
  const policy = policyEffects(await (opts.readManaged ?? defaultReadManaged)(managedFile).catch(() => null), managedFile)
  const settingsHasZarvisHooks = Boolean(claudeCfg.data?.hooks) && JSON.stringify(claudeCfg.data.hooks).includes(HOOK_SCRIPT)

  if (pluginHooks !== null) {
    const exact = pluginHooks === pluginHooksText(expectedClaudeHook)
    hooksChecks.push(
      settingsHasZarvisHooks
        ? { id: 'claude-hooks', label: 'Claude Code hooks', status: 'warn', detail: `Zarvis hooks are in both ${claudeSettings} and ${plugin.hooksFile}, so each signal is written twice`, fix: 'npm run setup -- --mode plugin' }
        : exact
          ? { id: 'claude-hooks', label: 'Claude Code hooks', status: 'ok', detail: `carried by the zarvis plugin (${plugin.hooksFile}) pointing to ${expectedClaudeHook}` }
          : { id: 'claude-hooks', label: 'Claude Code hooks', status: 'warn', detail: `${plugin.hooksFile} is missing entries or drifted from ${expectedClaudeHook}`, fix: 'npm run setup -- --mode plugin' },
    )
  } else if (!claudeCfg.exists) {
    hooksChecks.push({
      id: 'claude-hooks',
      label: 'Claude Code hooks',
      status: 'warn',
      detail: `${claudeSettings} not found`,
      fix: 'npm run setup',
    })
  } else if (claudeCfg.error) {
    hooksChecks.push({
      id: 'claude-hooks',
      label: 'Claude Code hooks',
      status: 'fail',
      detail: `${claudeSettings} is invalid JSON (${claudeCfg.error})`,
      fix: `Fix invalid JSON in ${claudeSettings} by hand`,
    })
  } else {
    const issues = []
    const hooksObj = claudeCfg.data.hooks
    if (hooksObj !== undefined && (typeof hooksObj !== 'object' || Array.isArray(hooksObj))) {
      issues.push('"hooks" field is not an object')
    } else if (hooksObj) {
      for (const [event, groups] of Object.entries(hooksObj)) {
        if (!Array.isArray(groups)) continue
        const zarvisHooks = groups.flatMap((g) => (Array.isArray(g?.hooks) ? g.hooks : [])).filter((h) => typeof h?.command === 'string' && h.command.includes(HOOK_SCRIPT))
        const expectedLen = HOOK_EVENTS[event]?.length ?? 0
        if (zarvisHooks.length > expectedLen) {
          issues.push(`duplicate Zarvis entries on ${event} (${zarvisHooks.length} vs ${expectedLen})`)
        }
        for (const h of zarvisHooks) {
          const sp = extractCommandScript(h.command, HOOK_SCRIPT)
          if (sp && !fs.existsSync(sp)) issues.push(`missing hook script ${sp}`)
        }
      }
    }
    const exact = hasHooks(claudeCfg.data, expectedClaudeHook)
    const hookScriptExists = fs.existsSync(expectedClaudeHook)
    if (!hookScriptExists) {
      hooksChecks.push({
        id: 'claude-hooks',
        label: 'Claude Code hooks',
        status: 'fail',
        detail: `expected hook script missing at ${expectedClaudeHook}`,
      })
    } else if (issues.length > 0 || !exact) {
      const detail = issues.length ? issues.join('; ') : `hooks missing or drifted from ${expectedClaudeHook}`
      hooksChecks.push({
        id: 'claude-hooks',
        label: 'Claude Code hooks',
        status: 'warn',
        detail,
        fix: 'npm run setup',
      })
    } else {
      hooksChecks.push({
        id: 'claude-hooks',
        label: 'Claude Code hooks',
        status: 'ok',
        detail: `installed in ${claudeSettings} pointing to ${expectedClaudeHook}`,
      })
    }
  }

  const agyCfg = await readJsonFile(antigravityHooks)
  if (!agyCfg.exists) {
    hooksChecks.push({
      id: 'antigravity-hooks',
      label: 'Antigravity hooks',
      status: 'warn',
      detail: `${antigravityHooks} not found`,
      fix: 'npm run setup',
    })
  } else if (agyCfg.error) {
    hooksChecks.push({
      id: 'antigravity-hooks',
      label: 'Antigravity hooks',
      status: 'fail',
      detail: `${antigravityHooks} is invalid JSON (${agyCfg.error})`,
      fix: `Fix invalid JSON in ${antigravityHooks} by hand`,
    })
  } else {
    const issues = []
    for (const [k, v] of Object.entries(agyCfg.data)) {
      if (k !== 'zarvis' && JSON.stringify(v).includes(ANTIGRAVITY_HOOK_SCRIPT)) {
        issues.push(`duplicate Zarvis hook entry under key "${k}"`)
      }
    }
    const exact = hasAntigravityHooks(agyCfg.data, expectedAgyHook)
    if (!fs.existsSync(expectedAgyHook)) {
      hooksChecks.push({
        id: 'antigravity-hooks',
        label: 'Antigravity hooks',
        status: 'fail',
        detail: `expected hook script missing at ${expectedAgyHook}`,
      })
    } else if (issues.length > 0 || !exact) {
      hooksChecks.push({
        id: 'antigravity-hooks',
        label: 'Antigravity hooks',
        status: 'warn',
        detail: issues.length ? issues.join('; ') : `hooks missing or drifted from ${expectedAgyHook}`,
        fix: 'npm run setup',
      })
    } else {
      hooksChecks.push({
        id: 'antigravity-hooks',
        label: 'Antigravity hooks',
        status: 'ok',
        detail: `installed in ${antigravityHooks} pointing to ${expectedAgyHook}`,
      })
    }
  }

  const hasSkillIn = async (dir) => (await Promise.all(SKILLS.map((n) => fsp.access(path.join(dir, n, 'SKILL.md')).then(() => true, () => false)))).some(Boolean)
  const pluginMode = !(await hasSkillIn(claudeSkillsDir)) && (await hasSkillIn(plugin.skillsDir))
  if (pluginMode || pluginHooks !== null) {
    const where = pluginEnvSource(claudeCfg.data || {}, env, plugin.root)
    const carries = pluginHooks !== null ? 'skills and hooks' : 'skills only; hooks are in settings.json'
    hooksChecks.push(where
      ? { id: 'claude-plugin', label: 'Claude Code zarvis plugin', status: 'ok', detail: `zarvis plugin at ${plugin.root} (${carries}), on ${PLUGIN_DIRS_ENV} (${where})` }
      : {
          id: 'claude-plugin',
          label: 'Claude Code zarvis plugin',
          status: 'warn',
          detail: `zarvis plugin installed at ${plugin.root} (${carries}), but ${PLUGIN_DIRS_ENV} does not name it, so sessions load it only with --plugin-dir`,
          fix: `Add ${JSON.stringify({ [PLUGIN_DIRS_ENV]: plugin.root })} to the env block of ${claudeSettings}, or run npm run setup -- --mode plugin --write-env`,
        })
  }

  // What the managed policy (file-delivered only) leaves Zarvis able to use.
  const policyProblems = []
  if (policy.pluginHooks === false) {
    hooksChecks.push({
      id: 'claude-policy',
      label: 'Claude Code policy',
      status: 'fail',
      detail: `${policy.reasons.find((r) => /plugins alike/.test(r))}: Claude sessions send no signal in any install mode`,
      fix: 'Ask whoever manages the Claude Code policy to allow the Zarvis hooks (or deliver them as managed hooks)',
    })
  } else {
    if (policy.settingsHooks === false && pluginHooks === null) policyProblems.push('settings.json hooks are blocked and the zarvis plugin does not carry them')
    if (policy.skillsDir === false && !pluginMode) policyProblems.push('~/.claude/skills/ is not loaded and the skills are not installed as a plugin')
    if (policyProblems.length) {
      hooksChecks.push({ id: 'claude-policy', label: 'Claude Code policy', status: 'warn', detail: `${policyProblems.join('; ')} (${policy.reasons.join('; ')})`, fix: 'npm run setup -- --mode plugin --write-env' })
    } else if (policy.reasons.length) {
      hooksChecks.push({ id: 'claude-policy', label: 'Claude Code policy', status: 'ok', detail: `the install fits the managed policy (${policy.reasons.join('; ')})` })
    }
  }

  for (const [runtimeId, label, skillsDir, fix] of [
    pluginMode
      ? ['claude-skills', 'Claude Code skills (plugin mode)', plugin.skillsDir, 'npm run setup -- --mode plugin']
      : ['claude-skills', 'Claude Code skills', claudeSkillsDir, 'npm run setup'],
    ['antigravity-skills', 'Antigravity skills', antigravitySkillsDir, 'npm run setup'],
  ]) {
    const missing = []
    const stale = []
    const modified = []
    for (const name of SKILLS) {
      const src = path.join(cloneDir, 'skills', name, 'SKILL.md')
      const dest = path.join(skillsDir, name, 'SKILL.md')
      const template = await fsp.readFile(src, 'utf8').catch(() => null)
      if (template === null) {
        missing.push(`${name} (source missing in clone)`)
        continue
      }
      const rendered = template.split(PLACEHOLDER).join(dqEscape(cloneDir))
      const installed = await fsp.readFile(dest, 'utf8').catch(() => null)
      if (installed === null) missing.push(name)
      else if (installed !== rendered) {
        if (isRenderedTemplate(installed, template)) stale.push(name)
        else modified.push(name)
      }
    }
    if (!missing.length && !stale.length && !modified.length) {
      hooksChecks.push({
        id: runtimeId,
        label,
        status: 'ok',
        detail: `all ${SKILLS.length} skills (${SKILLS.join(', ')}) match ${cloneDir}`,
      })
    } else {
      const parts = []
      if (missing.length) parts.push(`missing: ${missing.join(', ')}`)
      if (stale.length) parts.push(`stale clone path: ${stale.join(', ')}`)
      if (modified.length) parts.push(`outdated/modified: ${modified.join(', ')}`)
      hooksChecks.push({
        id: runtimeId,
        label,
        status: 'warn',
        detail: `${parts.join('; ')} in ${skillsDir}`,
        fix,
      })
    }
  }

  // --- 3. Session & Transcript Sources ---
  const sourceChecks = []
  const desktopCheck = await checkDirReadable(desktopSessionsDir)
  sourceChecks.push({ id: 'source-desktop', label: 'Claude Desktop sessions', ...desktopCheck })

  const cliCheck = await checkDirReadable(cliProjectsDir)
  sourceChecks.push({ id: 'source-cli', label: 'Claude CLI projects', ...cliCheck })

  const agyBrainResults = await Promise.all(antigravityBrainRoots.map(checkDirReadable))
  const readableBrains = antigravityBrainRoots.filter((_, i) => agyBrainResults[i].status === 'ok')
  const failedBrains = agyBrainResults.filter((r) => r.status === 'fail')
  if (failedBrains.length > 0 && readableBrains.length === 0) {
    sourceChecks.push({ id: 'source-agy-brain', label: 'Antigravity brain/', status: 'fail', detail: failedBrains.map((f) => f.detail).join('; ') })
  } else if (readableBrains.length > 0) {
    sourceChecks.push({ id: 'source-agy-brain', label: 'Antigravity brain/', status: 'ok', detail: `readable: ${readableBrains.join(', ')}` })
  } else {
    sourceChecks.push({ id: 'source-agy-brain', label: 'Antigravity brain/', status: 'skipped', detail: 'not-installed (no brain/ directory found)' })
  }

  const sidecarsCheck = await checkDirReadable(antigravitySidecarsDir)
  sourceChecks.push({ id: 'source-agy-sidecars', label: 'Antigravity sidecars/', ...sidecarsCheck })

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
      sourceChecks.push({ id, label: `${label} hook activity`, status: 'ok', detail: `live (last signal ${agoShort(now - hs.lastAt)} ago)` })
    } else if (hs.status === 'stale') {
      sourceChecks.push({ id, label: `${label} hook activity`, status: 'info', detail: `quiet (last signal ${agoShort(now - hs.lastAt)} ago)` })
    } else {
      sourceChecks.push({ id, label: `${label} hook activity`, status: 'info', detail: 'absent (no active blocked/working markers)' })
    }
  }
  // Configured is not firing: Claude transcripts being written with no Claude hook signal means Claude Code is not
  // running the hooks (a managed policy, a stale install). Sessions that ended clear their markers, so only flag
  // a session whose transcript moved in the last few minutes, and only when no Claude signal arrived for a while.
  const firing = await claudeHookFiring({ projectsDir: cliProjectsDir, markers: allMarkers, now })
  const { claudeLast, active } = firing
  const silent = firing.unmarked
  if (firing.silent) {
    sourceChecks.push({
      id: 'hook-firing-claude',
      label: 'Claude Code hooks firing',
      status: 'warn',
      detail: `${silent.length} Claude session${silent.length > 1 ? 's' : ''} wrote a transcript in the last ${agoShort(CLAUDE_ACTIVE_MS)} but no Claude hook signal arrived in ${claudeLast ? agoShort(now - claudeLast) : 'any marker'}: the hooks are configured but not running`,
      fix: 'Restart Claude Code sessions; if it persists, a managed policy may block settings.json hooks: npm run setup -- --mode plugin --write-env',
    })
  } else if (active.length) {
    sourceChecks.push({ id: 'hook-firing-claude', label: 'Claude Code hooks firing', status: 'ok', detail: `${active.length - silent.length} of ${active.length} recently active Claude session${active.length > 1 ? 's' : ''} have a hook signal` })
  }

  // --- 4. State Hygiene (~/.zarvis/) ---
  const hygieneChecks = []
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
      hygieneChecks.push({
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
      hygieneChecks.push({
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
    hygieneChecks.push({ id: 'hygiene-claims', label: 'Checkout claims', status: 'ok', detail: `${claims.length} claim(s), none dead or stale` })
  }

  // Load desktop records & Antigravity transcripts once for ghost-interface and parked/done checks
  const { records: desktopRecords } = await scanDesktopRecords(desktopSessionsDir)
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
  for (const m of [...blockedMarkers, ...workingMarkers]) markerBySid.set(m.sessionId, m)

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
    hygieneChecks.push({
      id: 'hygiene-ghost-interface',
      label: 'Ghost interface tags',
      status: fixedAll ? 'ok' : 'warn',
      detail: fixedAll
        ? `cleared ${ghostInterfaces.length} ghost untitled zero-activity interface tag(s)`
        : `${ghostInterfaces.length} ghost untitled zero-activity interface tag(s): ${ghostInterfaces.map((g) => g.sessionId).join(', ')}`,
      ...(fixedAll ? {} : { fix: 'npm run doctor -- --fix' }),
    })
  } else {
    hygieneChecks.push({ id: 'hygiene-ghost-interface', label: 'Ghost interface tags', status: 'ok', detail: 'no ghost interface role tags found' })
  }

  const missingParked = Object.keys(stateData.parked || {}).filter((id) => !knownSessionIds.has(id))
  const missingDone = Object.keys(stateData.done || {}).filter((id) => !knownSessionIds.has(id))
  const missingTotal = missingParked.length + missingDone.length
  const scanGap = missingTotal > 0 ? await sessionScanGap(desktopSessionsDir, antigravityBrainRoots) : ''
  if (scanGap) {
    hygieneChecks.push({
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
    hygieneChecks.push({
      id: 'hygiene-missing-sessions',
      label: 'Parked/done session references',
      status: fixedOrphans ? 'ok' : 'warn',
      detail: fixedOrphans
        ? `pruned ${missingParked.length} parked and ${missingDone.length} done orphaned entry/entries`
        : `${missingParked.length} parked and ${missingDone.length} done entry/entries reference missing sessions: ${preview}`,
      ...(fixedOrphans ? {} : { items: { parked: missingParked, done: missingDone }, fix: 'npm run doctor -- --fix --prune-orphans' }),
    })
  } else {
    hygieneChecks.push({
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
    hygieneChecks.push({
      id: 'hygiene-schedules',
      label: 'Auto-schedules',
      status: fixedSchedules ? 'ok' : 'warn',
      detail: fixedSchedules
        ? `pruned ${staleJobs.length} expired/legacy auto-schedule(s)`
        : `${staleJobs.length} expired/legacy auto-schedule(s): ${preview}${extra}`,
      ...(fixedSchedules ? {} : { items: staleJobs.map((j) => ({ name: j.name, source: j.source, cron: j.cron })), fix: 'npm run doctor -- --fix' }),
    })
  } else {
    hygieneChecks.push({ id: 'hygiene-schedules', label: 'Auto-schedules', status: 'ok', detail: 'no expired or legacy auto-schedules found' })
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
    hygieneChecks.push({
      id: 'hygiene-scm-hosts',
      label: 'SCM host allowlist',
      status: 'warn',
      detail: `unallowlisted self-hosted PR/MR host(s) in links: ${list.join(', ')}`,
      items: list,
      fix: `npm run scm -- allow-host ${list[0]} (or set scmAllowedHosts in state.json / ZARVIS_SCM_HOSTS=${list.join(',')})`,
    })
  } else {
    hygieneChecks.push({ id: 'hygiene-scm-hosts', label: 'SCM host allowlist', status: 'ok', detail: 'all linked PR/MR hosts are allowlisted' })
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
    hygieneChecks.push({
      id: 'hygiene-unpriced-models',
      label: 'Model pricing (7d)',
      status: 'warn',
      detail: `unpriced model(s) seen in last 7 days: ${list.join(', ')}`,
      fix: `Add rates to ${path.join(zarvisHome, 'pricing.json')}`,
    })
  } else {
    hygieneChecks.push({ id: 'hygiene-unpriced-models', label: 'Model pricing (7d)', status: 'ok', detail: 'all models seen in last 7 days have pricing' })
  }

  // --- 5. Optional External Tools (read-only, never echoes secrets) ---
  const toolChecks = []
  for (const [cmd, requiredFor] of [
    ['git', 'worktree and branch detection'],
    ['gh', 'GitHub PR links (optional)'],
    ['glab', 'GitLab MR links (optional)'],
  ]) {
    const found = await which(cmd, pathEnv)
    toolChecks.push({
      id: `tool-${cmd}`,
      label: cmd,
      status: found ? 'ok' : cmd === 'git' ? 'warn' : 'info',
      detail: found ? `found on PATH (${found})` : `not found on PATH (${requiredFor})`,
    })
  }

  const groups = [
    { id: 'environment', title: 'Environment & Server', checks: envChecks },
    { id: 'hooks-skills', title: 'Hooks & Skills', checks: hooksChecks },
    { id: 'sources', title: 'Session & Transcript Sources', checks: sourceChecks },
    { id: 'hygiene', title: 'State Hygiene', checks: hygieneChecks },
    { id: 'tools', title: 'Optional External Tools', checks: toolChecks },
  ]

  const { summary, exitCode, ok } = summarize(groups, fixActions)
  return {
    ok,
    exitCode,
    summary,
    fix: { requested: fix, dryRun, actions: fixActions },
    groups,
  }
}

const BADGE = { ok: 'ok', warn: 'warn', fail: 'fail', info: 'info', skipped: 'skip' }

export function formatDoctorReport(report) {
  const mode = report.fix.requested ? (report.fix.dryRun ? ' [fix --dry-run]' : ' [fix]') : ''
  const lines = [`Zarvis doctor${mode}`]
  for (const g of report.groups) {
    lines.push('', `## ${g.title}`)
    for (const c of g.checks) {
      lines.push(`  [${BADGE[c.status] || c.status}] ${c.label}: ${c.detail}`)
      if (c.fix) lines.push(`         fix: ${c.fix}`)
    }
  }
  if (report.fix.actions.length > 0) {
    lines.push('', `## Fixes (${report.fix.dryRun ? 'dry-run' : 'applied'})`)
    for (const a of report.fix.actions) {
      lines.push(`  - ${a.detail} (${a.target})`)
    }
  }
  const s = report.summary
  lines.push(
    '',
    `Summary: ${s.ok} ok, ${s.warn} warn, ${s.fail} fail, ${s.info} info, ${s.skipped} skipped${report.fix.requested ? `, ${s.fixed} fixed` : ''} (exit ${report.exitCode})`,
  )
  return lines.join('\n')
}

export function parseDoctorArgs(argv) {
  const out = { json: false, fix: false, dryRun: false, pruneOrphans: false }
  for (const a of argv) {
    if (a === '--json') out.json = true
    else if (a === '--fix') out.fix = true
    else if (a === '--dry-run') out.dryRun = true
    else if (a === '--prune-orphans') out.pruneOrphans = true
    else throw Object.assign(new Error(`unknown option: ${a}`), { refusal: true })
  }
  return out
}

export async function runDoctor(argv = process.argv.slice(2), deps = {}) {
  const log = deps.log ?? console.log
  const errLog = deps.errLog ?? console.error
  let args
  try {
    args = parseDoctorArgs(argv)
  } catch (err) {
    errLog(`zarvis doctor: ${err.message}`)
    errLog('usage: npm run doctor -- [--json] [--fix] [--dry-run] [--prune-orphans]')
    return 2
  }
  const report = await runDoctorChecks({ ...deps, fix: args.fix, dryRun: args.dryRun, pruneOrphans: args.pruneOrphans })
  if (args.json) log(JSON.stringify(report, null, 2))
  else log(formatDoctorReport(report))
  return report.exitCode
}
