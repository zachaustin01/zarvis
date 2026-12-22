// Atomic replace for files the user may own: settings.json, hooks.json, skills and plugin files.
// A plain write-then-rename would turn a symlink (a dotfiles checkout) into a regular file, leaving its
// target stale, and would give a 0600 file the umask's default mode.
import fsp from 'node:fs/promises'
import path from 'node:path'

/** The file a write to `file` should land in: the end of its symlink chain, which need not exist yet. */
async function writeTarget(file) {
  try {
    return await fsp.realpath(file)
  } catch (err) {
    if (err.code !== 'ENOENT') throw err
  }
  const link = await fsp.readlink(file).catch(() => null)
  if (link === null) return file
  // A dangling link: relative targets resolve from the folder the link really sits in.
  return writeTarget(path.resolve(await fsp.realpath(path.dirname(file)), link))
}

/** Replace `file` with `text`, writing through symlinks and keeping an existing file's mode. */
export async function writeFileKeeping(file, text) {
  const target = await writeTarget(file)
  const mode = await fsp.stat(target).then((st) => st.mode & 0o7777, (err) => (err.code === 'ENOENT' ? null : Promise.reject(err)))
  await fsp.mkdir(path.dirname(target), { recursive: true })
  const tmp = `${target}.${process.pid}.tmp`
  await fsp.writeFile(tmp, text, mode === null ? {} : { mode })
  if (mode !== null) await fsp.chmod(tmp, mode) // the umask, or a leftover tmp file, may have changed it
  await fsp.rename(tmp, target)
}
