/**
 * Offline historical session-binding recovery for `dsh-ntr/agents.json`.
 *
 * Completely decoupled from the runtime bridge (`index.js` never imports this
 * module). Default execution is read-only (`apply: false`). Never mutates
 * input objects in place and always writes a timestamped backup before applying.
 */

import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const CACHE_KEY_MAX = 64
const HASHED_SESSION_RE = /^h:session:[0-9a-f]+$/

/**
 * Exact replica of DS Bot's `stableCacheKey` algorithm (`ds-bot/src/host/cache-key.js`).
 */
export function stableCacheKey(namespace, ...parts) {
  if (typeof namespace !== 'string' || namespace === '' || parts.some(part => typeof part !== 'string')) {
    return undefined
  }
  const encoded = JSON.stringify([namespace, ...parts])
  const label = namespace
    .replace(/[^\x21-\x7E]/g, '')
    .replace(/[^A-Za-z0-9_.-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24) || 'cache'
  const prefix = `h:${label}`
  const digest = createHash('sha256')
    .update(encoded)
    .digest('hex')
    .slice(0, CACHE_KEY_MAX - prefix.length - 1)
  return `${prefix}:${digest}`
}

export function isHashedSessionId(value) {
  return typeof value === 'string' && HASHED_SESSION_RE.test(value)
}

export function defaultDshHome(env = process.env) {
  return env.DSH_HOME && env.DSH_HOME.trim() !== ''
    ? env.DSH_HOME.trim()
    : join(homedir(), '.dsh')
}

export function collectCandidateSessionIds({ agentsData, projCacheDir, sessionsDir } = {}) {
  const candidates = new Set()

  if (agentsData && typeof agentsData === 'object' && agentsData.conversations && typeof agentsData.conversations === 'object') {
    for (const key of Object.keys(agentsData.conversations)) {
      if (typeof key === 'string' && key !== '' && !isHashedSessionId(key)) {
        candidates.add(key)
      }
    }
  }

  if (projCacheDir && existsSync(projCacheDir)) {
    for (const entry of readdirSync(projCacheDir)) {
      if (!entry.endsWith('.json')) continue
      const id = entry.slice(0, -'.json'.length)
      if (id !== '' && !isHashedSessionId(id)) candidates.add(id)
    }
  }

  if (sessionsDir && existsSync(sessionsDir)) {
    for (const entry of readdirSync(sessionsDir)) {
      const id = entry.replace(/\.json$/, '')
      if (id !== '' && !isHashedSessionId(id)) candidates.add(id)
    }
  }

  return [...candidates]
}

function buildReverseIndex(candidateIds) {
  const index = new Map()
  for (const raw of candidateIds) {
    if (typeof raw !== 'string' || raw === '' || isHashedSessionId(raw)) continue
    const hashed = stableCacheKey('session', raw)
    if (!hashed) continue
    let matches = index.get(hashed)
    if (!matches) {
      matches = new Set()
      index.set(hashed, matches)
    }
    matches.add(raw)
  }
  return index
}

function mergeConversationEntry(realEntry, hashedEntry) {
  const realObj = realEntry && typeof realEntry === 'object' ? realEntry : {}
  const hashObj = hashedEntry && typeof hashedEntry === 'object' ? hashedEntry : {}
  const merged = { ...hashObj, ...realObj }
  if (hashObj.locked === true) merged.locked = true
  return merged
}

/**
 * Computes a pure, side-effect-free recovery plan for `agents.json`.
 */
export function planHistoryRecovery(agentsData, candidateIds) {
  if (!agentsData || typeof agentsData !== 'object') {
    throw new TypeError('agentsData must be a non-null object')
  }
  const reverse = buildReverseIndex(candidateIds)
  const nextData = structuredClone(agentsData)

  const chatReport = {
    alreadyClean: 0,
    recoverable: [],
    skippedConflicts: [],
    ambiguous: [],
    unmatched: [],
  }

  const convReport = {
    alreadyClean: 0,
    recoverable: [],
    ambiguous: [],
    unmatched: [],
  }

  const rows = Array.isArray(nextData.chatSessions) ? nextData.chatSessions : []
  const occupiedKeys = new Set()
  for (const row of rows) {
    if (row && typeof row.dshSessionId === 'string' && !isHashedSessionId(row.dshSessionId)) {
      occupiedKeys.add(`${row.dshSessionId}\u0000${row.agentId ?? ''}`)
    }
  }

  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]
    const id = row?.dshSessionId
    if (!isHashedSessionId(id)) {
      chatReport.alreadyClean += 1
      continue
    }
    const matches = reverse.get(id)
    if (!matches || matches.size === 0) {
      chatReport.unmatched.push({ index: i, hashedId: id, agentId: row.agentId })
      continue
    }
    if (matches.size > 1) {
      chatReport.ambiguous.push({ index: i, hashedId: id, candidates: [...matches], agentId: row.agentId })
      continue
    }
    const [originalId] = matches
    const targetKey = `${originalId}\u0000${row.agentId ?? ''}`
    if (occupiedKeys.has(targetKey)) {
      chatReport.skippedConflicts.push({ index: i, hashedId: id, targetId: originalId, agentId: row.agentId })
      continue
    }
    occupiedKeys.add(targetKey)
    row.dshSessionId = originalId
    chatReport.recoverable.push({ index: i, hashedId: id, targetId: originalId, agentId: row.agentId })
  }

  const conversations = nextData.conversations && typeof nextData.conversations === 'object'
    ? nextData.conversations
    : undefined

  if (conversations) {
    for (const key of Object.keys(conversations)) {
      if (!isHashedSessionId(key)) {
        convReport.alreadyClean += 1
        continue
      }
      const matches = reverse.get(key)
      if (!matches || matches.size === 0) {
        convReport.unmatched.push({ hashedId: key })
        continue
      }
      if (matches.size > 1) {
        convReport.ambiguous.push({ hashedId: key, candidates: [...matches] })
        continue
      }
      const [originalId] = matches
      const merged = mergeConversationEntry(conversations[originalId], conversations[key])
      conversations[originalId] = merged
      delete conversations[key]
      convReport.recoverable.push({ hashedId: key, targetId: originalId, mergedExisting: Object.prototype.hasOwnProperty.call(agentsData.conversations, originalId) })
    }
  }

  const hasChanges = chatReport.recoverable.length > 0 || convReport.recoverable.length > 0

  return {
    hasChanges,
    chatSessions: chatReport,
    conversations: convReport,
    nextData,
  }
}

