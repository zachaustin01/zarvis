// Session links: ~/.zarvis/links/<sessionId>.json, written by `npm run link` (lib/links-cli.mjs) and read by the
// server to show chips on a session's card. A link is { url, label }. URLs are untrusted (an agent chose them), so
// everything is validated on write AND on read; a bad entry, a corrupt file or a missing one just yields no links.
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import os from 'node:os'
import { SAFE_ID } from './markers.mjs'
import { withLock, writeAtomic, readJsonStrict } from './store.mjs'
import { shellSegments } from './claims.mjs'
import { toolSucceeded, responseText } from './events.mjs'

export const MAX_LINKS = 8
export const MAX_URL = 300
export const MAX_LABEL = 60

// eslint-disable-next-line no-control-regex
const BAD_CHARS = /[\s\u0000-\u001f\u007f-\u009f\u2028\u2029\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/

/**
 * The normalised URL, or '' when it is not safe to link to: wrong scheme, credentials, whitespace/control characters,
 * too long. http(s) only, plus `file:///absolute/path` (no host): a file link is never navigated to by the browser;
 * the server opens it on request (see openPlan).
 */
export function cleanUrl(raw) {
  if (typeof raw !== 'string' || !raw || raw.length > MAX_URL || BAD_CHARS.test(raw)) return ''
  let u
  try {
    u = new URL(raw)
  } catch {
    return ''
  }
  if (u.protocol === 'file:') {
    if (u.hostname || u.username || u.password || u.search || u.hash || /%00|%2f|%5c/i.test(u.pathname) || u.pathname.length < 2) return ''
  } else if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password || !u.hostname) return ''
  return u.href.length <= MAX_URL && !BAD_CHARS.test(u.href) ? u.href : ''
}

/** One line, at most MAX_LABEL characters. */
export function cleanLabel(raw) {
  // eslint-disable-next-line no-control-regex
  return String(raw ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\s]+/g, ' ').trim().slice(0, MAX_LABEL).trim()
}

export const isFileUrl = (url) => typeof url === 'string' && url.startsWith('file:///')

const hostOf = (url) => (isFileUrl(url) ? path.basename(fileURLToPath(url)) || 'file' : new URL(url).host)

/** A `file:` URL for a path the user or agent typed: absolute, `~/…` or relative to `cwd`; null when it is not a path. */
export function fileUrlOf(arg, cwd = process.cwd(), home = os.homedir()) {
  const s = String(arg ?? '')
  if (!/^(\/|~\/|\.\.?\/)/.test(s) || s.includes('\0')) return null
  return pathToFileURL(s.startsWith('~/') ? path.join(home, s.slice(2)) : path.resolve(cwd, s)).href
}

