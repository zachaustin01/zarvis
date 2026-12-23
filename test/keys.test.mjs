import test from 'node:test'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'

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
  const [app, html, readme] = await Promise.all([read('public/app.js'), read('public/index.html'), read('README.md')])
  assert.match(app, /e\.key === 'P' && items\(\)\.length\) \{ e\.preventDefault\(\); parkSel\(\)/)
  assert.match(app, /e\.key === 'p'\) setView\('parked'\)/)
  assert.match(sheet(html), /<kbd>P<\/kbd>[^]*?Park/)
  assert.match(sheet(html), /<kbd>p<\/kbd><\/span><span class="kd">Parked view/)
  assert.match(readme, /`P` park \(Shift\+P\)/)
  assert.match(readme, /`p` parked view/)
  assert.doesNotMatch(app + html + readme, /p to unpark|`p` park |p park ·|Not parked \(p /)
})

test('role filter keys: m / w toggle the queue filter after the n / c second-key branches, and are documented', async () => {
  const [app, html, readme] = await Promise.all([read('public/app.js'), read('public/index.html'), read('README.md')])
  const at = (s) => app.indexOf(s)
  assert.ok(at("if (awaitingNew)") < at("e.key === 'm' || e.key === 'w'") && at("if (awaitingRole)") < at("e.key === 'm' || e.key === 'w'"))
  assert.match(sheet(html), /<kbd>m<\/kbd> <kbd>w<\/kbd><\/span><span class="kd">Queue role filter/)
  assert.match(readme, /`m`\/`w` queue role filter/)
})

