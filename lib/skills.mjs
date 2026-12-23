// The role skills Zarvis installs. The shipped SKILL.md files are templates: {{ZARVIS_DIR}} becomes the absolute
// path of the clone at install.
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { dqEscape } from './shell.mjs'

export const CLONE_DIR = fileURLToPath(new URL('..', import.meta.url)).replace(/[\\/]$/, '')
export const SKILL_NAMES = ['zarvis-interface', 'zarvis-manager', 'zarvis-worker']
const PLACEHOLDER = '{{ZARVIS_DIR}}'

export const skillSource = (cloneDir, name) => path.join(cloneDir, 'skills', name, 'SKILL.md')

/** The placeholder sits inside double quotes in the skill's commands, so the path is escaped for that. */
export const renderSkill = (template, dir = CLONE_DIR) => template.split(PLACEHOLDER).join(dqEscape(dir))

/** Is `text` the template rendered for some clone path? (Then it is ours, even if the clone has moved.) */
export function isRendered(text, template) {
  const esc = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const [head, ...tail] = template.split(PLACEHOLDER).map(esc)
  if (!tail.length) return text === template
  return new RegExp(`^${head}([^\\n]+?)${tail.join('\\1')}$`).test(text)
}