// Opening a file runs whatever the OS associates with it (a .command or .app would execute), so only plain
// documents are opened; anything else is shown in the file manager instead.
const OPENABLE = new Set(['.html', '.htm', '.pdf', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.md', '.txt', '.csv', '.tsv', '.json', '.log', '.mp4', '.mov', '.mp3', '.wav'])

/** 'open' for a plain document, 'reveal' for anything that could execute; judged on the path it is given, so call it on a symlink's real target too. */
export const modeFor = (file) => (OPENABLE.has(path.extname(file).toLowerCase()) ? 'open' : 'reveal')

/** What to do for a `file:` link: { path, mode: 'open' | 'reveal' } (reveal = show it in the file manager), or null. */
export function openPlan(url) {
  const clean = cleanUrl(url)
  if (!isFileUrl(clean)) return null
  const file = fileURLToPath(clean)
  return { path: file, mode: modeFor(file) }
}

/** One validated { url, label } (label defaults to the host), or null. */
export function parseLink(raw) {
  if (!raw || typeof raw !== 'object') return null
  const url = cleanUrl(raw.url)
  return url ? { url, label: cleanLabel(raw.label) || hostOf(url) } : null
}

export const linksFile = (home, id) => path.join(home, 'links', `${id}.json`)

const linksOf = (o) => dedupe((Array.isArray(o?.links) ? o.links : []).map(parseLink).filter(Boolean))

/** A session's links, oldest first. Never throws; never trusts the file. */
export async function readLinks(home, id) {
  if (!SAFE_ID.test(id || '')) return []
  try {
    return linksOf(JSON.parse(await fsp.readFile(linksFile(home, id), 'utf8')))
  } catch {
    return []
  }
}

/** Every session's links: { sessionId: [link] }. */
export async function readAllLinks(home) {
  let names = []
  try {
    names = await fsp.readdir(path.join(home, 'links'))
  } catch {
    return {}
  }
  const out = {}
  for (const n of names) {
    const id = n.slice(0, -5)
    if (!n.endsWith('.json') || !SAFE_ID.test(id)) continue
    const links = await readLinks(home, id)
    if (links.length) out[id] = links
  }
  return out
}

/** Keep the last occurrence of each URL, and at most MAX_LINKS (the newest). */
function dedupe(links) {
  const seen = new Set()
  const out = []
  for (let i = links.length - 1; i >= 0; i--) {
    if (seen.has(links[i].url)) continue
    seen.add(links[i].url)
    out.unshift(links[i])
  }
  return out.slice(-MAX_LINKS)
}

/** Run `fn(links, write)` on a session's links under the file's lock. Throws rather than overwrite a corrupt file. */
function update(home, id, fn) {
  const file = linksFile(home, id)
  const write = (links) => (links.length ? writeAtomic(file, JSON.stringify({ sessionId: id, links })) : fsp.rm(file, { force: true }))
  return withLock(file, async () => fn(linksOf(await readJsonStrict(file)), write))
}

/**
 * Add (or update) a link. The same URL again moves to the end with the new label (the old label stays when none is
 * given). Returns the stored link; throws an Error with `.refusal` for an unsafe URL or id.
 */
export async function addLink(home, id, url, label = '') {
  if (!SAFE_ID.test(id || '')) throw Object.assign(new Error('bad session id'), { refusal: true })
  const clean = cleanUrl(url)
  if (!clean) throw Object.assign(new Error('not a safe link: use a single http(s):// URL or an absolute file path (max 300 characters, no spaces, no user:password@)'), { refusal: true })
  return update(home, id, async (prev, write) => {
    const old = prev.find((l) => l.url === clean)
    const link = { url: clean, label: cleanLabel(label) || old?.label || hostOf(clean) }
    await write(dedupe([...prev.filter((l) => l.url !== clean), link]))
    return link
  })
}

/** Remove by URL or 1-based index. Returns the removed link or null. */
export async function removeLink(home, id, key) {
  if (!SAFE_ID.test(id || '') || !fs.existsSync(linksFile(home, id))) return null
  return update(home, id, async (prev, write) => {
    const k = String(key ?? '').trim()
    const at = /^\d+$/.test(k) ? Number(k) - 1 : prev.findIndex((l) => l.url === cleanUrl(k))
    if (!(at >= 0 && at < prev.length)) return null
    const [gone] = prev.splice(at, 1)
    await write(prev)
    return gone
  })
}

/** Drop a session's links (SessionEnd). */
export const clearLinks = (home, id) => fsp.rm(linksFile(home, id), { force: true })

const ARTIFACT_URL = /https:\/\/claude\.ai\/(?:code\/)?artifact\/[A-Za-z0-9_-]+/
const PR_URL_RE = /https?:\/\/[^\s)>"'\\]+\/pull\/(\d+)(?=$|[\s)>"',;\\]|\.(?:\s|$))/g
const MR_URL_RE = /https?:\/\/[^\s)>"'\\]+\/-\/merge_requests\/(\d+)(?=$|[\s)>"',;\\]|\.(?:\s|$))/g
const CMD_WRAPPERS = new Set(['env', 'command', 'time', 'sudo', 'nice', 'exec', 'then', 'do', 'else', 'if', 'while', 'until', '!', 'builtin'])
const CLI_VALUE_FLAGS = new Set(['-R', '--repo', '--hostname'])
const API_VALUE_FLAGS = new Set([
  '-X', '--method', '-H', '--header', '-f', '--raw-field', '-F', '--field',
  '--input', '--jq', '-q', '--template', '-t', '--cache', '--hostname',
])

function isApiCreateEndpoint(rest, endpointRe) {
  let method = ''
  let endpoint = ''
  let sawApi = false
  for (let i = 0; i < rest.length; i++) {
    const w = rest[i]
    if (!sawApi) {
      if (CLI_VALUE_FLAGS.has(w)) i++
      else if (w === 'api') sawApi = true
      continue
    }
    if (w === '-X' || w === '--method') method = String(rest[++i] ?? '').toUpperCase()
    else if (w.startsWith('-X') && w.length > 2) method = w.slice(2).toUpperCase()
    else if (w.startsWith('--method=')) method = w.slice(9).toUpperCase()
    else if (API_VALUE_FLAGS.has(w)) i++
    else if (w.startsWith('-')) continue
    else if (!endpoint) endpoint = w
  }
  if (!endpoint || endpoint.includes('?')) return false
  if (method && method !== 'POST') return false
  return endpointRe.test(endpoint.replace(/\/+$/, ''))
}

function prMrCounts(command) {
  let pr = 0
  let mr = 0
  for (const words of shellSegments(command)) {
    let i = 0
    while (i < words.length && (CMD_WRAPPERS.has(words[i]) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]))) i++
    const bin = path.basename(words[i] ?? '')
    if (bin !== 'gh' && bin !== 'glab') continue
    const rest = words.slice(i + 1)
    if (rest.includes('--help') || rest.includes('-h') || rest[0] === 'help') continue
    const pos = []
    for (let j = 0; j < rest.length && pos.length < 2; j++) {
      const w = rest[j]
      if (CLI_VALUE_FLAGS.has(w)) j++
      else if (w.startsWith('-')) continue
      else pos.push(w)
    }
    if (bin === 'gh') {
      if (pos[0] === 'pr' && pos[1] === 'create') pr++
      else if (pos[0] === 'api' && isApiCreateEndpoint(rest, /(?:^|\/)pulls$/i)) pr++
    } else if (bin === 'glab') {
      if (pos[0] === 'mr' && (pos[1] === 'create' || pos[1] === 'new')) mr++
      else if (pos[0] === 'api' && isApiCreateEndpoint(rest, /(?:^|\/)merge_requests$/i)) mr++
    }
  }
  return { pr, mr }
}

