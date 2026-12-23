// The Notification Center and desktop alerts.
import { jumpToSession } from './actions.js'
import { load, save, $, post, reduceMotion, toast } from './dom.js'
import { safeUrl, evTime, clampPage } from './fx.js'

// ---- Durable Notification Center (Shift+N / Bell) + opt-in Browser Notifications ----
const NOTIF_KINDS = ['blocked', 'ready_for_review', 'wake_ready', 'context_warn', 'pr_event', 'resource_ready']
const NOTIF_KIND_LABELS = { blocked: 'Blocked', ready_for_review: 'Review', wake_ready: 'Wake', context_warn: 'Context', pr_event: 'PR', resource_ready: 'Resource' }
export let notifOpen = false
let notifItems = []
let notifUnread = 0
let notifNewestId = ''
let notifPage = 0
const notifFresh = new Set() // unread when first shown: stays highlighted until the drawer closes
let notifSeeded = false
let desktopAlerts = load('desktopAlerts') === '1'
let notifMute = {}
const browserNotifiedIds = new Set()
const loadedAt = Date.now() // alerts raised before this page opened are in the drawer, not news
try { notifMute = JSON.parse(load('notifMute') || '{}') || {} } catch { notifMute = {} }

function saveNotifPrefs() {
  save('desktopAlerts', desktopAlerts ? '1' : '0')
  save('notifMute', JSON.stringify(notifMute))
}

function paintNotifBadge() {
  const b = $('#notifBadge')
  const btn = $('#notifBtn')
  if (!b || !btn) return
  b.textContent = notifUnread > 0 ? String(notifUnread) : ''
  btn.classList.toggle('has-un', notifUnread > 0)
  btn.setAttribute('aria-expanded', String(notifOpen))
}

function openNotifItem(n) {
  if (!n) return
  const href = n.kind === 'pr_event' ? safeUrl(n.url) : ''
  if (href) {
    window.open(href, '_blank', 'noopener,noreferrer')
    setNotifDrawer(false)
    return
  }
  if (n.sessionId) {
    setNotifDrawer(false)
    jumpToSession(n.sessionId)
  }
}

export function renderNotifDrawer() {
  const list = $('#notifList')
  const total = $('#notifTotal')
  const toggle = $('#notifDesktopToggle')
  const mutes = $('#notifMutes')
  if (!list) return
  if (total) total.textContent = notifItems.length ? `${notifItems.length} total` : 'empty'
  if (toggle) toggle.checked = desktopAlerts && ('Notification' in window) && Notification.permission === 'granted'
  if (mutes) {
    mutes.replaceChildren(...NOTIF_KINDS.map((k) => {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = `nd-mute${notifMute[k] ? ' off' : ''}`
      btn.textContent = NOTIF_KIND_LABELS[k]
      btn.title = `${notifMute[k] ? 'Unmute' : 'Mute'} ${NOTIF_KIND_LABELS[k]} desktop alerts`
      btn.addEventListener('click', (e) => {
        e.stopPropagation()
        notifMute[k] = !notifMute[k]
        saveNotifPrefs()
        renderNotifDrawer()
      })
      return btn
    }))
  }
  $('#notifPager').hidden = true
  if (!notifItems.length) {
    list.replaceChildren(Object.assign(document.createElement('div'), { className: 'nd-empty', textContent: 'No actionable alerts' }))
    return
  }
  const rows = notifItems.map((n) => {
    const row = document.createElement('div')
    row.className = `nd-item${n.read && !notifFresh.has(n.id) ? '' : ' unread'}`
    const main = document.createElement('div')
    main.className = 'nd-main'
    const r1 = document.createElement('div')
    r1.className = 'nd-row1'
    const kd = document.createElement('span')
    kd.className = `nd-kd k-${n.kind}`
    kd.textContent = NOTIF_KIND_LABELS[n.kind] || n.kind
    const tm = document.createElement('span')
    tm.className = 'nd-tm mono'
    tm.textContent = evTime(n.at)
    r1.append(kd, tm)
    const ttl = document.createElement('div')
    ttl.className = 'nd-ttl'
    ttl.textContent = n.title
    const dt = document.createElement('div')
    dt.className = 'nd-dt'
    dt.textContent = n.detail || n.sessionName || '\u00a0' // never empty: the pager needs rows of one height
    main.append(r1, ttl, dt)
    const clr = document.createElement('button')
    clr.type = 'button'
    clr.className = 'nd-clr'
    clr.textContent = '×'
    clr.title = 'Clear notification'
    clr.setAttribute('aria-label', 'Clear notification')
    clr.addEventListener('click', async (e) => {
      e.stopPropagation()
      const { ok, data } = await post('/api/notifications/clear', { id: n.id })
      if (ok) {
        notifItems = Array.isArray(data.notifications) ? data.notifications : []
        notifUnread = Number(data.unreadCount || 0)
        paintNotifBadge()
        renderNotifDrawer()
      }
    })
    row.append(main, clr)
    row.addEventListener('click', () => openNotifItem(n))
    return row
  })
  showNotifPage(list, rows)
}

