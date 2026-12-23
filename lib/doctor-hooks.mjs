// doctor: the hooks and skills as installed for Claude Code (settings.json or the zarvis plugin) and Antigravity.
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { HOOK_SCRIPT, HOOK_EVENTS, hasHooks } from './hook-config.mjs'
import { ANTIGRAVITY_HOOK_SCRIPT, hasAntigravityHooks } from './antigravity-hook-config.mjs'
import { SKILL_NAMES, isRendered, renderSkill, skillSource } from './skills.mjs'
import { pluginPaths, pluginEnvSource, pluginHooksText, existingPluginRoot, policyEffects, defaultReadManaged, managedSettingsFile, PLUGIN_DIRS_ENV } from './plugin-install.mjs'

/** The hook script path a command runs, with the shell quoting of lib/shell.mjs `dq` undone. */
function extractCommandScript(command, scriptName) {
  const quoted = [...command.matchAll(/"((?:\\.|[^"\\])*)"/g)].find((m) => m[1].includes(scriptName))
  if (quoted) return quoted[1].replace(/\\(["\\$`])/g, '$1')
  const word = command.split(/\s+/).find((w) => w.includes(scriptName)) || ''
  return word.replace(/^["']|["']$/g, '')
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

export async function hookChecks({ opts, env, zarvisHome, cloneDir, claudeSettings, claudeSkillsDir, antigravityHooks, antigravitySkillsDir }) {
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

  const hasSkillIn = async (dir) => (await Promise.all(SKILL_NAMES.map((n) => fsp.access(path.join(dir, n, 'SKILL.md')).then(() => true, () => false)))).some(Boolean)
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
    for (const name of SKILL_NAMES) {
      const src = skillSource(cloneDir, name)
      const dest = path.join(skillsDir, name, 'SKILL.md')
      const template = await fsp.readFile(src, 'utf8').catch(() => null)
      if (template === null) {
        missing.push(`${name} (source missing in clone)`)
        continue
      }
      const rendered = renderSkill(template, cloneDir)
      const installed = await fsp.readFile(dest, 'utf8').catch(() => null)
      if (installed === null) missing.push(name)
      else if (installed !== rendered) {
        if (isRendered(installed, template)) stale.push(name)
        else modified.push(name)
      }
    }
    if (!missing.length && !stale.length && !modified.length) {
      hooksChecks.push({
        id: runtimeId,
        label,
        status: 'ok',
        detail: `all ${SKILL_NAMES.length} skills (${SKILL_NAMES.join(', ')}) match ${cloneDir}`,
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

  return hooksChecks
}
