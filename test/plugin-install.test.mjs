import test from 'node:test'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { run, render } from '../scripts/setup.mjs'
import { detectSkillsDirScan, withPluginEnv, withoutPluginEnv, envDirs, pluginEnvSource, PLUGIN_DIRS_ENV } from '../lib/plugin-install.mjs'

const NAMES = ['zarvis-interface', 'zarvis-manager', 'zarvis-worker']
const exists = (p) => fsp.access(p).then(() => true, () => false)
const SRC = (name) => new URL(`../skills/${name}/SKILL.md`, import.meta.url)

async function sandbox(settingsData) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'zarvis-plugin-'))
  const settings = path.join(dir, 'settings.json')
  if (settingsData) await fsp.writeFile(settings, JSON.stringify(settingsData))
  const loose = (n) => path.join(dir, 'skills', n, 'SKILL.md')
  const root = path.join(dir, 'zarvis-plugin')
  const packaged = (n) => path.join(root, 'zarvis', 'skills', n, 'SKILL.md')
  const manifest = path.join(root, 'zarvis', '.claude-plugin', 'plugin.json')
  const logs = []
  const go = (args, opts = {}) => run([...args, '--settings', settings], (l) => logs.push(l), { env: {}, detect: async () => ({ on: null, why: 'test' }), ...opts })
  return { dir, settings, loose, root, packaged, manifest, logs, run: go, json: async () => JSON.parse(await fsp.readFile(settings, 'utf8')) }
}

test('default mode is unchanged: loose skills in the skills dir, no plugin folder (#43)', async () => {
  const s = await sandbox()
  await s.run([])
  for (const n of NAMES) assert.equal(await fsp.readFile(s.loose(n), 'utf8'), render(await fsp.readFile(SRC(n), 'utf8')))
  assert.equal(await exists(s.root), false)
  assert.match(s.logs[0], /skills mode, the default/)
  assert.equal((await s.json()).env, undefined)
})

test('--mode plugin writes a plugin with a manifest and the three rendered skills, and leaves settings env alone (#43)', async () => {
  const s = await sandbox({ model: 'opus' })
  await s.run(['--mode', 'plugin'])
  const manifest = JSON.parse(await fsp.readFile(s.manifest, 'utf8'))
  assert.equal(manifest.name, 'zarvis')
  for (const n of NAMES) {
    assert.equal(await fsp.readFile(s.packaged(n), 'utf8'), render(await fsp.readFile(SRC(n), 'utf8')))
    assert.equal(await exists(s.loose(n)), false, 'no loose copy beside it')
  }
  const settings = await s.json()
  assert.equal(settings.env, undefined, 'CLAUDE_CODE_PLUGIN_DIRS is not written without --write-env')
  assert.equal(settings.model, 'opus')
  const out = s.logs.join('\n')
  assert.match(out, /plugin mode, asked for with --mode plugin/)
  assert.ok(out.includes(`claude --plugin-dir ${JSON.stringify(s.root)}`))
  assert.match(out, /CLAUDE_CODE_PLUGIN_DIRS/)
  assert.match(out, /"source": "skills-dir"/, 'mentions the allowlist sentinel as the smaller fix')

  // Re-running changes nothing
  s.logs.length = 0
  await s.run(['--mode=plugin'])
  assert.ok(!s.logs.some((l) => /^(Installed|Removed|Wrote)/.test(l)), s.logs.join('\n'))
})

test('switching modes keeps exactly one form of the skills (#43)', async () => {
  const s = await sandbox()
  await s.run([])
  await s.run(['--mode', 'plugin'])
  for (const n of NAMES) assert.deepEqual([await exists(s.loose(n)), await exists(s.packaged(n))], [false, true], n)
  await s.run([])
  for (const n of NAMES) assert.deepEqual([await exists(s.loose(n)), await exists(s.packaged(n))], [true, false], n)
  assert.equal(await exists(s.root), false, 'the empty plugin folders are pruned')
})

test('--mode auto picks plugin when the scan is off, skills when it is on or unknown, and says why (#43)', async () => {
  const off = await sandbox()
  await off.run(['--mode', 'auto'], { detect: async () => ({ on: false, why: 'allowlist without sentinel' }) })
  assert.equal(await exists(off.packaged('zarvis-worker')), true)
  assert.equal(await exists(off.loose('zarvis-worker')), false)
  assert.match(off.logs[0], /plugin mode, --mode auto: allowlist without sentinel/)

  const on = await sandbox()
  await on.run(['--mode', 'auto'], { detect: async () => ({ on: true, why: 'resolves @skills-dir' }) })
  assert.equal(await exists(on.loose('zarvis-worker')), true)
  assert.equal(await exists(on.root), false)
  assert.match(on.logs[0], /skills mode, --mode auto: resolves @skills-dir/)

  const unknown = await sandbox()
  await unknown.run(['--mode', 'auto'])
  assert.equal(await exists(unknown.loose('zarvis-worker')), true)
  assert.match(unknown.logs[0], /could not tell .*rerun with --mode plugin/)
})

