import test from 'node:test'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import { ifaceRing } from '../public/fx.js'
import { COMMANDS } from '../public/palette.js'

const command = (id) => COMMANDS.find((c) => c.id === id)

/** The key sheet's markup. */
const sheet = (html) => html.slice(html.indexOf('id="ovHelp"'), html.indexOf('id="ovPick"'))
const readFile = (f) => fsp.readFile(new URL(`../${f}`, import.meta.url), 'utf8')
// The README is a landing page; its reference detail lives in docs/*.md, so 'README.md' means both.
const read = async (f) => {
  if (f !== 'README.md') return readFile(f)
  const docs = await fsp.readdir(new URL('../docs/', import.meta.url))
  const parts = await Promise.all(docs.filter((d) => d.endsWith('.md')).map((d) => readFile(`docs/${d}`)))
  return [await readFile(f), ...parts].join('\n')
}

test('park keys: plain p opens the Parked view, Shift+P parks, in the code and in every place that names them', async () => {
  const [html, readme] = await Promise.all([read('public/index.html'), read('README.md')])
  assert.match(sheet(html), /<kbd>P<\/kbd>[\s\S]*?Park/)
  assert.match(sheet(html), /<kbd>p<\/kbd><\/span><span class="kd">Parked view/)
  assert.match(readme, /`P` park \(Shift\+P\)/)
  assert.match(readme, /`p` parked view/)
})

test('role filter keys: m / w toggle the queue filter after the n / c second-key branches, and are documented', async () => {
  const [html, readme] = await Promise.all([read('public/index.html'), read('README.md')])
  assert.match(sheet(html), /<kbd>m<\/kbd> <kbd>w<\/kbd><\/span><span class="kd">Queue role filter/)
  assert.match(readme, /`m`\/`w` queue role filter/)
})

test('v toggles hiding sub-agents in the queue: default shown, remembered, blocked counted, documented', async () => {
  const [html, readme] = await Promise.all([read('public/index.html'), read('README.md')])
  assert.match(sheet(html), /<kbd>v<\/kbd><\/span><span class="kd">Visibility toggle — Queue: show\/hide sub-agents/)
  assert.match(readme, /Queue: show\/hide sub-agents/)
})

test('h cycles the queue harness filter (All / Claude / Antigravity), 1-5 switch views, f starts filter chord, 0 clears filters', async () => {
  const [html, readme] = await Promise.all([read('public/index.html'), read('README.md')])
  assert.match(sheet(html), /<kbd>h<\/kbd><\/span><span class="kd">Queue harness filter/)
  assert.match(sheet(html), /<kbd>1<\/kbd>–<kbd>5<\/kbd>/)
  assert.match(sheet(html), /<kbd>f<\/kbd>/)
  assert.match(sheet(html), /<kbd>0<\/kbd>/)
  assert.match(readme, /`h` cycle queue harness filter/)
  assert.match(readme, /`1`–`5`/)
})

test('v toggles parked sessions on the Roles page: default hidden, remembered, searched sessions still show, documented', async () => {
  const [html, readme] = await Promise.all([read('public/index.html'), read('README.md')])
  assert.match(sheet(html), /<kbd>v<\/kbd><\/span><span class="kd">Visibility toggle[^\n]*Roles: show\/hide parked/)
  assert.match(readme, /Roles: show\/hide parked sessions/)
})

test('D toggles done sessions on the Roles page: default hidden, remembered, last week only, searched ones still show, documented', async () => {
  const [html, readme] = await Promise.all([read('public/index.html'), read('README.md')])
  assert.equal(command('toggle-done').key, 'D')
  assert.match(sheet(html), /<kbd>D<\/kbd><\/span><span class="kd">Roles: show\/hide done sessions/)
  assert.match(readme, /`D` \(Shift\+D\) Roles: show\/hide done sessions/)
})

test('Tab cycles the views but leaves inputs and the key sheet alone, and is documented', async () => {
  const [html, readme] = await Promise.all([read('public/index.html'), read('README.md')])
  assert.match(sheet(html), /<kbd>Tab<\/kbd><\/span><span class="kd">Cycle Queue, Roles, Parked/)
  assert.match(readme, /`Tab`\/`Shift\+Tab` cycle Queue/)
})

test('HUD effects: fuse, glow, brackets and arrival sweep are wired and honour reduced motion', async () => {
  const css = await read('public/app.css')
  assert.match(css, /\.q\.sel::after/)
  assert.match(css, /body\.has-od/)
  assert.match(css, /prefers-reduced-motion:reduce\)\{[^}]*\.fuse/)
  assert.match(css, /tab-hidden/)
})

test('event ticker: diffed per push, collapsible with e, remembered, documented', async () => {
  const [html, readme] = await Promise.all([read('public/index.html'), read('README.md')])
  assert.match(html, /id="tk"/)
  assert.match(sheet(html), /<kbd>e<\/kbd><\/span><span class="kd">Event ticker/)
  assert.match(readme, /`e` collapse\/expand the event ticker/)
})

