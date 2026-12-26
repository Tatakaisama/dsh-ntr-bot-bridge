/**
 * Unit tests for offline historical `agents.json` recovery (`src/history.js`).
 */

import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  collectCandidateSessionIds,
  isHashedSessionId,
  planHistoryRecovery,
  runHistoryRecovery,
  stableCacheKey,
} from '../src/history.js'

test('stableCacheKey matches DS Bot verified hash vector', () => {
  assert.equal(
    stableCacheKey('session', 'session-a1c857fa-f29d-44a7-a34c-6c5b484e5de5'),
    'h:session:f79bc5638eae797eac91f0c84b92074820af87dd168a858ffb0f0c',
  )
  assert.equal(isHashedSessionId('h:session:f79bc5638eae797eac91f0c84b92074820af87dd168a858ffb0f0c'), true)
  assert.equal(isHashedSessionId('session-a1c857fa-f29d-44a7-a34c-6c5b484e5de5'), false)
})

test('planHistoryRecovery restores hashed chatSessions, merges conversations, skips conflicts & unmatched, without mutating input', () => {
  const real1 = 'session-11111111-1111-4111-8111-111111111111'
  const real2 = 'session-22222222-2222-4222-8222-222222222222'
  const realConflict = 'session-33333333-3333-4333-8333-333333333333'
  const hash1 = stableCacheKey('session', real1)
  const hash2 = stableCacheKey('session', real2)
  const hashConflict = stableCacheKey('session', realConflict)
  const hashUnknown = stableCacheKey('session', 'session-unknown-not-in-candidates')

  const input = {
    version: 1,
    conversations: {
      [real1]: { agentId: 'agy', modelId: 'agy@gemini-4-neon' },
      [hash1]: { agentId: 'agy', modelId: 'agy@gemini-4-neon', effort: 'high', mode: 'auto', locked: true },
      [hash2]: { agentId: 'codex', modelId: 'codex@gpt-6', locked: true },
      [hashUnknown]: { agentId: 'agy', locked: true },
    },
    chatSessions: [
      { sessionId: 'acp-clean', agentId: 'agy', dshSessionId: realConflict },
      { sessionId: 'acp-1', agentId: 'agy', dshSessionId: hash1 },
      { sessionId: 'acp-2', agentId: 'codex', dshSessionId: hash2 },
      { sessionId: 'acp-conflict', agentId: 'agy', dshSessionId: hashConflict },
      { sessionId: 'acp-unknown', agentId: 'agy', dshSessionId: hashUnknown },
    ],
  }
  const snapshotBefore = JSON.stringify(input)

  const plan = planHistoryRecovery(input, [real1, real2, realConflict])

  // Input must never be mutated
  assert.equal(JSON.stringify(input), snapshotBefore)
  assert.equal(plan.hasChanges, true)

  assert.equal(plan.chatSessions.alreadyClean, 1)
  assert.equal(plan.chatSessions.recoverable.length, 2)
  assert.equal(plan.chatSessions.skippedConflicts.length, 1)
  assert.equal(plan.chatSessions.unmatched.length, 1)

  assert.equal(plan.nextData.chatSessions[1].dshSessionId, real1)
  assert.equal(plan.nextData.chatSessions[2].dshSessionId, real2)
  assert.equal(plan.nextData.chatSessions[3].dshSessionId, hashConflict) // conflict untouched
  assert.equal(plan.nextData.chatSessions[4].dshSessionId, hashUnknown) // unmatched untouched

  // Conversations merged cleanly
  assert.deepEqual(plan.nextData.conversations[real1], {
    agentId: 'agy',
    modelId: 'agy@gemini-4-neon',
    effort: 'high',
    mode: 'auto',
    locked: true,
  })
  assert.deepEqual(plan.nextData.conversations[real2], {
    agentId: 'codex',
    modelId: 'codex@gpt-6',
    locked: true,
  })
  assert.equal(hash1 in plan.nextData.conversations, false)
  assert.equal(hash2 in plan.nextData.conversations, false)
  assert.equal(hashUnknown in plan.nextData.conversations, true)
})

test('runHistoryRecovery defaults to read-only dry-run, and --apply creates backup and is idempotent', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-ntr-bot-bridge-test-'))
  try {
    const projCacheDir = join(dir, 'projcache')
    const agentsPath = join(dir, 'agents.json')
    const realId = 'session-aaaa1111-2222-4333-8444-555555555555'
    const hashedId = stableCacheKey('session', realId)

    const initial = {
      version: 1,
      conversations: {
        [realId]: { agentId: 'agy', modelId: 'agy@neon' },
        [hashedId]: { agentId: 'agy', modelId: 'agy@neon', locked: true, effort: 'high' },
      },
      chatSessions: [{ sessionId: 'acp-x', agentId: 'agy', dshSessionId: hashedId }],
    }
    writeFileSync(agentsPath, JSON.stringify(initial, null, 2), 'utf8')

    // Candidate collection from agents.json alone
    const candidates = collectCandidateSessionIds({ agentsData: initial, projCacheDir })
    assert.deepEqual(candidates, [realId])

    // 1. Dry-run (default) must NOT touch disk
    const dry = runHistoryRecovery({ agentsPath, projCacheDir })
    assert.equal(dry.applied, false)
    assert.equal(dry.backupPath, null)
    assert.equal(dry.hasChanges, true)
    assert.equal(readdirSync(dir).length, 1)
    assert.deepEqual(JSON.parse(readFileSync(agentsPath, 'utf8')), initial)

    // 2. Apply creates backup + updates agents.json
    const applied = runHistoryRecovery({
      agentsPath,
      projCacheDir,
      apply: true,
      now: new Date(2026, 11, 26, 22, 30, 0),
    })
    assert.equal(applied.applied, true)
    assert.ok(applied.backupPath && applied.backupPath.endsWith('agents.json.bak.20261226-223000'))
    assert.deepEqual(JSON.parse(readFileSync(applied.backupPath, 'utf8')), initial)

    const updated = JSON.parse(readFileSync(agentsPath, 'utf8'))
    assert.equal(updated.chatSessions[0].dshSessionId, realId)
    assert.equal(updated.conversations[realId].locked, true)
    assert.equal(hashedId in updated.conversations, false)

    // 3. Second apply is a no-op (idempotent)
    const second = runHistoryRecovery({ agentsPath, projCacheDir, apply: true })
    assert.equal(second.hasChanges, false)
    assert.equal(second.applied, false)
    assert.equal(second.backupPath, null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
