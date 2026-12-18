#!/usr/bin/env node
// Request / release / list named outside resources (a deploy slot, a shared service, a fixture) in Zarvis's own
// store, queueing behind the current holder. Zero dependencies; works with the server stopped. See lib/resources-cli.mjs.
import { runResource } from '../lib/resources-cli.mjs'

process.exit(await runResource(process.argv.slice(2)))
