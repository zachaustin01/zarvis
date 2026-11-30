import { runScmCli } from '../lib/scm-cli.mjs'

process.exitCode = await runScmCli(process.argv.slice(2))
