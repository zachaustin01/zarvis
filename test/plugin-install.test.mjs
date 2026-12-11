import test from 'node:test'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { run, render } from '../scripts/setup.mjs'
import { detectPolicy, policyEffects, pluginHooksText, withPluginEnv, withoutPluginEnv, envDirs, pluginEnvSource, PLUGIN_DIRS_ENV } from '../lib/plugin-install.mjs'
import { hasHooks, HOOK_EVENTS } from '../lib/hook-config.mjs'
import { fileURLToPath } from 'node:url'

const HOOK_PATH = fileURLToPath(new URL('../hooks/zarvis-hook.mjs', import.meta.url))
const policy = (over = {}) => async () => ({ skillsDir: null, settingsHooks: null, pluginHooks: null, reasons: [], unknown: 'test', ...over })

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
  const hooksFile = path.join(root, 'zarvis', 'hooks', 'hooks.json')
  const logs = []
  const go = (args, opts = {}) => run([...args, '--settings', settings], (l) => logs.push(l), { env: {}, detect: policy(), ...opts })
  return { dir, settings, loose, root, packaged, manifest, hooksFile, logs, run: go, json: async () => JSON.parse(await fsp.readFile(settings, 'utf8')) }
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
  assert.match(out, /strictPluginOnlyCustomization/)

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

test('--mode auto picks plugin when the policy blocks skills or settings.json hooks, skills otherwise, and says why (#43)', async () => {
  const off = await sandbox()
  await off.run(['--mode', 'auto'], { detect: policy({ skillsDir: false, reasons: ['allowlist without sentinel'] }) })
  assert.equal(await exists(off.packaged('zarvis-worker')), true)
  assert.equal(await exists(off.loose('zarvis-worker')), false)
  assert.match(off.logs[0], /plugin mode, --mode auto: allowlist without sentinel/)

  const hooksOff = await sandbox()
  await hooksOff.run(['--mode', 'auto'], { detect: policy({ settingsHooks: false, reasons: ['plugin-only hooks'] }) })
  assert.match(hooksOff.logs[0], /plugin mode, --mode auto: plugin-only hooks/)

  const on = await sandbox()
  await on.run(['--mode', 'auto'], { detect: policy({ skillsDir: true, reasons: ['resolves @skills-dir'] }) })
  assert.equal(await exists(on.loose('zarvis-worker')), true)
  assert.equal(await exists(on.root), false)
  assert.match(on.logs[0], /skills mode, --mode auto: resolves @skills-dir/)

  const unknown = await sandbox()
  await unknown.run(['--mode', 'auto'])
  assert.equal(await exists(unknown.loose('zarvis-worker')), true)
  assert.match(unknown.logs[0], /could not tell .*run: npm run setup -- --mode plugin --write-env/)

  // allowManagedHooksOnly: plugin hooks are skipped too, so no mode helps the hooks; say so loudly
  const managedOnly = await sandbox()
  await managedOnly.run(['--mode', 'auto'], { detect: policy({ settingsHooks: false, pluginHooks: false, reasons: ['x sets allowManagedHooksOnly, which skips the hooks in settings.json and in sideloaded plugins alike'] }) })
  assert.match(managedOnly.logs[0], /skills mode/)
  assert.match(managedOnly.logs[1], /^Warning: .*allowManagedHooksOnly.*cannot run in any install mode/)
})

test('--write-env adds the plugin root to CLAUDE_CODE_PLUGIN_DIRS with a backup; uninstall removes every form (#43)', async () => {
  const s = await sandbox({ env: { FOO: '1', [PLUGIN_DIRS_ENV]: '/other/plugins' } })
  await s.run(['--mode', 'plugin', '--write-env'])
  let settings = await s.json()
  assert.deepEqual(envDirs(settings.env[PLUGIN_DIRS_ENV]), ['/other/plugins', s.root])
  assert.equal(settings.env.FOO, '1')
  assert.equal(settings.hooks, undefined, 'hooks live in the plugin, not settings.json')
  assert.ok(await exists(s.hooksFile))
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
  assert.ok(s.logs.some((l) => l === `Would write ${s.hooksFile}`))
  assert.ok(s.logs.some((l) => l.startsWith(`Would change ${s.settings} env.${PLUGIN_DIRS_ENV}`)))
  await assert.rejects(s.run(['--mode', 'loose']), /--mode must be skills, plugin, auto/)
})

