// Everything the server does to the desktop: open a link, an app or a file, fill the clipboard, and (only when
// allowed) type into Antigravity. Arguments go to execFile as argv; no shell. ZARVIS_DRY_OPEN=1 does none of it.
import path from 'node:path'
import { execFile } from 'node:child_process'

export const DRY_OPEN = process.env.ZARVIS_DRY_OPEN === '1' // report what would be opened instead of opening it

const run = (cmd, args) => new Promise((resolve, reject) => execFile(cmd, args, { timeout: 10000 }, (err) => (err ? reject(err) : resolve())))
const byPlatform = ({ darwin, win32, other }) => (process.platform === 'darwin' ? darwin : process.platform === 'win32' ? win32 : other)

export function openUrl(url) {
  if (DRY_OPEN) return Promise.resolve()
  return run(...byPlatform({ darwin: ['open', [url]], win32: ['rundll32', ['url.dll,FileProtocolHandler', url]], other: ['xdg-open', [url]] }))
}

/** Open a file with its default app, or show it in the file manager (`reveal`). */
export function openPath(file, mode) {
  if (DRY_OPEN) return Promise.resolve()
  const reveal = mode === 'reveal'
  return run(...byPlatform({ darwin: ['open', reveal ? ['-R', file] : [file]], win32: ['explorer', [reveal ? `/select,${file}` : file]], other: ['xdg-open', [reveal ? path.dirname(file) : file]] }))
}

/** macOS only; elsewhere, and with nothing to copy, it does nothing. Never rejects. */
function copyToClipboard(text) {
  if (!text || process.platform !== 'darwin') return Promise.resolve()
  return new Promise((resolve) => execFile('pbcopy', [], () => resolve()).stdin.end(text))
}

function openAntigravity(folder) {
  const args = folder ? [folder] : []
  return run(...byPlatform({ darwin: ['open', ['-a', 'Antigravity', ...args]], win32: ['cmd.exe', ['/c', 'start', 'antigravity', ...args]], other: ['antigravity', args] }))
}

const inAntigravity = (delay, steps) => `
tell application "Antigravity" to activate
delay ${delay}
tell application "System Events"
  tell process "Antigravity"
${steps.map((s) => `    ${s}`).join('\n')}
  end tell
end tell
`
// Cmd+N (key code 45) starts a new conversation, Cmd+V (key code 9) pastes the prompt.
const newConversation = (prompt) => inAntigravity(0.5, ['key code 45 using {command down}', ...(prompt ? ['delay 0.5', 'key code 9 using {command down}'] : [])])
// Cmd+K (key code 40) opens search, Cmd+V pastes the title, Enter (key code 36) selects it.
const searchConversation = (title) => inAntigravity(0.4, ['key code 40 using {command down}', ...(title ? ['delay 0.35', 'key code 9 using {command down}', 'delay 0.35', 'key code 36'] : [])])

const result = (keystrokesUsed = false, keystrokeFailed = false) => ({ ok: true, keystrokesUsed, keystrokeFailed })

/**
 * `text` to the clipboard, then Antigravity: driven by `script` when keystrokes are allowed (macOS), else just opened.
 * Without the AppleScript keystroke permission it falls back to opening the app.
 */
async function intoAntigravity(text, script, folder, allowKeystrokes) {
  if (DRY_OPEN) return result(Boolean(allowKeystrokes))
  if (process.platform !== 'darwin' || !allowKeystrokes) {
    await Promise.all([openAntigravity(folder), copyToClipboard(text)])
    return result()
  }
  await copyToClipboard(text)
  try {
    await run('osascript', ['-e', script(text)])
    return result(true)
  } catch {
    await openAntigravity(folder).catch(() => {})
    return result(true, true)
  }
}

/** Bring up an existing Antigravity conversation: it has no deep link that works, so search for its title. */
export const openAntigravitySession = (title, folder, allowKeystrokes = false) => intoAntigravity(title, searchConversation, folder, allowKeystrokes)

/** A new session from its deep link; Antigravity gets the prompt by clipboard (and keystrokes, when allowed). */
export async function openNewSession(link, runtime, folder, prompt, allowKeystrokes = false) {
  if (DRY_OPEN) return result(Boolean(allowKeystrokes))
  if (runtime === 'antigravity') return intoAntigravity(prompt, newConversation, folder, allowKeystrokes)
  await openUrl(link)
  return result()
}
