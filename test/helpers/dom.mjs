// A just-big-enough DOM, so the browser code in public/ runs under `node --test`: no dependencies, no layout.
// Elements keep what is written to them (innerHTML, classes, listeners) and measure as zero; nothing parses HTML.

const layout = { row: 0 } // what every element reports as its offsetHeight

class El {
  constructor(tag = 'div') {
    this.tagName = tag.toUpperCase()
    this.writes = 0 // how many times innerHTML was set
    this.html = ''
    this.textContent = ''
    this.value = ''
    this.className = ''
    this.title = ''
    this.hidden = false
    this.checked = false
    this.dataset = {}
    this.children = []
    this.listeners = {}
    this.parts = new Map()
    const classes = new Set()
    this.classList = {
      add: (...c) => { for (const x of c) classes.add(x) },
      remove: (...c) => { for (const x of c) classes.delete(x) },
      contains: (c) => classes.has(c),
      toggle: (c, on = !classes.has(c)) => {
        if (on) classes.add(c)
        else classes.delete(c)
        return on
      },
    }
    this.style = { setProperty(k, v) { this[k] = v } }
  }
  get innerHTML() { return this.html }
  set innerHTML(v) { this.html = v; this.writes++ }
  addEventListener(type, fn, capture) {
    this.listeners[type] ||= []
    this.listeners[type].push({ fn, capture: capture === true })
  }
  /** Run this element's listeners for `type`. */
  fire(type, event = {}) {
    const e = { target: this, preventDefault() {}, stopPropagation() {}, ...event }
    for (const { fn } of this.listeners[type] || []) fn(e)
  }
  querySelector(s) {
    if (!this.parts.has(s)) this.parts.set(s, new El())
    return this.parts.get(s)
  }
  querySelectorAll() { return [] }
  closest() { return null }
  contains() { return false }
  append(...c) { this.children.push(...c) }
  appendChild(c) { this.children.push(c) }
  replaceChildren(...c) { this.children = c }
  get offsetHeight() { return layout.row }
  remove() { this.removed = true }
  setAttribute(k, v) {
    this.attributes ||= {}
    this.attributes[k] = String(v)
  }
  getAttribute(k) { return this.attributes?.[k] ?? null }
  focus() {}
  blur() {}
  select() {}
  setSelectionRange() {}
  getBoundingClientRect() { return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 } }
  getContext() { return null }
}

const EMPTY = {
  '/api/tree': { interface: [], managers: [], orphans: [], unclassified: [], archived: [] },
  '/api/notifications': { notifications: [], unreadCount: 0 },
  '/api/schedule': { jobs: [] },
  '/api/costs': { projects: [], managers: [] },
}

/**
 * Install the globals and load public/app.js. One app per test file (modules load once per process).
 * `routes` maps an API path to its answer (a value, or a function of the call); `storage` seeds localStorage.
 */
