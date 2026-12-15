// Plugin install mode for `npm run setup` (#43): the role skills, and the lifecycle hooks, as one sideloaded plugin.
//
// Managed policy can switch off the places Zarvis normally installs into, silently:
//   - `strictKnownMarketplaces` without the `{ "source": "skills-dir" }` sentinel stops the ~/.claude/skills/ scan;
//   - `strictPluginOnlyCustomization` (true, or a list naming "skills" / "hooks") blocks ~/.claude/skills/ and the
//     hooks in settings.json, while plugins still load.
// Plugin mode puts the same skills, and (once Claude Code is pointed at the plugin) the same hooks, in one plugin:
//
//   <root>/zarvis/.claude-plugin/plugin.json
//   <root>/zarvis/skills/zarvis-{interface,manager,worker}/SKILL.md
//   <root>/zarvis/hooks/hooks.json
//
// `allowManagedHooksOnly` (or a managed `disableAllHooks`) skips plugin hooks too; no install mode helps there.
//
// pointed at with `claude --plugin-dir <root>` (one session) or CLAUDE_CODE_PLUGIN_DIRS (persistent; split on the
// OS path delimiter, absolute paths only). Skills then answer to `zarvis:zarvis-worker` as well as their triggers.
import fsp from 'node:fs/promises'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { addHooks } from './hook-config.mjs'

export const PLUGIN_NAME = 'zarvis'
export const PLUGIN_DIRS_ENV = 'CLAUDE_CODE_PLUGIN_DIRS'
export const SKILL_MODES = ['skills', 'plugin', 'auto']
export const SENTINEL = '{ "source": "skills-dir" }'

/** Paths inside a plugin root (the folder Claude Code is pointed at; each child is one plugin). */
export function pluginPaths(root) {
  const dir = path.join(root, PLUGIN_NAME)
  return {
    root,
    dir,
    manifestDir: path.join(dir, '.claude-plugin'),
    manifest: path.join(dir, '.claude-plugin', 'plugin.json'),
    skillsDir: path.join(dir, 'skills'),
    hooksDir: path.join(dir, 'hooks'),
    hooksFile: path.join(dir, 'hooks', 'hooks.json'),
  }
}

/** The plugin's hooks/hooks.json: the very entries setup writes to settings.json, pointing at the clone's hook script. */
export function pluginHooksText(hookPath) {
  return `${JSON.stringify({ description: 'Zarvis lifecycle hooks (blocked / working / idle signals, role tags, checkout claims).', hooks: addHooks({}, hookPath).hooks }, null, 2)}\n`
}

/** Is `dir` a plugin root holding a zarvis plugin? */
export async function holdsZarvisPlugin(dir) {
  try {
    return JSON.parse(await fsp.readFile(pluginPaths(dir).manifest, 'utf8'))?.name === PLUGIN_NAME
  } catch {
    return false
  }
}

/**
 * A plugin root already holding a zarvis plugin that CLAUDE_CODE_PLUGIN_DIRS names (settings env block first, then
 * the environment), or ''. Setup updates that one in place: a second `zarvis@inline` would conflict.
 */
export async function existingPluginRoot(settings, env) {
  for (const d of [...envDirs(settings?.env?.[PLUGIN_DIRS_ENV]), ...envDirs(env?.[PLUGIN_DIRS_ENV])]) {
    if (path.isAbsolute(d) && (await holdsZarvisPlugin(d))) return d
  }
  return ''
}

export function manifestText(version = '0.0.0') {
  return `${JSON.stringify({ name: PLUGIN_NAME, version, description: 'Zarvis role skills: interface, manager and worker sessions.' }, null, 2)}\n`
}

/** The folders a CLAUDE_CODE_PLUGIN_DIRS value names. */
export const envDirs = (value) => String(value || '').split(path.delimiter).map((s) => s.trim()).filter(Boolean)

const sameDir = (a, b) => path.resolve(a) === path.resolve(b)

/** Is `root` already on CLAUDE_CODE_PLUGIN_DIRS, in the settings' env block or the process environment? Returns where, or ''. */
export function pluginEnvSource(settings, env, root) {
  if (envDirs(settings?.env?.[PLUGIN_DIRS_ENV]).some((d) => sameDir(d, root))) return 'settings'
  if (envDirs(env?.[PLUGIN_DIRS_ENV]).some((d) => sameDir(d, root))) return 'environment'
  return ''
}

/** Settings with `root` appended to env.CLAUDE_CODE_PLUGIN_DIRS (other folders kept). Input not mutated. */
export function withPluginEnv(settings, root) {
  const dirs = envDirs(settings?.env?.[PLUGIN_DIRS_ENV])
  if (dirs.some((d) => sameDir(d, root))) return settings
  return { ...settings, env: { ...(settings?.env || {}), [PLUGIN_DIRS_ENV]: [...dirs, root].join(path.delimiter) } }
}

/** Settings without `root` on env.CLAUDE_CODE_PLUGIN_DIRS; drops the key, then an empty env block. Input not mutated. */
export function withoutPluginEnv(settings, root) {
  const dirs = envDirs(settings?.env?.[PLUGIN_DIRS_ENV])
  if (!dirs.some((d) => sameDir(d, root))) return settings
  const rest = dirs.filter((d) => !sameDir(d, root))
  const env = { ...settings.env }
  if (rest.length) env[PLUGIN_DIRS_ENV] = rest.join(path.delimiter)
  else delete env[PLUGIN_DIRS_ENV]
  const out = { ...settings, env }
  if (!Object.keys(env).length) delete out.env
  return out
}

