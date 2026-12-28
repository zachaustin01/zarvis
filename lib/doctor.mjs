// Zarvis self-diagnostic engine: read-only by default, with a strict --fix boundary limited to
// Zarvis-owned hygiene under ZARVIS_HOME. All paths and probes are injectable for temp-dir testing.
// One module per check group: lib/doctor-{env,hooks,sources,hygiene,tools}.mjs.
import os from 'node:os'
import path from 'node:path'
import { parseFlags, refuse } from './cli.mjs'
import { ZARVIS_HOME } from './markers.mjs'
import { realDeps } from './claims.mjs'
import { DESKTOP_SESSIONS, CLI_PROJECTS, getAntigravityBrainRoots } from './sessions.mjs'
import { CLONE_DIR } from './skills.mjs'
import { environmentChecks, defaultProbeServer } from './doctor-env.mjs'
import { hookChecks } from './doctor-hooks.mjs'
import { sourceChecks } from './doctor-sources.mjs'
import { hygieneChecks } from './doctor-hygiene.mjs'
import { toolChecks, defaultWhich } from './doctor-tools.mjs'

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
  const cloneDir = (opts.cloneDir ?? CLONE_DIR).replace(/[\\/]$/, '')
  const port = Number(opts.port ?? process.env.ZARVIS_PORT ?? 5274) || 5274
  const probeServer = opts.probeServer ?? defaultProbeServer
  const which = opts.which ?? defaultWhich
  const isPidAlive = opts.isPidAlive ?? realDeps.kill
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

  const ctx = { opts, now, fix, dryRun, pruneOrphans, zarvisHome, cloneDir, port, probeServer, which, isPidAlive, env, pathEnv, claudeSettings, claudeSkillsDir, antigravityHooks, antigravitySkillsDir, desktopSessionsDir, cliProjectsDir, antigravityBrainRoots, antigravitySidecarsDir, fixActions }

  // In this order: hygiene needs what the first and third group read.
  const environment = await environmentChecks(ctx)
  const hooks = await hookChecks(ctx)
  const sources = await sourceChecks(ctx)
  const { homeWritable, stateRes, stateFile } = environment
  const hygiene = await hygieneChecks({ ...ctx, homeWritable, stateRes, stateFile, markers: sources.markers })
  const tools = await toolChecks(ctx)

  const groups = [
    { id: 'environment', title: 'Environment & Server', checks: environment.checks },
    { id: 'hooks-skills', title: 'Hooks & Skills', checks: hooks },
    { id: 'sources', title: 'Session & Transcript Sources', checks: sources.checks },
    { id: 'hygiene', title: 'State Hygiene', checks: hygiene },
    { id: 'tools', title: 'Optional External Tools', checks: tools },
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

/** A check's detail lines; unless `verbose`, its `kept:` lines are only counted. */
function detailLines(lines, verbose) {
  if (verbose) return lines
  const shown = lines.filter((l) => !l.startsWith('kept: '))
  const kept = lines.length - shown.length
  return kept ? [...shown, `${kept} kept; npm run doctor -- --verbose lists them with reasons`] : shown
}

export function formatDoctorReport(report, { verbose = false } = {}) {
  const mode = report.fix.requested ? (report.fix.dryRun ? ' [fix --dry-run]' : ' [fix]') : ''
  const lines = [`Zarvis doctor${mode}`]
  for (const g of report.groups) {
    lines.push('', `## ${g.title}`)
    for (const c of g.checks) {
      lines.push(`  [${BADGE[c.status] || c.status}] ${c.label}: ${c.detail}`)
      for (const line of detailLines(c.lines || [], verbose)) lines.push(`         ${line}`)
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

const USAGE = 'usage: npm run doctor -- [--json] [--fix] [--dry-run] [--prune-orphans] [--verbose]'

export function parseDoctorArgs(argv) {
  const { opts } = parseFlags(argv, { flags: ['json', 'fix', 'dry-run', 'prune-orphans', 'verbose'], max: 0, unknown: (a) => refuse(`unknown option: ${a}`) })
  return { json: false, fix: false, dryRun: false, pruneOrphans: false, verbose: false, ...opts }
}

export async function runDoctor(argv = process.argv.slice(2), deps = {}) {
  const log = deps.log ?? console.log
  const errLog = deps.errLog ?? console.error
  let args
  try {
    args = parseDoctorArgs(argv)
  } catch (err) {
    if (err.help) {
      log(USAGE)
      return 0
    }
    errLog(`zarvis doctor: ${err.message}`)
    errLog(USAGE)
    return 2
  }
  const report = await runDoctorChecks({ ...deps, fix: args.fix, dryRun: args.dryRun, pruneOrphans: args.pruneOrphans })
  if (args.json) log(JSON.stringify(report, null, 2))
  else log(formatDoctorReport(report, { verbose: args.verbose }))
  return report.exitCode
}
