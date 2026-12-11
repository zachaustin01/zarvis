#!/usr/bin/env node
/**
 * Install (or remove) the Zarvis hooks and skills in your Claude Code and Antigravity setups.
 *
 *   npm run setup              add hooks to ~/.claude/settings.json and ~/.gemini/config/hooks.json,
 *                              and skills to ~/.claude/skills/ and ~/.gemini/config/skills/
 *   npm run uninstall-hook     take them out again from both platforms
 *
 * Flags:
 *   --dry-run (print the result, write nothing)
 *   --settings <file> (custom Claude settings file, e.g. .claude/settings.json; skills go beside it)
 *   --skills-dir <dir> (custom Claude skills directory)
 *   --antigravity-hooks <file> (custom Antigravity hooks.json file; skills go beside it)
 *   --antigravity-skills-dir <dir> (custom Antigravity skills directory)
 *   --claude-only (only touch Claude Code setup)
 *   --antigravity-only (only touch Antigravity setup)
 *   --mode skills|plugin|auto (how Claude Code finds the role skills; default skills)
 *       skills: loose folders in ~/.claude/skills/ (the default, unchanged)
 *       plugin: one sideloaded plugin in ~/.zarvis/plugin/zarvis/ carrying the skills and the hooks,
 *               for installs whose managed policy blocks ~/.claude/skills/ or settings.json hooks (#43)
 *       auto:   read the managed policy and pick; keeps `skills` when it cannot tell
 *   --plugin-dir <dir> (plugin root for --mode plugin; default: a root CLAUDE_CODE_PLUGIN_DIRS already
 *               names that holds a zarvis plugin, else ~/.zarvis/plugin, or beside --settings)
 *   --write-env (plugin mode: also add the plugin root to CLAUDE_CODE_PLUGIN_DIRS in the settings
 *               env block, backed up first; without it setup only prints the line to add)
 *
 * Only one form of the Claude Code skills is kept: installing one mode removes Zarvis's own copy of
 * the other. Hooks run from exactly one place: in plugin mode they move into the plugin's
 * hooks/hooks.json only once the settings env block points CLAUDE_CODE_PLUGIN_DIRS at the plugin
 * (else they stay in settings.json, so no session is left without them). Uninstall removes every form.
 *
 * Only Zarvis's own entries and files are touched; any other hooks and settings are kept as they
 * are. Anything overwritten (the settings/hooks file, or a differing SKILL.md) is backed up next to
 * itself first, and nothing is written if configs are not valid JSON or skill paths are
 * not plain files. Running it again is safe: it leaves exactly one set of hooks and skills.
 */
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { addHooks, hasHooks, removeHooks } from '../lib/hook-config.mjs'
import { addAntigravityHooks, hasAntigravityHooks, removeAntigravityHooks } from '../lib/antigravity-hook-config.mjs'
import { dqEscape } from '../lib/shell.mjs'
import {
  SKILL_MODES, PLUGIN_DIRS_ENV, SENTINEL, pluginPaths, pluginEnvSource, withPluginEnv, withoutPluginEnv,
  detectPolicy, planManifest, planFile, applyFile, pruneEmpty, pluginHooksText, existingPluginRoot,
} from '../lib/plugin-install.mjs'

const HOOK_PATH = fileURLToPath(new URL('../hooks/zarvis-hook.mjs', import.meta.url))
const ANTIGRAVITY_HOOK_PATH = fileURLToPath(new URL('../hooks/zarvis-antigravity-hook.mjs', import.meta.url))

// The shipped skills are templates: {{ZARVIS_DIR}} becomes the absolute path of this clone at install.
const ZARVIS_DIR = fileURLToPath(new URL('..', import.meta.url)).replace(/[\\/]$/, '')
const PLACEHOLDER = '{{ZARVIS_DIR}}'
// The placeholder sits inside double quotes in the skill's commands, so the path is escaped for that.
export const render = (template, dir = ZARVIS_DIR) => template.split(PLACEHOLDER).join(dqEscape(dir))

