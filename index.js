/**
 * dsh-ntr-bot-bridge — DSH backend compatibility plugin.
 *
 * Prevents `ds-bot`'s `cacheAffinitySession` `llm/stream` middleware from
 * rewriting `options.sessionId` on `dsh-ntr` (`provider === 'acp'`) requests.
 * Named exports only (DSH plugin loader contract).
 */

import { createBridge } from './src/bridge.js'
import { loggerOf } from './src/match.js'

export const name = 'dsh-ntr-bot-bridge'
export const inject = []

export function apply(ctx) {
  let bridge
  try {
    bridge = createBridge(ctx)
  } catch (error) {
    loggerOf(ctx).warn(
      `dsh-ntr-bot-bridge: failed to initialize safely; standing down without blocking DSH startup (${error?.message ?? String(error)})`,
    )
    return
  }

  if (typeof ctx?.effect === 'function') {
    ctx.effect(() => () => bridge.dispose(), 'dsh-ntr-bot-bridge: acp sessionId guard')
  }
  return bridge
}
