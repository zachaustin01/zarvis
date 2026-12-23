// The update dialog and the key sheet.
import { $ } from './dom.js'
import { paginate, clampPage, pageLabel } from './fx.js'

// ---- Update app: a banner when the app on disk changed, and a dialog that checks and hard-refreshes ----
let loadedVersion = ''
let latestVersion = ''
let bannerDismissed = ''
export function noteVersion(v) {
  if (!v) return
  latestVersion = v
  if (!loadedVersion) loadedVersion = v // the version this page was loaded with
  const stale = v !== loadedVersion
  $('#updBanner').hidden = !stale || bannerDismissed === v
  if ($('#ovUpd').classList.contains('on')) paintUpdate()
}

/** Drop any cached copy (service workers, Cache Storage) and reload with a fresh URL. The files are already served no-store. */
if (/^\?v=\d+$/.test(location.search)) history.replaceState(null, '', location.pathname) // tidy the cache-busting query after a hard refresh

export async function hardRefresh() {
  $('#updMsg').textContent = 'Refreshing…'
  try {
    for (const r of (await navigator.serviceWorker?.getRegistrations?.()) || []) await r.unregister()
    for (const k of (await caches?.keys?.()) || []) await caches.delete(k)
  } catch { /* nothing cached, or not allowed: the reload below still fetches fresh */ }
  location.replace(`${location.pathname}?v=${Date.now()}`)
}

function paintUpdate() {
  const stale = latestVersion && latestVersion !== loadedVersion
  $('#updMsg').textContent = !latestVersion ? 'Could not check: the server did not answer.' : stale ? 'A new version is ready. Hard refresh to load it.' : "You're on the latest version."
  $('#updMeta').textContent = latestVersion ? `loaded ${loadedVersion || '—'} · on disk ${latestVersion}` : ''
}

export async function openUpdate() {
  $('#ovHelp').classList.remove('on')
  $('#ovUpd').classList.add('on')
  $('#updMsg').textContent = 'Checking for a new version…'
  try {
    const r = await (await fetch('/api/version', { cache: 'no-store' })).json()
    noteVersion(r.version)
  } catch { /* paintUpdate says so */ }
  paintUpdate()
}
export const closeUpdate = () => $('#ovUpd').classList.remove('on')
$('#updNow').addEventListener('click', hardRefresh)
$('#updClose').addEventListener('click', closeUpdate)
$('#ovUpd').addEventListener('click', (e) => { if (e.target.id === 'ovUpd') closeUpdate() })
$('#updGo').addEventListener('click', hardRefresh)
$('#updX').addEventListener('click', () => { bannerDismissed = latestVersion; $('#updBanner').hidden = true })

export function toggleHelp() {
  $('#ovHelp').classList.toggle('on')
  fitHelp()
}

// The key sheet fits the window too: if its sections do not all fit, they become pages of their own.
let helpPage = 0
let helpPages = [[0, 1]]
export function fitHelp() {
  const ov = $('#ovHelp')
  const box = ov.querySelector('.box')
  const sheet = box.querySelector('.sheet')
  const secs = [...sheet.children]
  sheet.classList.remove('paged')
  secs.forEach((x) => { x.hidden = false })
  const pg = $('#sheetPg')
  pg.hidden = true
  if (!ov.classList.contains('on')) return
  if (box.scrollHeight <= box.clientHeight + 1) { helpPages = [[0, secs.length]]; helpPage = 0; return }
  sheet.classList.add('paged') // one column, one page of sections at a time
  const hd = box.querySelector('.sheet-hd').offsetHeight
  const avail = box.clientHeight - hd - 70
  const heights = secs.map((x) => x.getBoundingClientRect().height + 16)
  helpPages = paginate(heights, secs.map(() => false), avail)
  helpPage = clampPage(helpPage, helpPages.length)
  showHelpPage()
}
function showHelpPage() {
  const secs = [...$('#ovHelp .sheet').children]
  const [a, b] = helpPages[helpPage]
  secs.forEach((x, i) => { x.hidden = i < a || i >= b })
  const pg = $('#sheetPg')
  pg.hidden = helpPages.length <= 1
  pg.textContent = `${pageLabel(helpPage, helpPages.length)} · ] [ or PageUp PageDown`
}
export function helpFlip(dir) {
  const to = clampPage(helpPage + dir, helpPages.length)
  if (to === helpPage || helpPages.length <= 1) return
  helpPage = to
  showHelpPage()
}
$('#helpBtn').addEventListener('click', toggleHelp)
$('#ovHelp').addEventListener('click', (e) => { if (e.target.id === 'ovHelp') e.currentTarget.classList.remove('on') })