/** Is `text` the template rendered for some clone path? (Then it is ours, even if the clone has moved.) */
function isRendered(text, template) {
  const esc = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const [head, ...tail] = template.split(PLACEHOLDER).map(esc)
  if (!tail.length) return text === template
  return new RegExp(`^${head}([^\\n]+?)${tail.join('\\1')}$`).test(text)
}

const ZARVIS_HOME = process.env.ZARVIS_HOME || path.join(os.homedir(), '.zarvis')
const VERSION = JSON.parse(await fsp.readFile(new URL('../package.json', import.meta.url), 'utf8')).version

const SKILLS = ['zarvis-interface', 'zarvis-manager', 'zarvis-worker'].map((name) => ({
  name,
  source: fileURLToPath(new URL(`../skills/${name}/SKILL.md`, import.meta.url)),
}))

function parseArgs(argv) {
  const args = {
    mode: 'install',
    dryRun: false,
    settings: process.env.CLAUDE_SETTINGS || '',
    skillsDir: process.env.CLAUDE_SKILLS_DIR || '',
    antigravityHooks: process.env.ANTIGRAVITY_HOOKS || '',
    antigravitySkillsDir: process.env.ANTIGRAVITY_SKILLS_DIR || '',
    claudeOnly: false,
    antigravityOnly: false,
    skillMode: 'skills',
    pluginDir: process.env.ZARVIS_PLUGIN_DIR || '',
    pluginDirExplicit: Boolean(process.env.ZARVIS_PLUGIN_DIR),
    writeEnv: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === 'install' || a === 'uninstall') args.mode = a
    else if (a === '--mode' || a.startsWith('--mode=')) {
      const v = a === '--mode' ? argv[++i] || '' : a.slice('--mode='.length)
      if (!SKILL_MODES.includes(v)) throw new Error(`--mode must be ${SKILL_MODES.join(', ')} (got ${v || 'nothing'})`)
      args.skillMode = v
    } else if (a === '--plugin-dir') {
      args.pluginDir = argv[++i] || ''
      args.pluginDirExplicit = Boolean(args.pluginDir)
    }
    else if (a === '--write-env') args.writeEnv = true
    else if (a === '--dry-run') args.dryRun = true
    else if (a === '--settings') args.settings = argv[++i] || ''
    else if (a === '--skills-dir') args.skillsDir = argv[++i] || ''
    else if (a === '--antigravity-hooks') args.antigravityHooks = argv[++i] || ''
    else if (a === '--antigravity-skills-dir') args.antigravitySkillsDir = argv[++i] || ''
    else if (a === '--claude-only') args.claudeOnly = true
    else if (a === '--antigravity-only') args.antigravityOnly = true
    else throw new Error(`unknown argument: ${a}`)
  }

  const customClaude = Boolean(args.settings || args.skillsDir)
  const customAgy = Boolean(args.antigravityHooks || args.antigravitySkillsDir)

  if (args.antigravityOnly) {
    args.settings = ''
    args.skillsDir = ''
  } else if (!args.settings && !customAgy) {
    // Default: configure Claude
    args.settings = path.join(os.homedir(), '.claude', 'settings.json')
  }

  if (args.claudeOnly || (customClaude && !customAgy)) {
    // If user specified custom --settings only, don't reach into real ~/.gemini in tests
    args.antigravityHooks = ''
    args.antigravitySkillsDir = ''
  } else if (!args.antigravityHooks) {
    // Default: configure Antigravity
    args.antigravityHooks = path.join(os.homedir(), '.gemini', 'config', 'hooks.json')
  }

  if (args.settings) {
    args.skillsDir ||= path.join(path.dirname(args.settings), 'skills')
    // A custom settings file (a sandbox, a test) keeps the plugin beside it rather than in the real ~/.zarvis.
    const customSettings = path.resolve(args.settings) !== path.resolve(path.join(os.homedir(), '.claude', 'settings.json'))
    args.pluginDir ||= customSettings ? path.join(path.dirname(args.settings), 'zarvis-plugin') : path.join(ZARVIS_HOME, 'plugin')
    if (!path.isAbsolute(args.pluginDir)) args.pluginDir = path.resolve(args.pluginDir) // CLAUDE_CODE_PLUGIN_DIRS takes absolute paths only
  }
  if (args.antigravityHooks) {
    args.antigravitySkillsDir ||= path.join(path.dirname(args.antigravityHooks), 'skills')
  }
  return args
}