// Nothing scrolls: the drawer shows as many alerts as fit and pages through the rest. Only a shown alert counts as read.
function showNotifPage(list, rows) {
  const pager = $('#notifPager')
  list.replaceChildren(...rows)
  let per = rows.length
  if (list.scrollHeight > list.clientHeight + 1) {
    pager.hidden = false // it takes height, so measure with it in place
    const pad = parseFloat(getComputedStyle(list).paddingTop) + parseFloat(getComputedStyle(list).paddingBottom)
    per = Math.max(1, Math.floor((list.clientHeight - pad) / rows[0].offsetHeight))
  }
  const pages = Math.ceil(rows.length / per)
  notifPage = clampPage(notifPage, pages)
  const from = notifPage * per
  const to = Math.min(rows.length, from + per)
  list.replaceChildren(...rows.slice(from, to))
  pager.hidden = pages < 2
  $('#notifRange').textContent = `${from + 1}–${to} of ${rows.length}`
  $('#notifNewer').disabled = notifPage === 0
  $('#notifOlder').disabled = notifPage === pages - 1
  markShownNotificationsRead(notifItems.slice(from, to))
}

async function markShownNotificationsRead(shown) {
  if (!notifOpen || document.hidden) return
  const ids = shown.filter((n) => !n.read).map((n) => n.id)
  if (!ids.length) return
  for (const id of ids) notifFresh.add(id)
  const { ok, data } = await post('/api/notifications/read', { ids })
  if (ok) {
    notifItems = Array.isArray(data.notifications) ? data.notifications : notifItems
    notifUnread = Number(data.unreadCount || 0)
    paintNotifBadge()
  }
}

async function fetchNotifications() {
  try {
    const res = await fetch('/api/notifications')
    if (!res.ok) return null
    const data = await res.json()
    notifItems = Array.isArray(data.notifications) ? data.notifications : []
    notifUnread = Number(data.unreadCount || 0)
    paintNotifBadge()
    if (notifOpen) renderNotifDrawer()
    return notifItems
  } catch {
    return null
  }
}

export async function setNotifDrawer(open) {
  notifOpen = open
  const drawer = $('#notifDrawer')
  if (!drawer) return
  if (open) {
    drawer.hidden = false
    if (reduceMotion.matches) drawer.classList.add('on')
    else requestAnimationFrame(() => drawer.classList.add('on'))
    paintNotifBadge()
    notifPage = 0
    renderNotifDrawer()
    await fetchNotifications()
  } else {
    drawer.classList.remove('on')
    drawer.hidden = true
    notifFresh.clear()
    paintNotifBadge()
  }
}

function fireBrowserNotifications(items) {
  if (!desktopAlerts || !('Notification' in window) || Notification.permission !== 'granted') return
  for (const n of items || []) {
    if (n.read || n.at < loadedAt || notifMute[n.kind] || browserNotifiedIds.has(n.id)) continue
    browserNotifiedIds.add(n.id)
    try {
      const bn = new Notification(n.title, {
        body: n.detail || n.sessionName || '',
        tag: n.dedupeKey,
      })
      bn.onclick = () => {
        window.focus()
        openNotifItem(n)
      }
    } catch { /* ignore notification errors */ }
  }
}

export function handleSseNotifications(d) {
  const changed = notifUnread !== Number(d.unreadNotifications || 0)
  notifUnread = Number(d.unreadNotifications || 0)
  paintNotifBadge()
  const incomingNewest = d.newestNotificationId || ''
  if (notifSeeded && incomingNewest && incomingNewest !== notifNewestId) {
    fetchNotifications().then((items) => {
      if (items) fireBrowserNotifications(items)
    })
  } else if (changed && notifOpen) fetchNotifications() // resolved alerts, or another tab marked some read
  notifNewestId = incomingNewest
  notifSeeded = true
}

$('#notifBtn')?.addEventListener('click', (e) => { e.stopPropagation(); setNotifDrawer(!notifOpen) })
// A mouse click leaves the button focused, and a focused button takes Enter (see the key handler) long after the
// pointer has moved on. Drop that focus; a keyboard press (detail 0) keeps it. Capture: some buttons stop propagation.
// (:focus-visible cannot tell them apart: it starts matching as soon as any key is pressed.)
document.addEventListener('click', (e) => { if (e.detail) e.target.closest?.('#notifDrawer button, #notifBtn')?.blur() }, true)
$('#notifNewer')?.addEventListener('click', () => { notifPage--; renderNotifDrawer() })
$('#notifOlder')?.addEventListener('click', () => { notifPage++; renderNotifDrawer() })
// What arrived while the tab was hidden has not been seen yet.
document.addEventListener('visibilitychange', () => { if (notifOpen && !document.hidden) renderNotifDrawer() })
$('#notifClose')?.addEventListener('click', () => setNotifDrawer(false))
$('#notifClearAll')?.addEventListener('click', async () => {
  const { ok, data } = await post('/api/notifications/clear', { all: true })
  if (ok) {
    notifItems = Array.isArray(data.notifications) ? data.notifications : []
    notifUnread = Number(data.unreadCount || 0)
    paintNotifBadge()
    renderNotifDrawer()
  }
})
$('#notifDesktopToggle')?.addEventListener('change', async (e) => {
  const want = e.target.checked
  if (!want) {
    desktopAlerts = false
    saveNotifPrefs()
    return
  }
  if (!('Notification' in window)) {
    e.target.checked = false
    toast('Browser notifications are not supported here')
    return
  }
  let perm = Notification.permission
  if (perm === 'default') perm = await Notification.requestPermission()
  if (perm === 'granted') {
    desktopAlerts = true
    saveNotifPrefs()
    toast('Desktop alerts enabled')
  } else {
    desktopAlerts = false
    e.target.checked = false
    saveNotifPrefs()
    toast('Browser notifications are blocked in site settings')
  }
})
document.addEventListener('click', (e) => {
  if (notifOpen && !e.target.closest('#notifDrawer, #notifBtn')) setNotifDrawer(false)
})
paintNotifBadge()
