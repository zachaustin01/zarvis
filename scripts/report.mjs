#!/usr/bin/env node
// Record or inspect a structured worker report in ~/.zarvis/reports/<sessionId>.json.
// Zero dependencies; works with the server stopped. See lib/reports-cli.mjs.
import { runReport } from '../lib/reports-cli.mjs'

process.exit(await runReport(process.argv.slice(2)))