test('--write-env adds the plugin root to CLAUDE_CODE_PLUGIN_DIRS with a backup; uninstall removes every form (#43)', async () => {
  const s = await sandbox({ env: { FOO: '1', [PLUGIN_DIRS_ENV]: '/other/plugins' } })
  await s.run(['--mode', 'plugin', '--write-env'])
  let settings = await s.json()
  assert.deepEqual(envDirs(settings.env[PLUGIN_DIRS_ENV]), ['/other/plugins', s.root])
  assert.equal(settings.env.FOO, '1')
  assert.ok(settings.hooks?.Stop, 'hooks installed in the same write')
  assert.ok((await fsp.readdir(s.dir)).some((f) => f.startsWith('settings.json.zarvis-backup')))
  assert.ok(s.logs.some((l) => l.startsWith(`Changed ${s.settings} env.${PLUGIN_DIRS_ENV}`)))
  assert.ok(s.logs.some((l) => /Claude Code loads the zarvis plugin/.test(l)))

  // Already configured: nothing more to write
  s.logs.length = 0
  await s.run(['--mode', 'plugin', '--write-env'])
  assert.ok(!s.logs.some((l) => l.startsWith('Changed')))

  await s.run(['uninstall'])
  settings = await s.json()
  assert.deepEqual(settings.env, { FOO: '1', [PLUGIN_DIRS_ENV]: '/other/plugins' })
  assert.equal(settings.hooks, undefined)
  assert.equal(await exists(s.root), false)
  for (const n of NAMES) assert.equal(await exists(s.loose(n)), false)
})

test('uninstall removes a plugin install without touching the skills dir it never used (#43)', async () => {
  const s = await sandbox()
  await s.run(['--mode', 'plugin'])
  await s.run(['uninstall'])
  assert.equal(await exists(s.root), false)
  assert.ok(s.logs.some((l) => /Removed the plugin manifest/.test(l)))
})

test('--mode plugin --dry-run writes nothing; a bad --mode is refused (#43)', async () => {
  const s = await sandbox()
  await s.run(['--mode', 'plugin', '--dry-run', '--write-env'])
  assert.equal(await exists(s.settings), false)
  assert.equal(await exists(s.root), false)
  assert.ok(s.logs.some((l) => l === `Would write ${s.manifest}`))
  assert.ok(s.logs.some((l) => l.startsWith(`Would change ${s.settings} env.${PLUGIN_DIRS_ENV}`)))
  await assert.rejects(s.run(['--mode', 'loose']), /--mode must be skills, plugin, auto/)
})

test('detectSkillsDirScan: the behaviour check proves it on; a file allowlist decides it; otherwise unknown (#43)', async () => {
  const resolves = async () => 'Plugin zarvis-interface@skills-dir\n  skills: 1'
  const missing = async () => 'Plugin "zarvis-interface" not found.'
  assert.equal((await detectSkillsDirScan({ probe: resolves, readManaged: async () => ({ strictKnownMarketplaces: [] }) })).on, true)
  assert.equal((await detectSkillsDirScan({ probe: missing, readManaged: async () => ({ strictKnownMarketplaces: [{ source: 'github', repo: 'acme/plugins' }] }) })).on, false)
  assert.equal((await detectSkillsDirScan({ probe: missing, readManaged: async () => ({ strictKnownMarketplaces: [{ source: 'skills-dir' }] }) })).on, true)
  const none = await detectSkillsDirScan({ probe: missing, readManaged: async () => ({}) })
  assert.equal(none.on, null)
  assert.match(none.why, /did not resolve/)
  assert.match((await detectSkillsDirScan({ probe: async () => null, readManaged: async () => null })).why, /could not be run/)
})

test('plugin env helpers keep other folders and do not mutate input (#43)', () => {
  const root = '/z/plugin'
  const before = { env: { [PLUGIN_DIRS_ENV]: '/a' } }
  const after = withPluginEnv(before, root)
  assert.deepEqual(envDirs(after.env[PLUGIN_DIRS_ENV]), ['/a', root])
  assert.equal(before.env[PLUGIN_DIRS_ENV], '/a')
  assert.equal(withPluginEnv(after, root), after, 'idempotent')
  assert.equal(pluginEnvSource(after, {}, root), 'settings')
  assert.equal(pluginEnvSource({}, { [PLUGIN_DIRS_ENV]: root }, root), 'environment')
  assert.deepEqual(withoutPluginEnv(after, root), before)
  assert.deepEqual(withoutPluginEnv(withPluginEnv({}, root), root), {})
})