async function readConfigFile(file) {
  let text
  try {
    text = await fsp.readFile(file, 'utf8')
  } catch (err) {
    if (err.code === 'ENOENT') return { data: {}, existed: false }
    throw err
  }
  if (!text.trim()) return { data: {}, existed: true }
  try {
    const data = JSON.parse(text)
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('not an object')
    return { data, existed: true }
  } catch (err) {
    throw new Error(`${file} is not valid JSON (${err.message}); fix it by hand, nothing was changed`)
  }
}

async function writeConfigFile(file, data, existed) {
  await fsp.mkdir(path.dirname(file), { recursive: true })
  let backup = ''
  if (existed) {
    backup = `${file}.zarvis-backup-${new Date().toISOString().replace(/[:.]/g, '-')}`
    await fsp.copyFile(file, backup)
  }
  const tmp = `${file}.${process.pid}.tmp`
  await fsp.writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`)
  await fsp.rename(tmp, file)
  return backup
}

const stamp = () => new Date().toISOString().replace(/[:.]/g, '-')

/**
 * What to do about an installed skill file: { name, dest, action: 'write' | 'remove' | 'none', backup }.
 */
async function planSkill(mode, skillsDir, { name, source }) {
  const dir = path.join(skillsDir, name)
  const dest = path.join(dir, 'SKILL.md')
  for (const p of [dir, dest]) {
    const st = await fsp.lstat(p).catch((err) => (err.code === 'ENOENT' ? null : Promise.reject(err)))
    if (st && (p === dir ? !st.isDirectory() : !st.isFile())) {
      throw new Error(`${p} is not a plain ${p === dir ? 'directory' : 'file'}; move it aside by hand, nothing was changed`)
    }
  }
  const current = await fsp.readFile(dest, 'utf8').catch((err) => (err.code === 'ENOENT' ? null : Promise.reject(err)))
  const template = await fsp.readFile(source, 'utf8')
  const shipped = render(template)
  const ours = current !== null && isRendered(current, template)
  if (mode === 'install') {
    if (current === shipped) return { name, dir, dest, action: 'none', backup: false }
    return { name, dir, dest, action: 'write', shipped, backup: current !== null && !ours }
  }
  if (current === null) return { name, dir, dest, action: 'none', backup: false }
  return { name, dir, dest, action: 'remove', backup: !ours }
}

async function applySkill(plan) {
  let backup = ''
  if (plan.backup) {
    backup = `${plan.dest}.zarvis-backup-${stamp()}`
    await fsp.copyFile(plan.dest, backup)
  }
  if (plan.action === 'write') {
    await fsp.mkdir(plan.dir, { recursive: true })
    const tmp = `${plan.dest}.${process.pid}.tmp`
    await fsp.writeFile(tmp, plan.shipped)
    await fsp.rename(tmp, plan.dest)
  } else {
    await fsp.rm(plan.dest)
    await fsp.rmdir(plan.dir).catch(() => {})
  }
  return backup
}

/** Which Claude Code form to install: { mode: 'skills' | 'plugin', why, warning }. */
async function chooseSkillMode(args, detect) {
  if (args.skillMode === 'skills') return { mode: 'skills', why: 'the default (--mode plugin or --mode auto to change)' }
  if (args.skillMode === 'plugin') return { mode: 'plugin', why: 'asked for with --mode plugin' }
  const p = await detect()
  const warning = p.pluginHooks === false
    ? `Warning: ${p.reasons.find((r) => /plugins alike/.test(r))}. Zarvis hooks cannot run in any install mode; ask whoever manages the policy to allow them, or deliver the hooks as managed hooks.`
    : ''
  const why = (p.reasons.length ? p.reasons : [p.unknown]).join('; ')
  if (p.skillsDir === false || (p.settingsHooks === false && p.pluginHooks !== false)) return { mode: 'plugin', why: `--mode auto: ${why}`, warning }
  if (p.skillsDir === true || p.reasons.length) return { mode: 'skills', why: `--mode auto: ${why}`, warning }
  return { mode: 'skills', why: `--mode auto could not tell (${p.unknown}); kept the default. If role skills do not load or Claude sessions show no signal, rerun with --mode plugin`, warning }
}

const policyHint = () =>
  `If you can reach whoever manages your Claude Code policy, the smaller fix may be on their side: adding ${SENTINEL} to strictKnownMarketplaces restores ~/.claude/skills/, and dropping "skills"/"hooks" from strictPluginOnlyCustomization restores ~/.claude/skills/ and settings.json hooks; then the default mode works.`

const showEnv = (v) => JSON.stringify(v ?? null)

/**
 * @param {string[]} argv
 * @param {(line: string) => void} log
 * @param {{ detect?: typeof detectPolicy, env?: NodeJS.ProcessEnv }} [opts] injectable for tests
 */
export async function run(argv = process.argv.slice(2), log = console.log, { detect = detectPolicy, env = process.env } = {}) {
  const args = parseArgs(argv)
  const install = args.mode === 'install'

  // --- 1. Plan Claude Code changes ---
  let claudeNext = null
  let claudeExisted = false
  const claudeSkills = []
  const pluginSkills = []
  const pluginFiles = []
  let plugin = null
  let skillMode = null
  let envChange = ''
  let hooksChange = ''
  let hooksInPlugin = false
  if (args.settings) {
    const { data, existed } = await readConfigFile(args.settings)
    claudeExisted = existed
    if (!args.pluginDirExplicit) {
      // A zarvis plugin CLAUDE_CODE_PLUGIN_DIRS already loads is updated in place: a second zarvis@inline would conflict.
      const found = await existingPluginRoot(data, env)
      if (found && path.resolve(found) !== path.resolve(args.pluginDir)) {
        args.pluginDir = found
        log(`Using the zarvis plugin already on ${PLUGIN_DIRS_ENV}: ${found}`)
      }
    }
    plugin = pluginPaths(args.pluginDir)
    if (install) {
      skillMode = await chooseSkillMode(args, detect)
      log(`Claude Code skills: ${skillMode.mode} mode, ${skillMode.why}`)
      if (skillMode.warning) log(skillMode.warning)
    }
    const pluginMode = install && skillMode.mode === 'plugin'

    // CLAUDE_CODE_PLUGIN_DIRS widens what Claude Code loads, so setup adds it only with --write-env (and drops its own on the way out).
    let next = data
    if (pluginMode && args.writeEnv && !pluginEnvSource(data, {}, plugin.root)) {
      next = withPluginEnv(data, plugin.root)
      envChange = `env.${PLUGIN_DIRS_ENV}: ${showEnv(data.env?.[PLUGIN_DIRS_ENV])} -> ${showEnv(next.env[PLUGIN_DIRS_ENV])}`
    } else if (!pluginMode && pluginEnvSource(data, {}, plugin.root) === 'settings') {
      next = withoutPluginEnv(data, plugin.root)
      envChange = `env.${PLUGIN_DIRS_ENV}: ${showEnv(data.env[PLUGIN_DIRS_ENV])} -> ${showEnv(next.env?.[PLUGIN_DIRS_ENV])}`
    }

    // Hooks run from one place only. In plugin mode they move into the plugin once the settings env block
    // points at it (the desktop app reads that; a shell export may not reach it), else they stay put.
    hooksInPlugin = pluginMode && pluginEnvSource(next, {}, plugin.root) === 'settings'
    const hadHooks = JSON.stringify(removeHooks(next)) !== JSON.stringify(next)
    if (!install || hooksInPlugin) {
      const removed = removeHooks(next)
      if (hadHooks) {
        next = removed
        hooksChange = hooksInPlugin ? `Moved Zarvis hooks from ${args.settings} into ${plugin.hooksFile}` : `Removed Zarvis hooks in ${args.settings}`
      } else if (!install) log(`No Zarvis hooks in ${args.settings}`)
    } else if (hasHooks(next, HOOK_PATH)) {
      log(`Zarvis hooks already installed in ${args.settings}`)
    } else {
      next = addHooks(next, HOOK_PATH)
      hooksChange = `Installed Zarvis hooks in ${args.settings}`
    }
    if (pluginMode && !hooksInPlugin) {
      log(`Hooks stay in ${args.settings}: they move into the plugin only once ${PLUGIN_DIRS_ENV} in its env block names ${plugin.root} (--write-env), so no session is left without them.`)
    }
    if (next !== data && JSON.stringify(next) !== JSON.stringify(data)) claudeNext = next

    // Install one form of the skills and take out Zarvis's own copy of the other; uninstall takes out both.
    for (const def of SKILLS) claudeSkills.push(await planSkill(pluginMode ? 'uninstall' : args.mode, args.skillsDir, def))
    for (const def of SKILLS) pluginSkills.push(await planSkill(pluginMode ? 'install' : 'uninstall', plugin.skillsDir, def))
    pluginFiles.push(await planManifest(pluginMode, plugin, VERSION))
    pluginFiles.push(await planFile(hooksInPlugin, plugin.hooksFile, pluginHooksText(HOOK_PATH)))
    const primary = !install ? [...claudeSkills, ...pluginSkills] : pluginMode ? pluginSkills : claudeSkills
    for (const skill of primary) {
      if (skill.action === 'none' && (install || skill.dir.startsWith(args.skillsDir))) {
        log(install ? `${skill.name} skill already installed at ${skill.dest}` : `No ${skill.name} skill at ${skill.dest}`)
      }
    }
  }

  // --- 2. Plan Antigravity changes ---
  let agyNext = null
  let agyExisted = false
  const agySkills = []
  if (args.antigravityHooks) {
    const { data, existed } = await readConfigFile(args.antigravityHooks)
    agyExisted = existed
    for (const def of SKILLS) agySkills.push(await planSkill(args.mode, args.antigravitySkillsDir, def))
    if (install) {
      if (hasAntigravityHooks(data, ANTIGRAVITY_HOOK_PATH)) log(`Zarvis hooks already installed in ${args.antigravityHooks}`)
      else agyNext = addAntigravityHooks(data, ANTIGRAVITY_HOOK_PATH)
    } else {
      const removed = removeAntigravityHooks(data)
      if (JSON.stringify(removed) === JSON.stringify(data)) log(`No Zarvis hooks in ${args.antigravityHooks}`)
      else agyNext = removed
    }
    for (const skill of agySkills) {
      if (skill.action === 'none') {
        log(install ? `${skill.name} skill already installed at ${skill.dest}` : `No ${skill.name} skill at ${skill.dest}`)
      }
    }
  }

  // --- 3. Dry-run reporting ---
  if (args.dryRun) {
    if (claudeNext) log(`Would write ${args.settings}:\n${JSON.stringify(claudeNext, null, 2)}`)
    if (envChange) log(`Would change ${args.settings} ${envChange}`)
    if (hooksChange) log(`Would do: ${hooksChange}`)
    for (const skill of [...claudeSkills, ...pluginSkills]) {
      if (skill.action === 'write') log(`Would ${skill.backup ? 'back up and overwrite' : 'write'} ${skill.dest}`)
      if (skill.action === 'remove') log(`Would ${skill.backup ? 'back up and ' : ''}remove ${skill.dest}`)
    }
    for (const f of pluginFiles) if (f.action !== 'none') log(`Would ${f.action} ${f.file}`)
    if (agyNext) log(`Would write ${args.antigravityHooks}:\n${JSON.stringify(agyNext, null, 2)}`)
    for (const skill of agySkills) {
      if (skill.action === 'write') log(`Would ${skill.backup ? 'back up and overwrite' : 'write'} ${skill.dest}`)
      if (skill.action === 'remove') log(`Would ${skill.backup ? 'back up and ' : ''}remove ${skill.dest}`)
    }
    return 0
  }

  // --- 4. Apply changes ---
  const verb = install ? 'Installed' : 'Removed'

  // Plugin files are written before settings.json changes and removed after it, so a session starting in
  // between always finds the hooks in at least one place.
  const applyPluginFiles = async (action) => {
    for (const f of pluginFiles.filter((x) => x.action === action)) {
      await applyFile(f)
      log(`${action === 'write' ? 'Wrote' : 'Removed'} the plugin ${f.file === plugin.hooksFile ? 'hooks' : 'manifest'} ${f.file}`)
    }
  }
  await applyPluginFiles('write')
  if (claudeNext) {
    const backup = await writeConfigFile(args.settings, claudeNext, claudeExisted)
    if (hooksChange) log(hooksChange)
    if (envChange) log(`Changed ${args.settings} ${envChange}`)
    if (backup) log(`Backup of previous Claude settings: ${backup}`)
    if (install) log('New Claude Code sessions pick them up; sessions already open need a restart.')
  }
  for (const skill of [...claudeSkills, ...pluginSkills].filter((k) => k.action !== 'none')) {
    const backup = await applySkill(skill)
    log(`${skill.action === 'write' ? 'Installed' : 'Removed'} the ${skill.name} skill at ${skill.dest}`)
    if (backup) log(`Backup of previous skill: ${backup}`)
  }
  await applyPluginFiles('remove')
  if (plugin && !(install && skillMode.mode === 'plugin')) await pruneEmpty(plugin)
  if (install && skillMode?.mode === 'plugin') {
    const where = pluginEnvSource(claudeNext || (await readConfigFile(args.settings)).data, env, plugin.root)
    if (where) {
      log(`Claude Code loads the zarvis plugin from ${plugin.root} (${PLUGIN_DIRS_ENV} in the ${where === 'settings' ? `env block of ${args.settings}` : 'environment'}); its skills answer to zarvis:zarvis-worker and the like${hooksInPlugin ? ', and it carries the hooks' : ''}.`)
    }
    if (where !== 'settings') {
      log(`Point Claude Code at the plugin. Setup did not change ${PLUGIN_DIRS_ENV} (pass --write-env to let it, with a backup; the hooks then move into the plugin too):`)
      log(`  one session:  claude --plugin-dir ${JSON.stringify(plugin.root)}`)
      log(`  persistent:   add to the "env" block of ${args.settings}: ${JSON.stringify({ [PLUGIN_DIRS_ENV]: plugin.root })}`)
    }
    log(policyHint())
  }

  if (agyNext) {
    const backup = await writeConfigFile(args.antigravityHooks, agyNext, agyExisted)
    log(`${verb} Zarvis hooks in ${args.antigravityHooks}`)
    if (backup) log(`Backup of previous Antigravity hooks: ${backup}`)
    if (install) log('Antigravity sessions will pick up hooks on their next turn.')
  }
  for (const skill of agySkills.filter((k) => k.action !== 'none')) {
    const backup = await applySkill(skill)
    log(`${verb} the ${skill.name} skill at ${skill.dest}`)
    if (backup) log(`Backup of previous skill: ${backup}`)
  }

  return 0
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  run().then(
    (code) => process.exit(code),
    (err) => {
      console.error(`zarvis setup: ${err.message}`)
      process.exit(1)
    }
  )
}