export async function boot({ routes = {}, storage = {} } = {}) {
  const els = new Map()
  const el = (s) => {
    if (!els.has(s)) els.set(s, new El())
    return els.get(s)
  }
  const doc = new El('#document')
  const win = new El('#window')
  const body = new El('body')
  const calls = []
  const timers = new Map()
  const intervals = []
  const notices = []
  let timerId = 0
  let renaming = null

  /** The rename box exists while some element's markup holds it, unless it was removed. */
  const renameBox = () => {
    const html = [...els.values()].map((e) => e.innerHTML).find((h) => h.includes('id="renIn"'))
    if (!html) return null
    if (renaming?.html !== html || renaming.box.removed) {
      if (renaming?.html === html) return null
      const box = new El('input')
      box.value = /<input id="renIn"[^>]*? value="([^"]*)"/.exec(html)?.[1] ?? ''
      renaming = { html, box }
    }
    return renaming.box
  }

  Object.assign(doc, { body, documentElement: new El('html'), head: new El('head'), hidden: false, activeElement: body, title: '' })
  doc.querySelector = (s) => {
    if (s === '#renIn') return renameBox()
    if (s === '#list > .lanes') return el('#list').innerHTML.includes('class="lanes"') ? el(s) : null
    if (s === '.ov.on') return [...els.entries()].find(([k, e]) => k.startsWith('#ov') && e.classList.contains('on'))?.[1] ?? null
    return el(s)
  }
  const pills = ['queue', 'tree', 'parked', 'schedule', 'costs'].map((view) => Object.assign(new El('button'), { dataset: { view } }))
  doc.querySelectorAll = (s) => (s === '.pill[data-view]' ? pills : [])
  doc.createElement = (tag) => new El(tag)
  doc.createElementNS = (_ns, tag) => new El(tag)

  const answer = (path, call) => {
    const r = path in routes ? routes[path] : EMPTY[path] ?? {}
    return typeof r === 'function' ? r(call) : r
  }
  class Notification {
    static permission = 'granted'
    constructor(title) { notices.push(title) }
  }
  let events
  class EventSource {
    constructor() { events = this }
  }

  const globals = {
    document: doc,
    window: globalThis,
    navigator: { clipboard: { writeText: async (t) => calls.push({ method: 'COPY', url: '', body: t }) } },
    location: { pathname: '/', search: '', replace: (url) => calls.push({ method: 'GO', url, path: url }) },
    history: { replaceState() {} },
    localStorage: { getItem: (k) => storage[k] ?? null, setItem: (k, v) => { storage[k] = String(v) } },
    innerWidth: 1280,
    innerHeight: 900,
    matchMedia: () => ({ matches: false }),
    getComputedStyle: () => ({ getPropertyValue: () => '', paddingTop: '0', paddingBottom: '0' }),
    requestAnimationFrame: (fn) => fn(),
    addEventListener: (...a) => win.addEventListener(...a),
    open: () => {},
    focus: () => {},
    Notification,
    EventSource,
    setTimeout: (fn, ms) => {
      timers.set(++timerId, { fn, ms })
      return timerId
    },
    clearTimeout: (id) => timers.delete(id),
    setInterval: (fn, ms) => intervals.push({ fn, ms }),
    fetch: async (url, init = {}) => {
      const [path] = String(url).split('?')
      const call = { method: init.method || 'GET', url: String(url), path, body: init.body ? JSON.parse(init.body) : null }
      calls.push(call)
      const r = await answer(path, call)
      const status = r?.status >= 400 ? r.status : 200
      return { ok: status < 400, status, json: async () => structuredClone(r), text: async () => JSON.stringify(r) }
    },
  }
  for (const [name, value] of Object.entries(globals)) Object.defineProperty(globalThis, name, { value, configurable: true, writable: true })

  await import('../../public/app.js')

  const settle = async () => {
    for (let i = 0; i < 5; i++) await new Promise(setImmediate)
  }
  await settle()

  return {
    el,
    doc,
    win,
    layout,
    /** The view whose header pill is lit. */
    view: () => pills.find((p) => p.classList.contains('on'))?.dataset.view ?? 'queue',
    storage,
    body,
    calls,
    notices,
    timers,
    intervals,
    settle,
    html: (s) => el(s).innerHTML,
    toast: () => (el('#toast').classList.contains('on') ? el('#toast').textContent : ''),
    posts: () => calls.filter((c) => c.method === 'POST'),
    /** A server push, as the SSE stream sends it. */
    async push(data) {
      events.onmessage({ data: JSON.stringify({ queue: [], claims: [], resources: [], events: [], hook: { status: 'live', lastAt: Date.now() }, ...data }) })
      await settle()
    },
    /** Press a key with nothing in particular focused, in the order a browser runs the listeners. */
    async key(key, { target = body, ...mods } = {}) {
      let stopped = false
      const e = { key, target, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...mods, preventDefault() {}, stopPropagation() { stopped = true } }
      const on = (node, capture) => (node.listeners.keydown || []).filter((l) => l.capture === capture)
      for (const { fn } of [...on(win, true), ...on(doc, false), ...on(win, false)]) {
        fn(e)
        if (stopped) break
      }
      await settle()
    },
    /** Click inside `selector`: `hits` maps a CSS selector to what `closest` finds for it from the clicked node. */
    async click(selector, hits, mods = {}) {
      el(selector).fire('click', { target: { tagName: 'SPAN', closest: (s) => hits[s] ?? null }, detail: 1, shiftKey: false, metaKey: false, ctrlKey: false, ...mods })
      await settle()
    },
    /** Run the pending timers that wait `ms` (a toast fading, say). */
    async elapse(ms) {
      for (const [id, t] of [...timers]) {
        if (t.ms !== ms) continue
        timers.delete(id)
        t.fn()
      }
      await settle()
    },
  }
}