function extractUrlMatches(text, re, formatLabel, limit) {
  if (!limit) return []
  const normalized = text.replace(/\\\//g, '/')
  const found = []
  const seen = new Set()
  for (const m of normalized.matchAll(re)) {
    const url = cleanUrl(m[0])
    if (!url || seen.has(url)) continue
    seen.add(url)
    found.push({ url, label: formatLabel(m[1]) })
  }
  return found.slice(-limit)
}

/** Auto links are on unless ZARVIS_AUTO_LINKS=0 or state.json has autoLinks:false. Sync and cheap (the hook calls it). */
export function autoLinksEnabled(home, env = process.env) {
  if (String(env.ZARVIS_AUTO_LINKS ?? '').trim() === '0') return false
  try {
    return JSON.parse(fs.readFileSync(path.join(home, 'state.json'), 'utf8'))?.autoLinks !== false
  } catch {
    return true
  }
}

/**
 * The [{ url, label }] a finished tool call should pin to its session's card:
 * - files sent with SendUserFile
 * - an Artifact publish (not list/read/delete or asset upload)
 * - PR / MR URLs extracted from Bash / run_command PR/MR creation commands
 * - standalone .html/.htm files written via Write / write_file
 * - user-facing Antigravity artifacts written/edited via write_file / edit_file (ArtifactMetadata.UserFacing === true)
 */
export function autoLinksFor(payload) {
  const name = payload?.tool_name
  const input = payload?.tool_input
  if (!input || typeof input !== 'object') return []
  const cwd = typeof payload.cwd === 'string' && path.isAbsolute(payload.cwd) ? payload.cwd : process.cwd()
  if (name === 'SendUserFile') {
    const files = Array.isArray(input.files) ? input.files : []
    return files
      .map((f) => {
        const raw = typeof f === 'string' ? fileUrlOf(f.startsWith('/') || f.startsWith('~/') ? f : `./${f}`, cwd) : null
        const url = raw ? cleanUrl(raw) : ''
        return url ? { url, label: path.basename(fileURLToPath(url)) } : null
      })
      .filter(Boolean)
  }
  if (name === 'Artifact') {
    const action = input.action ?? 'publish'
    if (action !== 'publish' || input.asset) return []
    let url = ARTIFACT_URL.exec(typeof input.url === 'string' ? input.url : '')?.[0]
    if (!url) {
      let res = ''
      try {
        res = typeof payload.tool_response === 'string' ? payload.tool_response : JSON.stringify(payload.tool_response ?? '')
      } catch {
        /* unserialisable response: no link */
      }
      url = ARTIFACT_URL.exec(res)?.[0]
    }
    const type = path.extname(typeof input.file_path === 'string' ? input.file_path : '').slice(1).toLowerCase() || 'html'
    return url ? [{ url, label: cleanLabel(input.title), artifact: { type, file: typeof input.file_path === 'string' ? input.file_path : '' } }] : []
  }
  if (name === 'Bash' || name === 'run_command') {
    const command = input.command ?? input.CommandLine
    if (typeof command !== 'string' || !command || !toolSucceeded(payload.tool_response)) return []
    const { pr, mr } = prMrCounts(command)
    if (!pr && !mr) return []
    const output = responseText(payload.tool_response)
    if (!output) return []
    return [
      ...extractUrlMatches(output, PR_URL_RE, (n) => `PR #${n}`, pr),
      ...extractUrlMatches(output, MR_URL_RE, (n) => `MR !${n}`, mr),
    ]
  }
  if (name === 'Write' || name === 'write_file' || name === 'edit_file') {
    if (!toolSucceeded(payload.tool_response)) return []
    const file = input.file_path ?? input.Path ?? input.path
    if (typeof file !== 'string' || !file) return []
    const meta = input.ArtifactMetadata ?? input.artifactMetadata
    const userFacing =
      (name === 'write_file' || name === 'edit_file') &&
      Boolean(meta && typeof meta === 'object' && (meta.UserFacing === true || meta.userFacing === true))
    const isHtmlWrite = (name === 'Write' || name === 'write_file') && /\.html?$/i.test(file)
    if (!userFacing && !isHtmlWrite) return []
    const raw = fileUrlOf(file.startsWith('/') || file.startsWith('~/') ? file : `./${file}`, cwd)
    const url = raw ? cleanUrl(raw) : ''
    if (!url) return []
    const resolved = fileURLToPath(url)
    return [{ url, label: cleanLabel(path.basename(resolved)) || 'file', file: resolved }]
  }
  return []
}

function decodeHtmlEntities(s) {
  return s
    .replace(/&mdash;/gi, '—')
    .replace(/&ndash;/gi, '–')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&')
}

/** The `<title>` of an HTML file, or the first `# heading` of a Markdown one (first 8KB), or ''. */
async function pageTitle(file) {
  const html = /\.html?$/i.test(file)
  if (!html && !/\.(md|markdown)$/i.test(file)) return ''
  try {
    const fh = await fsp.open(file)
    try {
      const { buffer, bytesRead } = await fh.read(Buffer.alloc(8192), 0, 8192, 0)
      const text = buffer.toString('utf8', 0, bytesRead)
      const raw = html
        ? (() => {
            const m = /<title[^>]*>([^<]*)<\/title>/i.exec(text)
            return m ? decodeHtmlEntities(m[1]) : ''
          })()
        : /^#[ \t]+(.+?)[ \t#]*$/m.exec(text)?.[1].replace(/[*_`]/g, '')
      return cleanLabel(raw)
    } finally {
      await fh.close()
    }
  } catch {
    return ''
  }
}

/** Pin autoLinksFor(payload) to the session's card. Never throws: a chip is decoration, not worth disturbing the session. */
export async function logAutoLinks(payload, home, env = process.env) {
  try {
    if (!autoLinksEnabled(home, env) || !SAFE_ID.test(payload?.session_id || '')) return []
    const made = []
    for (const l of autoLinksFor(payload)) {
      let label = l.label
      if (l.artifact && !label) {
        const prev = await readLinks(home, payload.session_id)
        // The page's own <title> (HTML) or first # heading (Markdown); else keep the label a republish already has; else Artifact<n>.<type> (n counts artifacts on the card).
        label = (await pageTitle(l.artifact.file)) || (prev.some((p) => p.url === l.url) ? '' : `Artifact${prev.filter((p) => ARTIFACT_URL.test(p.url)).length + 1}.${l.artifact.type}`)
      } else if (l.file) {
        label = (await pageTitle(l.file)) || label
      }
      made.push(await addLink(home, payload.session_id, l.url, label))
    }
    return made
  } catch {
    return []
  }
}