/** Where Claude Code reads file-delivered managed settings on this platform. */
export function managedSettingsFile(platform = process.platform) {
  if (platform === 'darwin') return '/Library/Application Support/ClaudeCode/managed-settings.json'
  if (platform === 'win32') return 'C:\\Program Files\\ClaudeCode\\managed-settings.json'
  return '/etc/claude-code/managed-settings.json'
}

/** Behaviour check: what `claude plugin details zarvis-interface` prints, or null when the CLI cannot be run. */
export function defaultProbe() {
  return new Promise((resolve) => {
    execFile('claude', ['plugin', 'details', 'zarvis-interface'], { timeout: 20_000, windowsHide: true }, (err, stdout, stderr) => {
      if (err && err.code === 'ENOENT') return resolve(null)
      resolve(`${stdout || ''}${stderr || ''}`)
    })
  })
}

/** The parsed managed settings file, {} when there is none, or null when it cannot be read or parsed. */
export async function defaultReadManaged(file = managedSettingsFile()) {
  let text
  try {
    text = await fsp.readFile(file, 'utf8')
  } catch (err) {
    return err.code === 'ENOENT' ? {} : null
  }
  try {
    const data = JSON.parse(text)
    return data && typeof data === 'object' ? data : null
  } catch {
    return null
  }
}

/**
 * What the file-delivered managed policy does to each place Zarvis can install into. Each of `skillsDir`,
 * `settingsHooks` and `pluginHooks` is false (blocked), true (explicitly allowed) or null (the policy says nothing).
 * Mirrors Claude Code's own reading: an invalid strictPluginOnlyCustomization counts as `true`.
 */
export function policyEffects(managed, file = managedSettingsFile()) {
  const out = { skillsDir: null, settingsHooks: null, pluginHooks: null, reasons: [] }
  if (!managed || typeof managed !== 'object') return out
  const spoc = managed.strictPluginOnlyCustomization
  if (spoc !== undefined && spoc !== false) {
    const surfaces = Array.isArray(spoc) ? spoc : ['skills', 'agents', 'hooks', 'mcp']
    if (surfaces.includes('skills')) {
      out.skillsDir = false
      out.reasons.push(`${file} sets strictPluginOnlyCustomization for skills, which blocks ~/.claude/skills/`)
    }
    if (surfaces.includes('hooks')) {
      out.settingsHooks = false
      out.reasons.push(`${file} sets strictPluginOnlyCustomization for hooks, which blocks the hooks in settings.json (plugin hooks still run)`)
    }
  }
  const list = managed.strictKnownMarketplaces
  if (Array.isArray(list) && out.skillsDir !== false) {
    if (list.some((e) => e && e.source === 'skills-dir')) {
      out.skillsDir = true
      out.reasons.push(`${file} sets strictKnownMarketplaces with the skills-dir sentinel, so the skills directory is scanned`)
    } else {
      out.skillsDir = false
      out.reasons.push(`${file} sets a strictKnownMarketplaces allowlist without the skills-dir sentinel, which switches off the ~/.claude/skills/ scan`)
    }
  }
  if (managed.allowManagedHooksOnly === true || managed.disableAllHooks === true) {
    const key = managed.disableAllHooks === true ? 'disableAllHooks' : 'allowManagedHooksOnly'
    out.settingsHooks = false
    out.pluginHooks = false
    out.reasons.push(`${file} sets ${key}, which skips the hooks in settings.json and in sideloaded plugins alike`)
  }
  return out
}

/**
 * The policy as it affects Zarvis: policyEffects of the managed settings file, plus the behaviour check
 * (`claude plugin details zarvis-interface` resolving to `zarvis-interface@skills-dir` proves the skills dir is scanned).
 * Not resolving proves nothing (some builds never resolve skills-dir plugins by bare name).
 */
export async function detectPolicy({ probe = defaultProbe, readManaged = defaultReadManaged, managedFile = managedSettingsFile() } = {}) {
  const out = await probe().catch(() => null)
  const managed = await readManaged(managedFile).catch(() => null)
  const effects = policyEffects(managed, managedFile)
  if (out && /zarvis-interface@skills-dir/.test(out)) {
    effects.skillsDir = true
    effects.reasons.unshift('`claude plugin details zarvis-interface` resolves to zarvis-interface@skills-dir, so the skills directory is scanned')
  }
  const probed = out === null ? 'the claude CLI could not be run' : '`claude plugin details zarvis-interface` did not resolve'
  effects.unknown = `${probed} and ${managedFile} names none of the policies that matter; a policy delivered remotely or by MDM would not show here`
  return effects
}

/** Plan for one file the plugin owns: { action: 'write' | 'remove' | 'none', file, text }. */
export async function planFile(want, file, text) {
  const current = await fsp.readFile(file, 'utf8').catch((err) => (err.code === 'ENOENT' ? null : Promise.reject(err)))
  if (want) return { action: current === text ? 'none' : 'write', file, text }
  return { action: current === null ? 'none' : 'remove', file, text }
}

/** Plan for the manifest. */
export const planManifest = (want, { manifest }, version) => planFile(want, manifest, manifestText(version))

export async function applyFile(plan) {
  if (plan.action === 'write') {
    await fsp.mkdir(path.dirname(plan.file), { recursive: true })
    const tmp = `${plan.file}.${process.pid}.tmp`
    await fsp.writeFile(tmp, plan.text)
    await fsp.rename(tmp, plan.file)
  } else if (plan.action === 'remove') {
    await fsp.rm(plan.file)
  }
}
export const applyManifest = applyFile

/** Remove the plugin's folders once empty, innermost first; anything still holding files stays. */
export async function pruneEmpty(paths) {
  for (const d of [paths.skillsDir, paths.hooksDir, paths.manifestDir, paths.dir, paths.root]) await fsp.rmdir(d).catch(() => {})
}
