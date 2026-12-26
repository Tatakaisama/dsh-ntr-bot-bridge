/**
 * Core Scheme B runtime bridge for `dsh-ntr-bot-bridge`.
 *
 * Wraps only `ds-bot`'s `cacheAffinitySession` listener on `llm/stream` so
 * requests with `options.provider === 'acp'` pass directly to `next()` without
 * mutating or re-entering `options.sessionId`.
 */

import {
  DS_BOT_PLUGIN_NAME,
  DS_NTR_PLUGIN_NAME,
  TARGET_EVENT,
  WRAPPER_TAG,
  detectAcpActive,
  getStreamHooks,
  hasActivePlugin,
  isAcpStreamRequest,
  isOwnedByPlugin,
  isTargetCacheAffinityListener,
  isTargetHook,
  isWrappedCallback,
  loggerOf,
  wrapperMetaOf,
} from './match.js'

export function createBridge(ctx, { logger: customLogger } = {}) {
  const log = customLogger ?? loggerOf(ctx)
  let disposed = false
  let acpActive = false
  let syncQueued = false
  let engagedLogged = false

  // Hooks wrapped in place via `ctx.events._hooks['llm/stream']`.
  const wrappedHooks = new Map()
  // Wrappers installed synchronously via Cordis `internal/listener`.
  const interceptedWrappers = new Set()
  // Deduplicated diagnostic keys to avoid repeated warning spam.
  const warnedKeys = new Set()
  const disposers = []

  const bridgeToken = Symbol('dsh-ntr-bot-bridge.instance')

  function warnOnce(key, message) {
    if (warnedKeys.has(key)) return
    warnedKeys.add(key)
    log.warn(message)
  }

  function makeGuard(original) {
    const state = { active: true }
    function acpCacheAffinityGuard(options, next) {
      if (!disposed && state.active && acpActive && isAcpStreamRequest(options)) {
        return next()
      }
      return original.call(this, options, next)
    }
    Object.defineProperty(acpCacheAffinityGuard, WRAPPER_TAG, {
      value: { original, state, owner: bridgeToken },
      enumerable: false,
      configurable: false,
    })
    return { wrapper: acpCacheAffinityGuard, state }
  }

  function wrapHook(hook) {
    if (wrappedHooks.has(hook) || hook.removed) return false
    if (isWrappedCallback(hook.callback)) return false
    const original = hook.callback
    const { wrapper, state } = makeGuard(original)
    hook.callback = wrapper
    wrappedHooks.set(hook, { original, wrapper, state })
    return true
  }

  function unwrapHook(hook, record) {
    record.state.active = false
    if (hook.callback === record.wrapper) {
      hook.callback = record.original
    }
    wrappedHooks.delete(hook)
  }

  function restoreInterceptedInHooks() {
    if (interceptedWrappers.size === 0) return false
    const { available, hooks } = getStreamHooks(ctx)
    if (!available) return false
    for (const entry of interceptedWrappers) {
      for (const hook of hooks) {
        if (hook && hook.callback === entry.wrapper) {
          hook.callback = entry.original
        }
      }
    }
    return true
  }

  function unwrapAll({ reason, permanent = false } = {}) {
    const hadWrapped = wrappedHooks.size > 0 || interceptedWrappers.size > 0
    for (const [hook, record] of [...wrappedHooks.entries()]) {
      unwrapHook(hook, record)
    }
    const restoredInHooks = restoreInterceptedInHooks()
    if (permanent || restoredInHooks) {
      for (const entry of interceptedWrappers) {
        entry.state.active = false
      }
      interceptedWrappers.clear()
    }
    if (hadWrapped && engagedLogged) {
      engagedLogged = false
      log.info(
        reason
          ? `dsh-ntr-bot-bridge: detached ACP sessionId guard (${reason})`
          : 'dsh-ntr-bot-bridge: detached ACP sessionId guard and restored original ds-bot listener',
      )
    }
  }

  function pruneRemoved() {
    for (const [hook, record] of [...wrappedHooks.entries()]) {
      if (hook.removed) {
        record.state.active = false
        wrappedHooks.delete(hook)
      }
    }
    const { available, hooks } = getStreamHooks(ctx)
    if (available && interceptedWrappers.size > 0) {
      const liveCallbacks = new Set()
      for (const hook of hooks) {
        if (hook && !hook.removed) liveCallbacks.add(hook.callback)
      }
      for (const entry of [...interceptedWrappers]) {
        if (!liveCallbacks.has(entry.wrapper)) {
          entry.state.active = false
          interceptedWrappers.delete(entry)
        }
      }
    }
  }

  function countProtectedHooks(hooks) {
    let count = 0
    for (const hook of hooks) {
      if (!hook || hook.removed) continue
      const meta = wrapperMetaOf(hook.callback)
      if (meta && meta.state.active && isOwnedByPlugin(hook.ctx, DS_BOT_PLUGIN_NAME)) {
        count += 1
      }
    }
    return count
  }

  function sync() {
    syncQueued = false
    if (disposed) return status()

    pruneRemoved()
    acpActive = detectAcpActive(ctx)

    if (!acpActive) {
      warnedKeys.delete('missing-listener')
      warnedKeys.delete('hooks-unavailable')
      unwrapAll({ reason: 'ACP provider inactive' })
      return status()
    }

    const { available, hooks } = getStreamHooks(ctx)
    const dsBotActive = hasActivePlugin(ctx, DS_BOT_PLUGIN_NAME)

    if (available) {
      for (const hook of hooks) {
        if (isTargetHook(hook)) {
          wrapHook(hook)
        }
      }
      const protectedCount = countProtectedHooks(hooks)
      if (protectedCount > 0) {
        warnedKeys.delete('missing-listener')
        warnedKeys.delete('hooks-unavailable')
        if (!engagedLogged) {
          engagedLogged = true
          log.info(`dsh-ntr-bot-bridge: attached ACP sessionId guard to ds-bot cacheAffinitySession (${protectedCount})`)
        }
      } else if (dsBotActive) {
        warnOnce(
          'missing-listener',
          'dsh-ntr-bot-bridge: ds-bot and acp provider are both active, but no cacheAffinitySession listener was found on llm/stream; standing down safely (DS Bot may have fixed or renamed it).',
        )
      }
      return status()
    }

    if (interceptedWrappers.size > 0) {
      warnedKeys.delete('hooks-unavailable')
      if (!engagedLogged) {
        engagedLogged = true
        log.info('dsh-ntr-bot-bridge: attached ACP sessionId guard via internal/listener')
      }
    } else if (dsBotActive) {
      warnOnce(
        'hooks-unavailable',
        'dsh-ntr-bot-bridge: Cordis events._hooks is unavailable; cannot retrofit pre-existing ds-bot llm/stream listeners. Standing down safely.',
      )
    }

    return status()
  }

  function scheduleSync() {
    if (disposed || syncQueued) return
    syncQueued = true
    queueMicrotask(() => {
      try {
        sync()
      } catch (error) {
        warnOnce('sync-error', `dsh-ntr-bot-bridge: sync failed safely: ${error?.message ?? String(error)}`)
      }
    })
  }

  function listen(eventName, handler, options) {
    if (typeof ctx?.on !== 'function') return
    try {
      const off = ctx.on(eventName, handler, options)
      if (typeof off === 'function') disposers.push(off)
    } catch { /* optional event bus contract */ }
  }

  function status() {
    const { available, hooks } = getStreamHooks(ctx)
    const activeWrapped = available
      ? countProtectedHooks(hooks)
      : [...interceptedWrappers].filter(e => e.state.active).length
    return {
      disposed,
      acpActive,
      hooksAvailable: available,
      wrappedCount: activeWrapped,
      dsBotActive: hasActivePlugin(ctx, DS_BOT_PLUGIN_NAME),
    }
  }

  function dispose() {
    if (disposed) return
    disposed = true
    acpActive = false
    for (const off of disposers.splice(0).reverse()) {
      try { off() } catch { /* ignore listener teardown errors */ }
    }
    unwrapAll({ permanent: true })
    warnedKeys.clear()
  }

  // React to NTR registering or unregistering the `acp` LLM adapter.
  listen('llm/adapters-updated', () => sync())

  // React if `llm` or `acpSaveGate` becomes available after this plugin starts.
  listen('internal/service', (serviceName) => {
    if (serviceName === 'llm' || serviceName === 'acpSaveGate') scheduleSync()
  })

  // React to ds-bot or dsh-ntr loading, reloading, or unloading.
  listen('internal/status', (fiber) => {
    if (isOwnedByPlugin(fiber, DS_BOT_PLUGIN_NAME) || isOwnedByPlugin(fiber, DS_NTR_PLUGIN_NAME)) {
      scheduleSync()
    }
  })

  // Synchronous interception when ds-bot registers `cacheAffinitySession` after
  // this bridge is already active (covers bridge-before-bot load order and hot reload).
  listen('internal/listener', function onListener(eventName, listener, listenerOptions) {
    if (disposed || eventName !== TARGET_EVENT) return
    if (!isOwnedByPlugin(this, DS_BOT_PLUGIN_NAME)) return
    if (!isTargetCacheAffinityListener(listener)) return

    acpActive = detectAcpActive(ctx)
    if (acpActive && typeof this?.events?.register === 'function') {
      const { wrapper, state } = makeGuard(listener)
      const entry = { original: listener, wrapper, state }
      interceptedWrappers.add(entry)
      const label = `ctx.on(${JSON.stringify(eventName)})`
      const off = this.events.register(label, eventName, wrapper, listenerOptions ?? {})
      warnedKeys.delete('missing-listener')
      warnedKeys.delete('hooks-unavailable')
      if (!engagedLogged) {
        engagedLogged = true
        log.info('dsh-ntr-bot-bridge: attached ACP sessionId guard to ds-bot cacheAffinitySession (on register)')
      }
      return off
    }

    scheduleSync()
  })

  sync()

  return { sync, status, dispose }
}
