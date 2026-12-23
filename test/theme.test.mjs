// The theme list is written out in theme.js, theme-boot.js, the palette and themes.css: keep them in step.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { COMMANDS } from '../public/palette.js'

const read = (f) => fs.readFileSync(new URL(`../public/${f}`, import.meta.url), 'utf8')
const ids = [...read('theme.js').matchAll(/\{ id: '([a-z]+)', label:/g)].map((m) => m[1])
const added = ids.filter((id) => id !== 'hud')

test('every theme has a palette command', () => {
  assert.equal(ids[0], 'hud')
  for (const id of ids) assert.ok(COMMANDS.some((c) => c.id === `theme-${id}`), `command for ${id}`)
})

test('the pre-paint script restores exactly the added themes', () => {
  const boot = /\[([^\]]*)\]\.includes/.exec(read('theme-boot.js'))[1]
  assert.deepEqual([...boot.matchAll(/'([a-z]+)'/g)].map((m) => m[1]), added)
})

test('each added theme has a palette in themes.css, and nothing there styles the default', () => {
  const css = read('themes.css')
  for (const id of added) assert.ok(css.includes(`:root[data-theme=${id}]{`), `variables for ${id}`)
  assert.ok(!/^\s*(:root\{|body\{)/m.test(css), 'no unscoped page rules')
})