function formatBackupStamp(date = new Date()) {
  const pad = n => String(n).padStart(2, '0')
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
    '-',
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds()),
  ].join('')
}

/**
 * Runs recovery in dry-run (default) or apply mode with backup + atomic rename.
 */
export function runHistoryRecovery({
  agentsPath,
  projCacheDir,
  sessionsDir,
  candidateIds,
  apply = false,
  now = new Date(),
}) {
  if (!agentsPath || !existsSync(agentsPath)) {
    throw new Error(`agents.json not found at ${agentsPath}`)
  }
  const raw = readFileSync(agentsPath, 'utf8')
  const agentsData = JSON.parse(raw)
  const candidates = candidateIds ?? collectCandidateSessionIds({ agentsData, projCacheDir, sessionsDir })
  const plan = planHistoryRecovery(agentsData, candidates)

  let backupPath = null
  let applied = false

  if (apply && plan.hasChanges) {
    backupPath = `${agentsPath}.bak.${formatBackupStamp(now)}`
    copyFileSync(agentsPath, backupPath)
    const tmpPath = `${agentsPath}.tmp.${process.pid}`
    writeFileSync(tmpPath, `${JSON.stringify(plan.nextData, null, 2)}\n`, 'utf8')
    renameSync(tmpPath, agentsPath)
    applied = true
  }

  return {
    agentsPath,
    candidateCount: candidates.length,
    applyRequested: apply,
    applied,
    backupPath,
    hasChanges: plan.hasChanges,
    chatSessions: plan.chatSessions,
    conversations: plan.conversations,
  }
}
