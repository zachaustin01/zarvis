// Setup must write through a symlinked config file and keep its mode (a 0600 settings.json in a dotfiles repo).
import test from 'node:test'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { run } from '../scripts/setup.mjs'
import { applyFile } from '../lib/plugin-install.mjs'

const skip = process.platform === 'win32' && 'POSIX modes and symlinks'
const tmpdir = () => fsp.mkdtemp(path.join(os.tmpdir(), 'zarvis-write-'))
const mode = async (f) => (await fsp.stat(f)).mode & 0o777
const isLink = async (f) => (await fsp.lstat(f)).isSymbolicLink()
const backups = async (dir) => (await fsp.readdir(dir)).filter((f) => f.includes('zarvis-backup')).map((f) => path.join(dir, f))

/** `link` -> a 0600 file holding `text`, in a separate "dotfiles" folder, through a relative link. */
async function linked(dir, name, text) {
  const target = path.join(dir, 'dotfiles', name)
  const link = path.join(dir, 'config', name)
  await fsp.mkdir(path.dirname(target), { recursive: true })
  await fsp.mkdir(path.dirname(link), { recursive: true })
  await fsp.writeFile(target, text)
  await fsp.chmod(target, 0o600)
  await fsp.symlink(path.relative(path.dirname(link), target), link)
  return { link, target }
}

test('a symlinked 0600 settings.json stays a link, its target is updated and modes are kept', { skip }, async () => {
  const dir = await tmpdir()
  const original = '{"model":"opus"}'
  const { link, target } = await linked(dir, 'settings.json', original)

  await run(['--settings', link], () => {})
  assert.equal(await isLink(link), true)
  assert.equal(await mode(target), 0o600)
  const installed = JSON.parse(await fsp.readFile(target, 'utf8'))
  assert.equal(installed.model, 'opus')
  assert.ok(installed.hooks.Stop)

  const [backup] = await backups(path.dirname(link))
  assert.equal(await isLink(backup), false, 'a copy of the contents, not another link')
  assert.equal(await mode(backup), 0o600)
  assert.equal(await fsp.readFile(backup, 'utf8'), original)
  assert.deepEqual(await fsp.readdir(path.dirname(target)), ['settings.json'], 'no backup or tmp file in the dotfiles folder')

  await run(['uninstall', '--settings', link], () => {})
  assert.equal(await isLink(link), true)
  assert.equal(await mode(target), 0o600)
  assert.equal(JSON.parse(await fsp.readFile(target, 'utf8')).hooks, undefined)
})

test('a dangling settings.json link creates its target instead of replacing the link', { skip }, async () => {
  const dir = await tmpdir()
  const link = path.join(dir, 'settings.json')
  const target = path.join(dir, 'dotfiles', 'settings.json')
  await fsp.symlink(path.join('dotfiles', 'settings.json'), link)

  await run(['--settings', link], () => {})
  assert.equal(await isLink(link), true)
  assert.ok(JSON.parse(await fsp.readFile(target, 'utf8')).hooks.Stop)
})

test('a symlinked 0600 Antigravity hooks.json is written through too', { skip }, async () => {
  const dir = await tmpdir()
  const { link, target } = await linked(dir, 'hooks.json', '{}')

  await run(['--antigravity-hooks', link, '--antigravity-skills-dir', path.join(dir, 'skills')], () => {})
  assert.equal(await isLink(link), true)
  assert.equal(await mode(target), 0o600)
  assert.ok(JSON.parse(await fsp.readFile(target, 'utf8')).zarvis)
  assert.equal(await mode((await backups(path.dirname(link)))[0]), 0o600)
})

test('an overwritten SKILL.md and its backup keep the file mode', { skip }, async () => {
  const dir = await tmpdir()
  const dest = path.join(dir, 'skills', 'zarvis-worker', 'SKILL.md')
  await fsp.mkdir(path.dirname(dest), { recursive: true })
  await fsp.writeFile(dest, 'my edits')
  await fsp.chmod(dest, 0o600)

  await run(['--settings', path.join(dir, 'settings.json')], () => {})
  assert.equal(await mode(dest), 0o600)
  assert.equal(await mode((await backups(path.dirname(dest)))[0]), 0o600)
})

test('a symlinked plugin file is written through', { skip }, async () => {
  const dir = await tmpdir()
  const { link, target } = await linked(dir, 'hooks.json', 'old')
  await applyFile({ action: 'write', file: link, text: 'new' })
  assert.equal(await isLink(link), true)
  assert.equal(await fsp.readFile(target, 'utf8'), 'new')
  assert.equal(await mode(target), 0o600)
})

test('setup with the default paths, under a temporary HOME, keeps the link and mode', { skip }, async () => {
  const home = await tmpdir()
  const target = path.join(home, 'dotfiles', 'settings.json')
  const link = path.join(home, '.claude', 'settings.json')
  await fsp.mkdir(path.dirname(target), { recursive: true })
  await fsp.mkdir(path.dirname(link), { recursive: true })
  await fsp.writeFile(target, '{}')
  await fsp.chmod(target, 0o600)
  await fsp.symlink(target, link)

  // A bare environment, so nothing from the real setup (CLAUDE_SETTINGS, ZARVIS_HOME, ...) reaches the run.
  const script = fileURLToPath(new URL('../scripts/setup.mjs', import.meta.url))
  await promisify(execFile)(process.execPath, [script], { env: { PATH: process.env.PATH, HOME: home } })
  assert.equal(await isLink(link), true)
  assert.equal(await mode(target), 0o600)
  assert.ok(JSON.parse(await fsp.readFile(target, 'utf8')).hooks.Stop)
})
