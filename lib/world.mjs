// What the CLIs (and the server's cost report) read from disk about every session: the app's records, Antigravity,
// state.json, the role registry, hook markers and Zarvis's own per-session files, plus the price table and where each
// session's transcript is (`transcriptOf`).
import { readMarkers, BLOCKED_DIR, WORKING_DIR, ZARVIS_HOME } from './markers.mjs'
import { readState } from './state.mjs'
import { readAllTasks } from './tasks.mjs'
import { readAllLinks } from './links.mjs'
import { readScmCache } from './scm.mjs'
import { readAllReports } from './reports.mjs'
import { readTags } from './project-tags.mjs'
import { readJobs } from './schedule.mjs'
import { schedulesBySession } from './schedule-owner.mjs'
import { scanDesktopRecords, scanAntigravitySessions } from './sessions.mjs'
import { roleRegistry } from './registry.mjs'
import { loadPricing } from './pricing.mjs'
import { transcriptFor } from './tree.mjs'

/** The real world; tests pass their own with the same shape. */
export async function liveDeps() {
  const [{ records, deleted }, state, antigravity] = await Promise.all([scanDesktopRecords(), readState(), scanAntigravitySessions()])
  return { records, deleted, state, antigravity, roles: await roleRegistry(state), markers: await readMarkers(BLOCKED_DIR), working: await readMarkers(WORKING_DIR), tasks: await readAllTasks(ZARVIS_HOME), links: await readAllLinks(ZARVIS_HOME), scmCache: await readScmCache(ZARVIS_HOME), reports: await readAllReports(ZARVIS_HOME), schedules: schedulesBySession(await readJobs(ZARVIS_HOME)), projectTags: await readTags(ZARVIS_HOME), prices: (await loadPricing(ZARVIS_HOME)).prices, transcriptOf: transcriptFor }
}
