#!/usr/bin/env node
/**
 * Standalone offline recovery CLI for historical `h:session:*` bindings in
 * `dsh-ntr/agents.json`.
 *
 * Defaults to `--dry-run` (read-only). Only modifies `agents.json` when
 * `--apply` is explicitly passed, after verifying DSH is not running (unless
 * `--force` is supplied) and writing a timestamped backup.
 */

import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { defaultDshHome, runHistoryRecovery } from '../src/history.js'

function parseArgs(argv) {
  const args = {
    dshHome: defaultDshHome(),
    agentsPath: undefined,
    apply: false,
    force: false,
    json: false,
    help: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token === '--apply') args.apply = true
    else if (token === '--dry-run') args.apply = false
    else if (token === '--force') args.force = true
    else if (token === '--json') args.json = true
    else if (token === '--help' || token === '-h') args.help = true
    else if (token === '--dsh-home' && argv[i + 1]) args.dshHome = argv[++i]
    else if (token === '--agents' && argv[i + 1]) args.agentsPath = argv[++i]
    else throw new Error(`Unknown argument: ${token}`)
  }
  return args
}

function isDshDesktopRunning() {
  if (process.platform !== 'win32') return false
  try {
    const output = execFileSync('tasklist', ['/FI', 'IMAGENAME eq DeepSeek Harness.exe', '/NH'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    return /DeepSeek Harness\.exe/i.test(output)
  } catch {
    return false
  }
}

function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    console.log([
      'Usage: node scripts/recover-history.mjs [options]',
      '',
      'Options:',
      '  --dry-run           Preview recoverable records without modifying files (default)',
      '  --apply             Create a backup and apply recovered bindings to agents.json',
      '  --dsh-home <path>   Override DSH_HOME (default: $DSH_HOME or ~/.dsh)',
      '  --agents <path>     Override agents.json path',
      '  --force             Bypass running-DSH safety check when using --apply',
      '  --json              Output machine-readable JSON report',
      '  -h, --help          Show this help message',
    ].join('\n'))
    return
  }

  if (args.apply && !args.force && isDshDesktopRunning()) {
    console.error(
      'Refusing to apply while "DeepSeek Harness.exe" is running.\n'
      + 'dsh-ntr keeps agents.json in memory and will overwrite external edits on exit.\n'
      + 'Close DeepSeek Harness completely first, then re-run with --apply (or pass --force to override).',
    )
    process.exitCode = 2
    return
  }

  const agentsPath = args.agentsPath ?? join(args.dshHome, 'dsh-ntr', 'agents.json')
  const projCacheDir = join(args.dshHome, 'storages', 'session_projcache', 'sessions')
  const sessionsDir = join(args.dshHome, 'sessions')

  const result = runHistoryRecovery({
    agentsPath,
    projCacheDir,
    sessionsDir,
    apply: args.apply,
  })

  if (args.json) {
    console.log(JSON.stringify(result, null, 2))
    return
  }

  console.log(`Mode: ${result.applyRequested ? (result.applied ? 'APPLIED' : 'APPLY (no changes needed)') : 'DRY-RUN (no files modified)'}`)
  console.log(`File: ${result.agentsPath}`)
  console.log(`Candidate session IDs scanned: ${result.candidateCount}`)
  console.log(
    `chatSessions: clean=${result.chatSessions.alreadyClean}, `
    + `recoverable=${result.chatSessions.recoverable.length}, `
    + `conflicts=${result.chatSessions.skippedConflicts.length}, `
    + `ambiguous=${result.chatSessions.ambiguous.length}, `
    + `unmatched=${result.chatSessions.unmatched.length}`,
  )
  console.log(
    `conversations: clean=${result.conversations.alreadyClean}, `
    + `recoverable=${result.conversations.recoverable.length}, `
    + `ambiguous=${result.conversations.ambiguous.length}, `
    + `unmatched=${result.conversations.unmatched.length}`,
  )
  if (result.backupPath) {
    console.log(`Backup written: ${result.backupPath}`)
  }
}

try {
  main()
} catch (error) {
  console.error(error?.message ?? String(error))
  process.exitCode = 1
}
