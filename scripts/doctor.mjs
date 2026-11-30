#!/usr/bin/env node
// Self-diagnostic CLI for Zarvis hooks, skills, sources, and ~/.zarvis/ hygiene.
// Read-only by default; --fix only cleans safe Zarvis-owned files under ZARVIS_HOME.
import { runDoctor } from '../lib/doctor.mjs'

process.exitCode = await runDoctor(process.argv.slice(2))