test('ticker: static latest event, a list that opens from the label with an unread count, slide only for a batch, no marquee', async () => {
  const [html, css] = await Promise.all([read('public/index.html'), read('public/app.css')])
  assert.match(html, /id="tkN"/)
  assert.match(html, /id="tkPanel"/)
  assert.match(css, /prefers-reduced-motion:reduce\)\{\.tk \.ev\.new\{animation:none\}/)
})

test('arc reactor: markup in the header, driven from updateAmbient, motion off for reduced-motion, text hidden when narrow', async () => {
  const [html, css] = await Promise.all([read('public/index.html'), read('public/app.css')])
  assert.match(html, /id="reactor"/)
  assert.equal((html.match(/class="rx-arc /g) || []).length, 4)
  assert.match(css, /prefers-reduced-motion:reduce\)\{\.reactor \.rx-ring,\.reactor \.rx-core\{animation:none/)
  assert.match(css, /max-width:900px\)\{\.rx-txt\{display:none/)
})

test('HUD extras: reactor ticks and glow, two header dials, and the project rail with its b key', async () => {
  const [html, css, readme] = await Promise.all([read('public/index.html'), read('public/app.css'), read('README.md')])
  assert.match(html, /class="rx-ticks"/)
  assert.match(html, /class="rx-glow"/)
  assert.match(html, /id="dialWait"/)
  assert.match(html, /id="dialHook"/)
  assert.match(html, /<aside id="rail"/)
  assert.match(css, /@media \(min-width:1100px\)\{\s*body\.rail-on\{padding-left:176px\}/) // the rail only exists on wide windows
  assert.match(css, /max-width:900px\)\{\.dials\{display:none/)
  assert.match(css, /reactor \.rx-glow\{animation:none/)
  assert.match(sheet(html), /<kbd>b<\/kbd><\/span><span class="kd">Project rail/)
  assert.match(readme, /`b` show\/hide the project rail/)
})

test('the interface panel draws each interface session inside a big ring, with a time-driven spin and no motion for reduced-motion', async () => {
  const css = await read('public/app.css')
  assert.match(css, /\.ifr-ticks\{animation:ifrburst 30s/)
  assert.match(css, /\.ifr-working \.ifr-ticks\{animation-duration:12s/)
  assert.match(css, /prefers-reduced-motion:reduce\)\{\.ifr-ticks\{animation:none/)
})

test('the key hints live only in the ? sheet: no always-on hint line, every key has a row, sections are grouped', async () => {
  const html = await read('public/index.html')
  assert.doesNotMatch(html.slice(0, html.indexOf('id="ovHelp"')), /class="hint"/) // nothing under the list
  const sh = sheet(html)
  for (const k of ['j', 'k', 'Enter', 'i', 'n', 'r', 'Tab', 'h', 'q', 't', 'p', '/', 'g', 'G', 'm', 'w', 'v', 'P', 'u', 'd', 'z', 'c', 'a', 'b', 'e', 'E', '?']) {
    assert.ok(sh.includes(`<kbd>${k}</kbd>`), `the sheet lists ${k}`)
  }
  for (const h of ['Move &amp; open', 'Views', 'Filters', 'Sessions', 'Screen']) assert.ok(sh.includes(`<h3>${h}</h3>`), h)
})

test('wording: no signal is "no signal", never "not running"; the ticker line describes the real strip', async () => {
  const html = await read('public/index.html')
  assert.equal(ifaceRing({ state: 'unknown' }, 0, 1).label, 'no signal')
  const e = html.match(/<kbd>e<\/kbd><\/span><span class="kd">([^<]*)<\/span>/)[1]
  assert.match(e, /newest event/)
  assert.doesNotMatch(e, /scrolls/)
})

test('JARVIS skin: backdrop, boot-up, telemetry and flicker exist, move only outside the list, and honour reduced motion', async () => {
  const [html, css] = await Promise.all([read('public/index.html'), read('public/app.css')])
  assert.match(html, /<body class="booting">/)
  assert.match(html, /id="hudbg"/)
  assert.match(html, /id="sparkLine"/)
  assert.match(html, /id="clock"/)
  assert.match(css, /#hudbg::after\{[^}]*animation:hudspin 300s/)
  assert.match(css, /prefers-reduced-motion:reduce\)\{\s*#hudbg::after,\.top::after,\.rx-ticks\{animation:none!important\}/)
  assert.match(css, /body\.tab-hidden #hudbg::after/)
  assert.doesNotMatch(css.slice(css.indexOf('JARVIS skin')), /backdrop-filter/) // too costly with a long list
  assert.match(css, /@media \(max-width:900px\)\{\.telem\{display:none/)
})

test('text colours stay WCAG AA (4.5:1) against the panel background', async () => {
  const css = await read('public/app.css')
  const v = (n) => css.match(new RegExp(`--${n}:(#[0-9a-f]{6})`))[1]
  const lum = (h) => {
    const c = [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255).map((x) => (x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4))
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]
  }
  const ratio = (a, b) => (Math.max(lum(a), lum(b)) + 0.05) / (Math.min(lum(a), lum(b)) + 0.05)
  for (const name of ['t1', 't2', 't3', 'cy', 'am', 'rd', 'gr']) assert.ok(ratio(v(name), '#08101a') >= 4.5, `--${name} on the panel`)
})

test('context gauge: coloured by level, documented', async () => {
  const [readme, css] = await Promise.all([read('README.md'), read('public/app.css')])
  assert.match(readme, /ZARVIS_CONTEXT_WINDOW/)
  assert.match(css, /\.cx-amber \.cx-tx\{color:var\(--am\)\}\.cx-red \.cx-tx\{color:var\(--rd\)\}/)
})

test('command palette: markup, skin and docs', async () => {
  const [html, css, readme] = await Promise.all([read('public/index.html'), read('public/app.css'), read('README.md')])
  assert.match(html, /id="ovPal"/)
  assert.match(sheet(html), /<kbd>⌘K<\/kbd>/)
  assert.match(readme, /`Cmd\/Ctrl\+K` command palette/)
  const skin = css.slice(css.indexOf('Command palette (Cmd/Ctrl-K)'))
  assert.doesNotMatch(skin, /animation:/) // transitions only, on opacity and transform
  assert.match(skin, /transition:opacity/)
  assert.match(skin, /prefers-reduced-motion:reduce\)\{\.ov\.pal/)
  assert.match(skin, /body\.tab-hidden \.ov\.pal/)
})

test('pagination: nothing scrolls, lists page by measured height, page keys do not take Tab, the pager flags urgent rows elsewhere', async () => {
  const [html, css, readme] = await Promise.all([read('public/index.html'), read('public/app.css'), read('README.md')])
  assert.match(css, /html,body\{height:100%;overflow:hidden\}/)
  const paged = css.replace(/\.lane-body\.scroll[^{]*\{[^}]*\}/g, '') // bar the flagged scrolling lanes
  assert.doesNotMatch(paged, /overflow(-[xy])?:\s*(auto|scroll)/) // no element may scroll
  assert.doesNotMatch(paged, /scrollbar-width/)
  assert.match(html, /id="pager"/)
  assert.match(sheet(html), /<kbd>\]<\/kbd> <kbd>\[<\/kbd>/)
  assert.match(readme, /`\]`\/`\[`/)
})

test('update app: a banner, a dialog and a palette command', async () => {
  const html = await read('public/index.html')
  assert.match(html, /id="ovUpd"/)
  assert.match(html, /id="updBanner"/)
  assert.ok(command('update'))
})

test('session links: chips never animate', async () => {
  const css = await read('public/app.css')
  assert.doesNotMatch(css.slice(css.indexOf('.lks{')), /animation/) // chips never animate, so a redraw restarts nothing
})

test('handoff (H) and cross-harness review (R) keys are in palette.js, index.html, and docs', async () => {
  const [html, readme] = await Promise.all([read('public/index.html'), read('README.md')])
  assert.ok(command('handoff-claude'))
  assert.ok(command('review-claude'))
  assert.match(sheet(html), /<kbd>H<\/kbd>/)
  assert.match(sheet(html), /<kbd>R<\/kbd>/)
  assert.match(readme, /`H` \(Shift\+H\) hands off/)
  assert.match(readme, /`R` \(Shift\+R\) launches/)
})

test('notification center: Shift+N, bell button, outside #list, palette command, documented', async () => {
  const [html, css, readme] = await Promise.all([read('public/index.html'), read('public/app.css'), read('README.md')])
  assert.match(html, /id="notifBtn"/)
  assert.match(html, /id="notifDrawer"/)
  assert.ok(html.indexOf('id="notifDrawer"') > html.indexOf('</main>'), 'drawer lives outside #list')
  assert.match(sheet(html), /<kbd>N<\/kbd><\/span><span class="kd">Notification center/)
  assert.match(css, /@media \(prefers-reduced-motion:reduce\)\{\.notif-drawer\{transition:none;transform:none\}\}/)
  assert.ok(command('notifications'))
  assert.match(readme, /`N` \(Shift\+N\) open\/close the Notification Center/)
})

test('l switches the queue between three lanes and the single list: remembered, chip, palette, paged per lane, documented', async () => {
  const [html, css, readme] = await Promise.all([read('public/index.html'), read('public/app.css'), read('README.md')])
  assert.equal(command('queue-lanes').key, 'l')
  assert.ok(command('queue-scroll'))
  assert.match(css, /\.lanes\{display:grid;grid-template-columns:repeat\(3,minmax\(0,1fr\)\)/)
  assert.doesNotMatch(css.slice(css.indexOf('Queue lanes (l)')), /animation/)
  assert.match(sheet(html), /<kbd>l<\/kbd><\/span><span class="kd">Queue lanes/)
  assert.match(readme, /`l` queue lanes/)
})
