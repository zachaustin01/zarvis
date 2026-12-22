#!/usr/bin/env node
// Manage reusable Project Cues in ~/.zarvis/cues.json. Zero dependencies; works with the server stopped.
import { runCue } from '../lib/cues-cli.mjs'

process.exitCode = await runCue(process.argv.slice(2)) // not process.exit(): piped output larger than the pipe buffer would be cut off
