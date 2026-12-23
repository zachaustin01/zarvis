// Which `gh` / `glab` calls in a shell command open a pull or merge request. The ticker (lib/events.mjs) and the
// link chips (lib/links.mjs) both read this, so they never disagree.
import path from 'node:path'
import { shellSegments, commandStart } from './claims.mjs'

const CLI_VALUE_FLAGS = new Set(['-R', '--repo', '--hostname'])
const API_VALUE_FLAGS = new Set([
  '-X', '--method', '-H', '--header', '-f', '--raw-field', '-F', '--field',
  '--input', '--jq', '-q', '--template', '-t', '--cache', '--hostname',
])

/** Whether `gh api` / `glab api` arguments POST to an endpoint matching `endpointRe`. */
function isApiCreate(rest, endpointRe) {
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

/** The first two positional words: the subcommand pair. */
function subcommand(rest) {
  const pos = []
  for (let i = 0; i < rest.length && pos.length < 2; i++) {
    if (CLI_VALUE_FLAGS.has(rest[i])) i++
    else if (!rest[i].startsWith('-')) pos.push(rest[i])
  }
  return pos
}

/** 'pr' or 'mr' for each call in `command` that opens one, in order. */
export function creations(command) {
  const out = []
  for (const words of shellSegments(command)) {
    const i = commandStart(words)
    const bin = path.basename(words[i] ?? '')
    if (bin !== 'gh' && bin !== 'glab') continue
    const rest = words.slice(i + 1)
    if (rest.includes('--help') || rest.includes('-h') || rest[0] === 'help') continue
    const [noun, verb] = subcommand(rest)
    if (bin === 'gh') {
      if ((noun === 'pr' && verb === 'create') || (noun === 'api' && isApiCreate(rest, /(?:^|\/)pulls$/i))) out.push('pr')
    } else if ((noun === 'mr' && (verb === 'create' || verb === 'new')) || (noun === 'api' && isApiCreate(rest, /(?:^|\/)merge_requests$/i))) out.push('mr')
  }
  return out
}

/** A cheap test, before loading anything, for a command that might push or open a PR / MR. */
export const mayPublish = (command) => /\b(push|pr|mr|pulls)\b|merge_requests/.test(command)