test('v toggles hiding sub-agents in the queue: default shown, remembered, blocked counted, documented', async () => {
  const [app, html, readme] = await Promise.all([read('public/app.js'), read('public/index.html'), read('README.md')])
  assert.match(app, /let hideSubagents = false/)
  assert.match(app, /localStorage\.setItem\('zarvis\.hideSubagents'/)
  assert.match(app, /filterRows\(queue, activeProjects\(\), roleFilter, hideSubagents, harnessFilter\)/)
  assert.match(app, /hiddenBlocked\(queue, cur, roleFilter, hideSubagents, harnessFilter\)/)
  assert.match(app, /e\.key === 'v' && view === 'queue'/)
  assert.match(sheet(html), /<kbd>v<\/kbd><\/span><span class="kd">Visibility toggle — Queue: show\/hide sub-agents/)
  assert.match(readme, /Queue: show\/hide sub-agents/)
})

test('h cycles the queue harness filter (All / Claude / Antigravity), 1-5 switch views, f starts filter chord, 0 clears filters', async () => {
  const [app, html, readme] = await Promise.all([read('public/app.js'), read('public/index.html'), read('README.md')])
  assert.match(app, /let harnessFilter = ''/)
  assert.match(app, /localStorage\.setItem\('zarvis\.harness'/)
  assert.match(app, /e\.key === 'h'/)
  assert.match(app, /e\.key === 'f'/)
  assert.match(app, /e\.key === '0'/)
  assert.match(app, /e\.key === '1'/)
  assert.match(app, /e\.key === '5'/)
  assert.match(sheet(html), /<kbd>h<\/kbd><\/span><span class="kd">Queue harness filter/)
  assert.match(sheet(html), /<kbd>1<\/kbd>–<kbd>5<\/kbd>/)
  assert.match(sheet(html), /<kbd>f<\/kbd>/)
  assert.match(sheet(html), /<kbd>0<\/kbd>/)
  assert.match(readme, /`h` cycle queue harness filter/)
  assert.match(readme, /`1`–`5`/)
})

test('both list renders keep a half-typed rename across live redraws', async () => {
  const app = await read('public/app.js')
  assert.equal((app.match(/const renameSnap = snapRename\(\)/g) || []).length, 3) // queue, role tree and Parked
  assert.equal((app.match(/restoreRename\(renameSnap\)/g) || []).length, 3)
  assert.doesNotMatch(app, /inp\.select\(\)/) // the old unconditional select() that swallowed typing
})

test('v toggles parked sessions on the Roles page: default hidden, remembered, searched sessions still show, documented', async () => {
  const [app, html, readme] = await Promise.all([read('public/app.js'), read('public/index.html'), read('README.md')])
  assert.match(app, /let showParked = false/)
  assert.match(app, /localStorage\.setItem\('zarvis\.showParked'/)
  assert.match(app, /const searching = Boolean\(filter\.trim\(\)\)/)
  assert.match(app, /view === 'tree' && !showParked && !searching/) // a search shows parked too
  assert.match(app, /parkedList = \[\.\.\.flatten\(full\)/) // the Parked view never loses them
  assert.match(app, /e\.key === 'v'/)
  assert.match(sheet(html), /<kbd>v<\/kbd><\/span><span class="kd">Visibility toggle[^\n]*Roles: show\/hide parked/)
  assert.match(readme, /Roles: show\/hide parked sessions/)
})

test('D toggles done sessions on the Roles page: default hidden, remembered, last week only, searched ones still show, documented', async () => {
  const [app, html, readme, palette] = await Promise.all([read('public/app.js'), read('public/index.html'), read('README.md'), read('public/palette.js')])
  assert.match(app, /let showDone = false/)
  assert.match(app, /localStorage\.setItem\('zarvis\.showDone'/)
  assert.match(app, /searching \? \{ tree: full, hidden: 0 \} : hideDone\(full, \{ show: view === 'tree' && showDone \}\)/)
  assert.match(app, /e\.key === 'D'\) \{ e\.preventDefault\(\); toggleDoneShown\(\)/)
  assert.match(app, /'toggle-done': toggleDoneShown/)
  assert.match(palette, /id: 'toggle-done'[^\n]*key: 'D'/)
  assert.match(sheet(html), /<kbd>D<\/kbd><\/span><span class="kd">Roles: show\/hide done sessions/)
  assert.match(readme, /`D` \(Shift\+D\) Roles: show\/hide done sessions/)
})

test('Tab cycles the views but leaves inputs and the key sheet alone, and is documented', async () => {
  const [app, html, readme] = await Promise.all([read('public/app.js'), read('public/index.html'), read('README.md')])
  assert.match(app, /e\.key !== 'Tab'/)
  // Window capture phase, so no pending second key or dialog handler can swallow Tab and let the browser move focus.
  assert.match(app, /window\.addEventListener\('keydown', \(e\) => \{\n  if \(e\.key !== 'Tab'[\s\S]*?\}, true\)/)
  assert.match(app, /closest\?\.\('input,textarea,select,\[contenteditable\]'\) \|\| pick \|\| parking \|\| \$\('#ovHelp'\)\.classList\.contains\('on'\)\) return\n\s+e\.preventDefault\(\)/) // bails before preventDefault
  assert.match(app, /nextView\(view, e\.shiftKey \? -1 : 1\)/)
  assert.match(sheet(html), /<kbd>Tab<\/kbd><\/span><span class="kd">Cycle Queue, Roles, Parked/)
  assert.match(readme, /`Tab`\/`Shift\+Tab` cycle Queue/)
})

test('HUD effects: fuse, glow, brackets and arrival sweep are wired and honour reduced motion', async () => {
  const [app, css] = await Promise.all([read('public/app.js'), read('public/app.css')])
  assert.match(app, /fuseHtml\(r, now\)/)
  assert.match(app, /updateAmbient\(now\)/) // re-evaluated every second, so overdue turns the glow red
  assert.match(css, /\.q\.sel::after/)
  assert.match(css, /body\.has-od/)
  assert.match(css, /prefers-reduced-motion:reduce\)\{[^}]*\.fuse/)
  assert.match(css, /tab-hidden/)
})

test('tab title and favicon are driven from updateAmbient and redrawn only when the state flips', async () => {
  const app = await read('public/app.js')
  assert.match(app, /const att = attention\(queue, now, OVERDUE_MS\)\n\s+updateTab\(att\)/)
  assert.match(app, /if \(fav\.key === faviconKey\) return/)
})

test('event ticker: diffed per push, collapsible with e, remembered, documented', async () => {
  const [app, html, readme] = await Promise.all([read('public/app.js'), read('public/index.html'), read('README.md')])
  assert.match(app, /pushEvents\(queue\)/)
  assert.match(app, /e\.key === 'e'/)
  assert.match(app, /e\.key === 'E'\) \{ e\.preventDefault\(\); setList\(!listOpen\) \}/) // Shift+E toggles the list, strip collapsed or not
  assert.match(app, /localStorage\.setItem\('zarvis\.ticker'/)
  assert.match(html, /id="tk"/)
  assert.match(sheet(html), /<kbd>e<\/kbd><\/span><span class="kd">Event ticker/)
  assert.match(readme, /`e` collapse\/expand the event ticker/)
})

test('the Parked view includes archived parked sessions, dimmed and tagged, and only there', async () => {
  const app = await read('public/app.js')
  assert.match(app, /parkedList = \[\.\.\.flatten\(full\), \.\.\.\(full\.archived \|\| \[\]\)\]/)
  assert.match(app, /r\.archived \? ' arch' : ''/)
  assert.match(app, /<span class="ap">archived<\/span>/)
  assert.doesNotMatch(app, /flatten = .*archived/) // the Roles tree and the chip set never see them
})

test('ticker: static latest event, a list that opens from the label with an unread count, slide only for a batch, no marquee', async () => {
  const [app, html, css] = await Promise.all([read('public/app.js'), read('public/index.html'), read('public/app.css')])
  assert.match(html, /id="tkN"/)
  assert.match(html, /id="tkPanel"/)
  assert.match(app, /\$\('#tkLbl'\)\.addEventListener\('click', \(\) => setList\(!listOpen\)\)/)
  assert.match(app, /tickerUnread = listOpen \? 0 : tickerUnread \+ r\.added\.length/)
  assert.match(app, /groupByDay\(/)
  assert.match(app, /setTimeout\(show, i \* TICKER_SLIDE_MS\)/)
  assert.doesNotMatch(app, /\.animate\(|scrollPlan|tkTrack/) // no marquee
  assert.match(css, /prefers-reduced-motion:reduce\)\{\.tk \.ev\.new\{animation:none\}/)
  assert.doesNotMatch(app, /\.innerHTML = .*tk/) // entries are built with textContent
})

test('the interface keeps a queue row when it has no signal: wired in the server, dimmed in the UI', async () => {
  const [server, tree, lookup, app] = await Promise.all([read('server.mjs'), read('lib/tree.mjs'), read('lib/lookup.mjs'), read('public/app.js')])
  assert.match(lookup, /pinnedRows\(nodes, records, built/)
  assert.match(tree, /collectRows\(/)
  assert.doesNotMatch(server, /if \(!markers\.length && !working\.length\) return \[\]/) // no early return that drops it
  assert.match(app, /r\.state === 'unknown' \? ' ns' : ''/)
})

test('arc reactor: markup in the header, driven from updateAmbient, motion off for reduced-motion, text hidden when narrow', async () => {
  const [app, html, css] = await Promise.all([read('public/app.js'), read('public/index.html'), read('public/app.css')])
  assert.match(html, /id="reactor"/)
  assert.equal((html.match(/class="rx-arc /g) || []).length, 4)
  assert.match(app, /updateReactor\(att\)/)
  assert.match(css, /prefers-reduced-motion:reduce\)\{\.reactor \.rx-ring,\.reactor \.rx-core\{animation:none/)
  assert.match(css, /max-width:900px\)\{\.rx-txt\{display:none/)
})

test('HUD extras: reactor ticks and glow, two header dials, and the project rail with its b key', async () => {
  const [app, html, css, readme] = await Promise.all([read('public/app.js'), read('public/index.html'), read('public/app.css'), read('README.md')])
  assert.match(html, /class="rx-ticks"/)
  assert.match(html, /class="rx-glow"/)
  assert.match(html, /id="dialWait"/)
  assert.match(html, /id="dialHook"/)
  assert.match(html, /<aside id="rail"/)
  assert.match(app, /updateDials\(now\)/)
  assert.match(app, /e\.key === 'b'/)
  assert.match(app, /localStorage\.setItem\('zarvis\.rail'/)
  assert.match(css, /@media \(min-width:1100px\)\{\s*body\.rail-on\{padding-left:176px\}/) // the rail only exists on wide windows
  assert.match(css, /max-width:900px\)\{\.dials\{display:none/)
  assert.match(css, /reactor \.rx-glow\{animation:none/)
  assert.match(sheet(html), /<kbd>b<\/kbd><\/span><span class="kd">Project rail/)
  assert.match(readme, /`b` show\/hide the project rail/)
})

test('the interface panel draws each interface session inside a big ring, with a time-driven spin and no motion for reduced-motion', async () => {
  const [app, css] = await Promise.all([read('public/app.js'), read('public/app.css')])
  assert.match(app, /iface\.map\(\(r\) => ringHtml\(r, now\)\)/)
  assert.match(app, /animation-delay:\$\{loopDelay\(now, g\.state === 'working' \? 12000 : 30000\)\}/) // continuous across the redraw on every push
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
  const [html, fx, app] = await Promise.all([read('public/index.html'), read('public/fx.js'), read('public/app.js')])
  assert.match(fx, /label: 'no signal'/)
  assert.match(app, /unknown: 'No signal'/)
  assert.doesNotMatch(fx + app, /not running/i)
  const e = html.match(/<kbd>e<\/kbd><\/span><span class="kd">([^<]*)<\/span>/)[1]
  assert.match(e, /newest event/)
  assert.doesNotMatch(e, /scrolls/)
})

test('JARVIS skin: backdrop, boot-up, telemetry and flicker exist, move only outside the list, and honour reduced motion', async () => {
  const [html, css, app] = await Promise.all([read('public/index.html'), read('public/app.css'), read('public/app.js')])
  assert.match(html, /<body class="booting">/)
  assert.match(html, /id="hudbg"/)
  assert.match(html, /id="sparkLine"/)
  assert.match(html, /id="clock"/)
  assert.match(app, /updateTelemetry\(now\)/)
  assert.match(app, /classList\.remove\('booting'\)/)
  assert.match(app, /function flicker\(el\)/)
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

test('context gauge: attached server-side (path never sent), shown on rows, tree rows and the interface ring, documented', async () => {
  const [app, server, queue, readme, css] = await Promise.all([read('public/app.js'), read('lib/tree.mjs'), read('lib/queue.mjs'), read('README.md'), read('public/app.css')])
  assert.match(server, /contextOf\(file, win\)/)
  assert.match(server, /rows\.map\(async \(\{ transcript, \.\.\.r \}\)/) // the transcript path is dropped from the row
  assert.match(server, /ctx: row\?\.ctx \?\? null/)
  assert.match(queue, /transcript: m\.transcriptPath/)
  assert.equal((app.match(/\$\{ctxHtml\(r\)\}/g) || []).length, 2) // queue row and tree row
  assert.match(app, /ifr-ctxarc/)
  assert.match(app, /Math\.min\(100, c\.pct\)/) // the bar is clamped; the number is not
  assert.match(readme, /ZARVIS_CONTEXT_WINDOW/)
  assert.match(css, /\.cx-amber \.cx-tx\{color:var\(--am\)\}\.cx-red \.cx-tx\{color:var\(--rd\)\}/)
})

test('command palette: Cmd/Ctrl-K wiring, every command id has a handler that reuses the key actions, keys cannot fire under it', async () => {
  const [app, html, css, readme, pal] = await Promise.all([read('public/app.js'), read('public/index.html'), read('public/app.css'), read('README.md'), read('public/palette.js')])
  // The key handler and the palette call the same functions.
  for (const fn of ['toggleParkedShown', 'toggleRoleKey', 'stepProject', 'startRename', 'toggleHelp']) {
    assert.ok((app.match(new RegExp(`\\b${fn}\\b`, 'g')) || []).length >= 3, `${fn} is defined and used by both the key and the palette`)
  }
  assert.match(app, /e\.key === 'P' && items\(\)\.length\) \{ e\.preventDefault\(\); parkSel\(\)/) // unchanged
  const ids = [...pal.matchAll(/\{ id: '([a-z-]+)', group/g)].map((m) => m[1])
  assert.ok(ids.length > 25)
  for (const fn of ['startClassify', 'startNew']) assert.match(app, new RegExp(`\\b${fn}\\(\\) \\}`)) // the c / n keys go through them
  for (const id of ids) assert.match(app, new RegExp(`(^|\\n)\\s*(${id}|'${id}'): `), `RUN handler for ${id}`)
  // Global single keys are off while it is open; it never opens from the rename box or over a dialog.
  assert.match(app, /document\.addEventListener\('keydown', \(e\) => \{\n  if \(pick \|\| parking \|\| palette\) return/)
  assert.match(app, /if \(renaming \|\| pick \|\| parking\) return \/\/ never from inside the rename box/)
  assert.match(app, /\(e\.metaKey \|\| e\.ctrlKey\)/)
  assert.match(app, /e\.ctrlKey && \(e\.key === 'n'/)
  assert.match(app, /back\.focus\(\)/) // focus restored
  assert.match(app, /if \(!force && sig === palette\.sig\) return/) // live pushes leave an unchanged list alone
  assert.match(app, /closePalette\(\)\n\s+if \(e\.type === 'session'\) return jumpToSession/)
  assert.match(html, /id="ovPal"/)
  assert.match(sheet(html), /<kbd>⌘K<\/kbd>/)
  assert.match(readme, /`Cmd\/Ctrl\+K` command palette/)
  const skin = css.slice(css.indexOf('Command palette (Cmd/Ctrl-K)'))
  assert.doesNotMatch(skin, /animation:/) // transitions only, on opacity and transform
  assert.match(skin, /transition:opacity/)
  assert.match(skin, /prefers-reduced-motion:reduce\)\{\.ov\.pal/)
  assert.match(skin, /body\.tab-hidden \.ov\.pal/)
  assert.doesNotMatch(app.slice(app.indexOf('function renderPalette')), /#list'\)\.innerHTML/)
})

test('pagination: nothing scrolls, lists page by measured height, page keys do not take Tab, the pager flags urgent rows elsewhere', async () => {
  const [app, html, css, readme] = await Promise.all([read('public/app.js'), read('public/index.html'), read('public/app.css'), read('README.md')])
  assert.match(css, /html,body\{height:100%;overflow:hidden\}/)
  const paged = css.replace(/\.lane-body\.scroll[^{]*\{[^}]*\}/g, '') // bar the flagged scrolling lanes
  assert.doesNotMatch(paged, /overflow(-[xy])?:\s*(auto|scroll)/) // no element may scroll
  assert.doesNotMatch(paged, /scrollbar-width/)
  assert.doesNotMatch(app, /scrollIntoView/) // nothing to scroll to
  for (const fn of ['renderTree', 'renderParked', 'render']) assert.match(app, new RegExp(`function ${fn}\\(\\) \\{\\n(  \\w+\\(\\)\\n)+  paginateList\\(\\)`)) // every list view is paged
  assert.match(app, /paginate\(heights, heads, avail, extras\)/) // the selection never moves a page break
  assert.match(app, /e\.key === 'PageDown' \|\| e\.key === '\]'/)
  assert.match(app, /e\.key === 'PageUp' \|\| e\.key === '\['/)
  assert.match(app, /if \(at >= 0\) page = pageOfIndex\(pages, at\)/) // the selection is never left off screen
  assert.match(app, /flagElsewhere\(pageUrgency\(\), page\)/)
  assert.match(app, /addEventListener\('wheel'/)
  assert.match(app, /addEventListener\('touchend'/)
  assert.match(app, /windowAround\(h\.idx, entries\.length/) // the palette windows its results
  assert.match(app, /windowAround\(pick\.idx/) // so does the attach picker
  assert.match(html, /id="pager"/)
  assert.match(sheet(html), /<kbd>\]<\/kbd> <kbd>\[<\/kbd>/)
  assert.match(readme, /`\]`\/`\[`/)
  // Tab keeps switching views: the page keys are separate
  assert.match(app, /e\.key !== 'Tab'/)
})

test('update app: a banner and a dialog (palette command), version from the server, hard refresh drops caches and reloads', async () => {
  const [app, html, server, palette] = await Promise.all([read('public/app.js'), read('public/index.html'), read('server.mjs'), read('public/palette.js')])
  assert.match(html, /id="ovUpd"/)
  assert.match(html, /id="updBanner"/)
  assert.match(palette, /id: 'update'/)
  assert.match(app, /update: openUpdate/)
  assert.match(app, /noteVersion\(d\.version\)/)
  assert.match(app, /getRegistrations/)
  assert.match(app, /caches\?\.keys\?\.\(\)/)
  assert.match(app, /location\.replace\(`\$\{location\.pathname\}\?v=\$\{Date\.now\(\)\}`\)/)
  assert.match(server, /pathname === '\/api\/version'/)
  assert.match(server, /lastVersion/)
})

test('session links: chips on queue and tree cards re-check the URL, open in a new tab and never trigger the row', async () => {
  const [app, css, server, hook] = await Promise.all([read('public/app.js'), read('public/app.css'), read('lib/tree.mjs'), read('hooks/zarvis-hook.mjs')])
  assert.match(app, /safeUrl\(l\?\.url\)/) // the browser re-validates
  assert.match(app, /<a class="lk" href="\$\{esc\(l\.url\)\}" target="_blank" rel="noopener noreferrer"/)
  assert.match(app, /\$\{cmd\}|cmd \+\n    linksHtml\(r\) \+\n    bgList\(r, now\)/) // inside the measured queue row
  assert.match(app, /<\/div>\$\{linksHtml\(r\)\}\$\{earlierRunsHtml\(r\)\}\$\{bgList\(r\)\}<span class="go">/) // and the tree row
  assert.match(app, /if \(e\.target\.closest\('\.lk'\)\) \{[^]*?\n      return\n    \}\n    sel = q\.dataset\.id/) // a chip click (web or file) returns before the row selects or redraws
  assert.match(app, /class="lk lkf" data-u=/) // a file link is a button, never an href
  assert.match(app, /closest\('\.q'\) && !e\.target\.closest\('\.lk, \.lkm'\)\) openSel/) // nor a double-click open
  assert.doesNotMatch(css.slice(css.indexOf('.lks{')), /animation/) // chips never animate, so a redraw restarts nothing
  assert.match(server, /links: links\[n\.sessionId\] \|\| \[\]/) // tree nodes
  assert.match(server, /links: links\[r\.sessionId\] \|\| \[\]/)
  assert.match(hook, /'links', `\$\{id\}\.json`/) // SessionEnd removes them
})

test('handoff (H) and cross-harness review (R) keys are wired in app.js, palette.js, index.html, and docs', async () => {
  const [app, html, pal, readme] = await Promise.all([read('public/app.js'), read('public/index.html'), read('public/palette.js'), read('README.md')])
  assert.match(app, /e\.key === 'H' && \(view === 'queue' \|\| view === 'tree' \|\| view === 'parked'\)/)
  assert.match(app, /e\.key === 'R' && \(view === 'queue' \|\| view === 'tree' \|\| view === 'parked'\)/)
  assert.match(app, /handoffBtnHtml\(r/)
  assert.match(pal, /id: 'handoff-claude'/)
  assert.match(pal, /id: 'review-claude'/)
  assert.match(sheet(html), /<kbd>H<\/kbd>/)
  assert.match(sheet(html), /<kbd>R<\/kbd>/)
  assert.match(readme, /`H` \(Shift\+H\) hands off/)
  assert.match(readme, /`R` \(Shift\+R\) launches/)
})

test('notification center: Shift+N, bell button, outside #list, palette command, documented', async () => {
  const [app, html, css, palette, readme] = await Promise.all([
    read('public/app.js'),
    read('public/index.html'),
    read('public/app.css'),
    read('public/palette.js'),
    read('README.md'),
  ])
  assert.match(app, /e\.key === 'N'\) \{ e\.preventDefault\(\); setNotifDrawer\(!notifOpen\) \}/)
  assert.match(app, /notifications: \(\) => setNotifDrawer\(!notifOpen\)/)
  assert.match(app, /Notification\.requestPermission\(\)/)
  assert.match(html, /id="notifBtn"/)
  assert.match(html, /id="notifDrawer"/)
  assert.ok(html.indexOf('id="notifDrawer"') > html.indexOf('</main>'), 'drawer lives outside #list')
  assert.match(sheet(html), /<kbd>N<\/kbd><\/span><span class="kd">Notification center/)
  assert.match(css, /@media \(prefers-reduced-motion:reduce\)\{\.notif-drawer\{transition:none;transform:none\}\}/)
  assert.match(palette, /id: 'notifications'/)
  assert.match(readme, /`N` \(Shift\+N\) open\/close the Notification Center/)
})

test('l switches the queue between three lanes and the single list: remembered, chip, palette, paged per lane, documented', async () => {
  const [app, html, css, pal, readme] = await Promise.all([read('public/app.js'), read('public/index.html'), read('public/app.css'), read('public/palette.js'), read('README.md')])
  assert.match(app, /let lanesOn = false/)
  assert.match(app, /lanesOn = parseLanes\(localStorage\.getItem\('zarvis\.lanes'\)\)/)
  assert.match(app, /localStorage\.setItem\('zarvis\.lanes'/)
  assert.match(app, /e\.key === 'l'\) \{ e\.preventDefault\(\); toggleLanesKey\(\) \}/)
  assert.match(app, /'queue-lanes': toggleLanesKey/)
  assert.match(pal, /id: 'queue-lanes', group: 'Screen'[^\n]*key: 'l'/)
  assert.match(app, /data-ln="1"/) // the chip in the filter bar
  assert.match(app, /else if \(c && c\.dataset\.ln\) toggleLanesKey\(\)/)
  // Lanes take the same filtered rows as the list, in the same j/k order they are drawn in.
  assert.match(app, /useLanes\(\) \? splitLanes\(rest, sectionOf\)\.flat\(\) : rest/)
  assert.match(app, /if \(useLanes\(\)\) list\.innerHTML = sharedWarnHtml\(rest\) \+ lanesHtml\(rest, now\)/)
  assert.match(app, /if \(view === 'queue' && \$\('#list > \.lanes'\)\) return laneScroll \? scrollLanes\(\) : paginateLanes\(\)/)
  assert.match(app, /laneElsewhere\(laneInfo\.pages, laneUrgency\(\), laneAt\)/)
  assert.match(app, /followLanes\(pages, ids, laneAt, renaming \|\| sel, laneAnchors\)/)
  assert.match(app, /data-turn="1"/) // each lane heading has its own arrows
  assert.match(app, /hopLane\(laneInfo\.ids, shownSlices\(\), sel, dir\)/)
  // Scrolling lanes are a feature flag: off by default, remembered, switched from a chip or the palette.
  assert.match(app, /let laneScroll = false/)
  assert.match(app, /localStorage\.setItem\('zarvis\.laneScroll'/)
  assert.match(app, /return laneScroll \? scrollLanes\(\) : paginateLanes\(\)/)
  assert.match(app, /'queue-scroll': toggleLaneScroll/)
  assert.match(pal, /id: 'queue-scroll'/)
  assert.match(css, /\.lanes\{display:grid;grid-template-columns:repeat\(3,minmax\(0,1fr\)\)/)
  assert.doesNotMatch(css.slice(css.indexOf('Queue lanes (l)')), /animation/)
  assert.match(sheet(html), /<kbd>l<\/kbd><\/span><span class="kd">Queue lanes/)
  assert.match(readme, /`l` queue lanes/)
})

test('view keys: every key the docs give for a view switches to it in the code', async () => {
  const [app, readme] = await Promise.all([read('public/app.js'), read('README.md')])
  const views = { Queue: 'queue', Roles: 'tree', Parked: 'parked', Schedule: 'schedule', Costs: 'costs', 'role tree': 'tree' }
  const bound = (name) => [...app.matchAll(new RegExp(`e\\.key === '(.)'\\) setView\\('${views[name] || name}'\\)`, 'g'))].map((m) => m[1])
  const ticked = (s) => [...s.matchAll(/`([^`\n]+)`/g)].map((m) => m[1])
  const claims = [
    ...[...readme.matchAll(/^\| (Queue|Roles|Parked|Schedule|Costs) \| ([^|]*`[^|]*) \|/gm)].map((m) => [m[1], m[2]]), // the README's view table
    ...[...readme.matchAll(/((?:`[^`\n]+`(?: or )?)+) for the (queue|role tree)/g)].map((m) => [m[2] === 'queue' ? 'Queue' : 'role tree', m[1]]), // prose in README and docs
  ]
  assert.ok(claims.length >= 7, 'the view table and the prose mentions were found')
  for (const [view, keys] of claims) {
    for (const key of ticked(keys)) assert.ok(bound(view).includes(key), `docs give \`${key}\` for ${view}; app.js binds ${bound(view).join(', ')}`)
  }
})

test('an empty Queue with no hook signal says what to do', async () => {
  const app = await read('public/app.js')
  const hint = app.slice(app.indexOf('function noHooksHint'), app.indexOf('function render()'))
  assert.match(hint, /hookStatus !== 'absent'/)
  for (const cmd of ['npm run setup', 'restart', 'npm run doctor']) assert.ok(hint.includes(cmd), cmd)
  assert.equal((app.match(/\$\{[^}]*noHooksHint\(\)\}/g) || []).length, 2)
})