test('--mode auto picks plugin when settings.json hooks are configured but not firing, with no policy file to say why (#43)', async () => {
  const silent = async () => ({ silent: true, unmarked: [{ sessionId: 'x' }], claudeLast: 0 })
  const s = await sandbox()
  await s.run([]) // hooks in settings.json
  s.logs.length = 0
  await s.run(['--mode', 'auto', '--write-env'], { silentHooks: silent })
  assert.match(s.logs[0], /plugin mode, --mode auto: 1 Claude session\(s\) wrote a transcript .* hooks in settings.json are not running/)
  assert.ok(await exists(s.hooksFile))
  assert.equal((await s.json()).hooks, undefined)

  // No Zarvis hooks in settings.json (a fresh install): silence there says nothing about them
  const fresh = await sandbox()
  await fresh.run(['--mode', 'auto'], { silentHooks: silent })
  assert.match(fresh.logs[0], /skills mode, --mode auto could not tell/)
  // Firing fine: default kept
  const fine = await sandbox()
  await fine.run([])
  await fine.run(['--mode', 'auto'], { silentHooks: async () => ({ silent: false }) })
  assert.ok(fine.logs.some((l) => /skills mode, --mode auto could not tell/.test(l)))
})

/** A hand-built plugin root whose skills/zarvis-* are symlinks to `targets(name)`. */
async function linkedPlugin(root, targets) {
  await fsp.mkdir(path.join(root, 'zarvis', '.claude-plugin'), { recursive: true })
  await fsp.writeFile(path.join(root, 'zarvis', '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'zarvis' }))
  await fsp.mkdir(path.join(root, 'zarvis', 'skills'), { recursive: true })
  for (const n of NAMES) await fsp.symlink(targets(n), path.join(root, 'zarvis', 'skills', n))
}

test('setup run from a Claude session never touches the plugin root CLAUDE_CODE_PLUGIN_DIRS names in the real environment (#43)', async () => {
  const outside = await fsp.mkdtemp(path.join(os.tmpdir(), 'zarvis-outside-'))
  const targets = path.join(outside, 'targets')
  for (const n of NAMES) {
    await fsp.mkdir(path.join(targets, n), { recursive: true })
    await fsp.writeFile(path.join(targets, n, 'SKILL.md'), `---\nname: ${n}\n---\nmine\n`)
  }
  const realRoot = path.join(outside, 'plugins')
  await linkedPlugin(realRoot, (n) => path.join(targets, n))
  const snapshot = async () => {
    const out = []
    for (const n of NAMES) out.push((await fsp.lstat(path.join(realRoot, 'zarvis', 'skills', n))).isSymbolicLink(), await fsp.readFile(path.join(targets, n, 'SKILL.md'), 'utf8'))
    out.push((await fsp.readdir(path.join(realRoot, 'zarvis'))).sort().join(','))
    return out
  }
  const before = await snapshot()
  const prev = process.env[PLUGIN_DIRS_ENV]
  process.env[PLUGIN_DIRS_ENV] = realRoot // as Claude Code exports it into every shell it runs
  try {
    const s = await sandbox()
    const logs = []
    for (const args of [[], ['--mode', 'plugin', '--write-env'], ['uninstall']]) {
      await run([...args, '--settings', s.settings], (l) => logs.push(l), { detect: policy() }) // no env option: the real one is in play
    }
    assert.ok(!logs.some((l) => l.includes(outside)), logs.filter((l) => l.includes(outside)).join('\n'))
    assert.deepEqual(await snapshot(), before, 'nothing outside the test tree was changed')
  } finally {
    if (prev === undefined) delete process.env[PLUGIN_DIRS_ENV]
    else process.env[PLUGIN_DIRS_ENV] = prev
  }
})

test('an adopted plugin whose skills are symlinks to Zarvis skills gets real folders; other links are refused (#43)', async () => {
  const s = await sandbox()
  await s.run([]) // loose skills in <sandbox>/skills, the link targets
  const root = path.join(s.dir, 'private-plugins')
  await linkedPlugin(root, (n) => path.join(s.dir, 'skills', n))
  const settings = await s.json()
  await fsp.writeFile(s.settings, JSON.stringify({ ...settings, env: { [PLUGIN_DIRS_ENV]: root } }))

  await s.run(['--mode', 'plugin'])
  assert.ok(s.logs.some((l) => l === `Using the zarvis plugin already on ${PLUGIN_DIRS_ENV}: ${root}`))
  for (const n of NAMES) {
    const dir = path.join(root, 'zarvis', 'skills', n)
    assert.equal((await fsp.lstat(dir)).isDirectory(), true, `${n} is a real folder now`)
    assert.equal(await fsp.readFile(path.join(dir, 'SKILL.md'), 'utf8'), render(await fsp.readFile(SRC(n), 'utf8')))
    assert.equal(await exists(s.loose(n)), false, 'the loose copy it pointed at is gone, the plugin copy is not')
    assert.ok(s.logs.some((l) => l.startsWith(`Replaced the symlink ${dir} -> `)))
  }
  assert.ok(await exists(path.join(root, 'zarvis', 'hooks', 'hooks.json')), 'env names it, so the hooks moved in')

  // A link to something that is not a Zarvis skill is refused, and nothing changes
  const other = await sandbox()
  const odd = path.join(other.dir, 'odd')
  await fsp.mkdir(path.join(odd, 'elsewhere'), { recursive: true })
  await fsp.writeFile(path.join(odd, 'elsewhere', 'SKILL.md'), '---\nname: something-else\n---\n')
  const oroot = path.join(other.dir, 'pp')
  await linkedPlugin(oroot, () => path.join(odd, 'elsewhere'))
  await assert.rejects(other.run(['--mode', 'plugin', '--plugin-dir', oroot]), /symlink to something other than Zarvis's zarvis-interface skill/)
  assert.equal(await exists(other.settings), false)

  // A link named by frontmatter is adopted too; uninstall drops only the link, never its target
  const fm = await sandbox()
  const fmTargets = path.join(fm.dir, 'renamed')
  for (const n of NAMES) {
    await fsp.mkdir(path.join(fmTargets, `copy-${n}`), { recursive: true })
    await fsp.writeFile(path.join(fmTargets, `copy-${n}`, 'SKILL.md'), `---\nname: ${n}\ndescription: x\n---\n`)
  }
  const froot = path.join(fm.dir, 'pp')
  await linkedPlugin(froot, (n) => path.join(fmTargets, `copy-${n}`))
  await fm.run(['uninstall', '--plugin-dir', froot])
  for (const n of NAMES) {
    assert.equal(await exists(path.join(froot, 'zarvis', 'skills', n)), false)
    assert.ok(await exists(path.join(fmTargets, `copy-${n}`, 'SKILL.md')), 'target untouched')
  }
})

test('detectPolicy / policyEffects read the managed policy like Claude Code does (#43)', async () => {
  const resolves = async () => 'Plugin zarvis-interface@skills-dir\n  skills: 1'
  const missing = async () => 'Plugin "zarvis-interface" not found.'
  const read = (m) => async () => m
  assert.equal((await detectPolicy({ probe: resolves, readManaged: read({}) })).skillsDir, true)
  assert.equal((await detectPolicy({ probe: missing, readManaged: read({ strictKnownMarketplaces: [{ source: 'github', repo: 'acme/plugins' }] }) })).skillsDir, false)
  assert.equal((await detectPolicy({ probe: missing, readManaged: read({ strictKnownMarketplaces: [{ source: 'skills-dir' }] }) })).skillsDir, true)
  const none = await detectPolicy({ probe: missing, readManaged: read({}) })
  assert.deepEqual([none.skillsDir, none.settingsHooks, none.pluginHooks, none.reasons], [null, null, null, []])
  assert.match(none.unknown, /did not resolve/)
  assert.match((await detectPolicy({ probe: async () => null, readManaged: async () => null })).unknown, /could not be run/)

  const hooksOnly = policyEffects({ strictPluginOnlyCustomization: ['hooks'] })
  assert.deepEqual([hooksOnly.skillsDir, hooksOnly.settingsHooks, hooksOnly.pluginHooks], [null, false, null])
  const all = policyEffects({ strictPluginOnlyCustomization: true, strictKnownMarketplaces: [{ source: 'skills-dir' }] })
  assert.deepEqual([all.skillsDir, all.settingsHooks], [false, false], 'plugin-only skills wins over the sentinel')
  assert.deepEqual([policyEffects({ strictPluginOnlyCustomization: 'bogus' }).settingsHooks], [false], 'invalid counts as true')
  assert.equal(policyEffects({ strictPluginOnlyCustomization: false }).reasons.length, 0)
  const managed = policyEffects({ allowManagedHooksOnly: true })
  assert.deepEqual([managed.settingsHooks, managed.pluginHooks], [false, false])
  assert.equal(policyEffects({ disableAllHooks: true }).pluginHooks, false)
})

test('plugin hooks.json carries the same events and modes setup writes to settings.json, pointing at the clone (#43)', () => {
  const parsed = JSON.parse(pluginHooksText(HOOK_PATH))
  assert.ok(hasHooks({ hooks: parsed.hooks }, HOOK_PATH))
  assert.deepEqual(Object.keys(parsed.hooks).sort(), Object.keys(HOOK_EVENTS).sort())
  assert.equal(parsed.hooks.PreToolUse[1].hooks[0].timeout, 5)
  assert.equal(parsed.hooks.Notification[0].matcher, 'permission_prompt')
})

test('with the env set, plugin mode moves the hooks into the plugin and out of settings.json: one copy only (#43)', async () => {
  const s = await sandbox({ model: 'opus' })
  await s.run([]) // a default install first: hooks in settings.json
  assert.ok(hasHooks(await s.json(), HOOK_PATH))
  await s.run(['--mode', 'plugin', '--write-env'])
  const settings = await s.json()
  assert.equal(settings.hooks, undefined, 'no Zarvis hooks left in settings.json')
  assert.equal(settings.model, 'opus')
  assert.equal(await fsp.readFile(s.hooksFile, 'utf8'), pluginHooksText(HOOK_PATH))
  assert.ok(s.logs.some((l) => l === `Moved Zarvis hooks from ${s.settings} into ${s.hooksFile}`))
  assert.ok(s.logs.some((l) => /and it carries the hooks/.test(l)))

  // Re-running (env already in settings, no flag needed) changes nothing
  s.logs.length = 0
  await s.run(['--mode', 'plugin'])
  assert.ok(!s.logs.some((l) => /^(Installed|Removed|Wrote|Moved|Changed)/.test(l)), s.logs.join('\n'))

  // Back to the default: hooks return to settings.json and leave the plugin
  await s.run([])
  assert.ok(hasHooks(await s.json(), HOOK_PATH))
  assert.equal((await s.json()).env, undefined)
  assert.equal(await exists(s.root), false)
})

test('without the env set, plugin mode keeps the hooks in settings.json and writes no plugin hooks.json (#43)', async () => {
  const s = await sandbox()
  await s.run(['--mode', 'plugin'])
  assert.ok(hasHooks(await s.json(), HOOK_PATH))
  assert.equal(await exists(s.hooksFile), false)
  assert.ok(s.logs.some((l) => l.startsWith(`Hooks stay in ${s.settings}`)))
  // An env var only in the shell does not move them either: the desktop app may not see it
  const shell = await sandbox()
  await shell.run(['--mode', 'plugin'], { env: { [PLUGIN_DIRS_ENV]: shell.root } })
  assert.ok(hasHooks(await shell.json(), HOOK_PATH))
  assert.equal(await exists(shell.hooksFile), false)
})

test('a zarvis plugin CLAUDE_CODE_PLUGIN_DIRS already names is updated in place, not duplicated (#43)', async () => {
  const s = await sandbox()
  const other = path.join(s.dir, 'elsewhere')
  await run(['--mode', 'plugin', '--settings', s.settings, '--plugin-dir', other, '--write-env'], () => {}, { env: {}, detect: policy() })
  await s.run(['--mode', 'plugin'])
  assert.equal(await exists(s.root), false, 'no second plugin at the default root')
  assert.ok(s.logs.some((l) => l === `Using the zarvis plugin already on ${PLUGIN_DIRS_ENV}: ${other}`))
  assert.ok(await exists(path.join(other, 'zarvis', 'hooks', 'hooks.json')))
  assert.deepEqual(envDirs((await s.json()).env[PLUGIN_DIRS_ENV]), [other])
  // Uninstall finds it the same way
  await s.run(['uninstall'])
  assert.equal(await exists(other), false)
  assert.equal((await s.json()).env, undefined)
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
