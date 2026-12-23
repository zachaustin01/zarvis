// Themes. The default (HUD) is app.css alone; every other theme is a data-theme on <html> that themes.css styles.
import { load, save, toast } from './dom.js'
import { render } from './state.js'
import { renderSchedule } from './view-schedule.js'
import { renderCosts } from './view-costs.js'

export const THEMES = [
  { id: 'hud', label: 'HUD', chrome: '#05080d' },
  { id: 'synthwave', label: 'Synthwave', chrome: '#17092b' },
  { id: 'blueprint', label: 'Blueprint', chrome: '#0f3a6b' },
  { id: 'core', label: 'Assistant core', chrome: '#070503' },
]

/** The stored choice read back; anything unknown is the default. */
export const parseTheme = (v) => (THEMES.some((t) => t.id === v) ? v : 'hud')

function apply(id) {
  const root = document.documentElement
  if (id === 'hud') delete root.dataset.theme
  else root.dataset.theme = id
  const meta = document.querySelector('meta[name="theme-color"]')
  if (meta) meta.content = THEMES.find((t) => t.id === id).chrome
}

export function setTheme(id) {
  const theme = parseTheme(id)
  save('theme', theme)
  apply(theme)
  // Fonts and layout can change how many rows fit: draw again.
  render()
  renderSchedule(true)
  renderCosts(true)
  toast(`Theme: ${THEMES.find((t) => t.id === theme).label}${theme === 'core' ? ' (the core shows in a wide window with lanes on: l)' : ''}`)
}

export const cycleTheme = () => {
  const at = THEMES.findIndex((t) => t.id === parseTheme(load('theme')))
  setTheme(THEMES[(at + 1) % THEMES.length].id)
}

/** At boot: match the browser chrome colour to the theme theme-boot.js already set. */
export const initTheme = () => apply(parseTheme(load('theme')))
