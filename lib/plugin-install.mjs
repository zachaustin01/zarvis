// Plugin install mode for `npm run setup` (#43): the three role skills packaged as one sideloaded plugin.
//
// Claude Code auto-loads each folder under ~/.claude/skills/ as a `<name>@skills-dir` plugin, but switches that
// scan off whenever managed settings define a marketplace allowlist (`strictKnownMarketplaces`) without the
// `{ "source": "skills-dir" }` sentinel. Hooks keep working there; skills silently never load. Plugin mode puts the
// same skills in one plugin that Claude Code loads from a plugin folder instead:
//
//   <root>/zarvis/.claude-plugin/plugin.json
//   <root>/zarvis/skills/zarvis-{interface,manager,worker}/SKILL.md
//
// pointed at with `claude --plugin-dir <root>` (one session) or CLAUDE_CODE_PLUGIN_DIRS (persistent; split on the
// OS path delimiter, absolute paths only). Skills then answer to `zarvis:zarvis-worker` as well as their triggers.
import fsp from 'node:fs/promises'
import path from 'node:path'
import { execFile } from 'node:child_process'

export const PLUGIN_NAME = 'zarvis'
export const PLUGIN_DIRS_ENV = 'CLAUDE_CODE_PLUGIN_DIRS'
export const SKILL_MODES = ['skills', 'plugin', 'auto']
export const SENTINEL = '{ "source": "skills-dir" }'

/** Paths inside a plugin root (the folder Claude Code is pointed at; each child is one plugin). */
export function pluginPaths(root) {
  const dir = path.join(root, PLUGIN_NAME)
  return { root, dir, manifestDir: path.join(dir, '.claude-plugin'), manifest: path.join(dir, '.claude-plugin', 'plugin.json'), skillsDir: path.join(dir, 'skills') }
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
 * Is Claude Code's ~/.claude/skills/ scan live? { on: true | false | null, why }.
 * 1. The behaviour check: `claude plugin details zarvis-interface` resolving to `zarvis-interface@skills-dir` proves it on.
 *    Not resolving proves nothing (some builds never resolve skills-dir plugins by bare name), so we go on.
 * 2. The file-delivered policy: a `strictKnownMarketplaces` allowlist without the skills-dir sentinel turns it off.
 * Policy delivered remotely or by MDM is invisible here: then `on` is null and the caller keeps the default.
 */
export async function detectSkillsDirScan({ probe = defaultProbe, readManaged = defaultReadManaged, managedFile = managedSettingsFile() } = {}) {
  const out = await probe().catch(() => null)
  if (out && /zarvis-interface@skills-dir/.test(out)) return { on: true, why: '`claude plugin details zarvis-interface` resolves to zarvis-interface@skills-dir, so the skills directory is scanned' }
  const managed = await readManaged(managedFile).catch(() => null)
  const list = managed?.strictKnownMarketplaces
  if (Array.isArray(list)) {
    if (list.some((e) => e && e.source === 'skills-dir')) return { on: true, why: `${managedFile} sets strictKnownMarketplaces with the skills-dir sentinel, so the skills directory is scanned` }
    return { on: false, why: `${managedFile} sets a strictKnownMarketplaces allowlist without the skills-dir sentinel, which switches off the ~/.claude/skills/ scan` }
  }
  const probed = out === null ? 'the claude CLI could not be run' : '`claude plugin details zarvis-interface` did not resolve'
  return { on: null, why: `${probed} and no marketplace allowlist was found in ${managedFile}; a policy delivered remotely or by MDM would not show here` }
}

/** Plan for the manifest: { action: 'write' | 'remove' | 'none', file, text }. */
export async function planManifest(want, { manifest }, version) {
  const current = await fsp.readFile(manifest, 'utf8').catch((err) => (err.code === 'ENOENT' ? null : Promise.reject(err)))
  const text = manifestText(version)
  if (want) return { action: current === text ? 'none' : 'write', file: manifest, text }
  return { action: current === null ? 'none' : 'remove', file: manifest, text }
}

export async function applyManifest(plan) {
  if (plan.action === 'write') {
    await fsp.mkdir(path.dirname(plan.file), { recursive: true })
    const tmp = `${plan.file}.${process.pid}.tmp`
    await fsp.writeFile(tmp, plan.text)
    await fsp.rename(tmp, plan.file)
  } else if (plan.action === 'remove') {
    await fsp.rm(plan.file)
  }
}

/** Remove the plugin's folders once empty, innermost first; anything still holding files stays. */
export async function pruneEmpty(paths) {
  for (const d of [paths.skillsDir, paths.manifestDir, paths.dir, paths.root]) await fsp.rmdir(d).catch(() => {})
}
