/**
 * Safe structural inspection helpers for Cordis, DSH `llm`, `ds-bot`, and `dsh-ntr`.
 * Never imports upstream internal modules or relies on line numbers / minified names.
 */

export const ACP_PROVIDER = 'acp'
export const DS_BOT_PLUGIN_NAME = 'ds-bot'
export const DS_NTR_PLUGIN_NAME = 'dsh-ntr'
export const TARGET_EVENT = 'llm/stream'
export const TARGET_LISTENER_NAME = 'cacheAffinitySession'
export const WRAPPER_TAG = Symbol.for('dsh-ntr-bot-bridge.wrapper')

const MAX_FIBER_DEPTH = 4

export function serviceOf(ctx, name) {
  if (ctx === null || typeof ctx !== 'object') return undefined
  try {
    const found = ctx.get?.(name)
    if (found !== undefined) return found
  } catch { /* disposed or restricted context */ }
  try {
    return ctx[name]
  } catch {
    return undefined
  }
}

export function loggerOf(ctx) {
  const logger = serviceOf(ctx, 'logger')
  const call = (level, ...args) => {
    try {
      if (typeof logger?.[level] === 'function') {
        logger[level](...args)
      }
    } catch { /* logging must never break host lifecycle */ }
  }
  return {
    debug: (...args) => call('debug', ...args),
    info: (...args) => call('info', ...args),
    warn: (...args) => call('warn', ...args),
  }
}

export function isAcpStreamRequest(options) {
  return options !== null && typeof options === 'object' && options.provider === ACP_PROVIDER
}

export function isWrappedCallback(fn) {
  return typeof fn === 'function' && fn[WRAPPER_TAG] !== undefined
}

export function wrapperMetaOf(fn) {
  return typeof fn === 'function' ? fn[WRAPPER_TAG] : undefined
}

export function fiberOf(target) {
  if (target === null || typeof target !== 'object') return undefined
  if ('fiber' in target && target.fiber !== null && typeof target.fiber === 'object') {
    return target.fiber
  }
  if ('runtime' in target || 'uid' in target || 'parent' in target || 'name' in target) {
    return target
  }
  return undefined
}

export function fiberNameOf(fiber) {
  if (fiber === null || typeof fiber !== 'object') return undefined
  const runtimeName = fiber.runtime?.name
  if (typeof runtimeName === 'string' && runtimeName !== '') return runtimeName
  if (typeof fiber.name === 'string' && fiber.name !== '') return fiber.name
  return undefined
}

export function isOwnedByPlugin(target, pluginName) {
  let current = fiberOf(target)
  for (let depth = 0; depth < MAX_FIBER_DEPTH && current; depth += 1) {
    if (fiberNameOf(current) === pluginName) return true
    current = current.parent?.fiber
  }
  return false
}

export function isTargetCacheAffinityListener(listener) {
  return typeof listener === 'function'
    && !isWrappedCallback(listener)
    && listener.name === TARGET_LISTENER_NAME
}

export function isTargetHook(hook) {
  return hook !== null
    && typeof hook === 'object'
    && !hook.removed
    && isOwnedByPlugin(hook.ctx, DS_BOT_PLUGIN_NAME)
    && isTargetCacheAffinityListener(hook.callback)
}

export function getStreamHooks(ctx) {
  try {
    const table = ctx?.events?._hooks
    if (table === null || typeof table !== 'object') {
      return { available: false, hooks: [] }
    }
    const list = table[TARGET_EVENT]
    return {
      available: true,
      hooks: Array.isArray(list) ? list : [],
    }
  } catch {
    return { available: false, hooks: [] }
  }
}

function runtimeHasLiveFiber(runtime) {
  if (runtime === null || typeof runtime !== 'object') return false
  const fibers = runtime.fibers
  if (!fibers) return false
  try {
    for (const fiber of fibers) {
      if (fiber && fiber.uid !== null && fiber.state !== 4) return true
    }
  } catch {
    return false
  }
  return false
}

export function hasActivePlugin(ctx, pluginName) {
  try {
    const registry = ctx?.registry
    const runtimes = typeof registry?.values === 'function'
      ? registry.values()
      : registry?._internal?.values?.()
    if (runtimes) {
      for (const runtime of runtimes) {
        if (runtime?.name === pluginName && runtimeHasLiveFiber(runtime)) return true
      }
    }
  } catch { /* fall through to hook scan */ }

  const { available, hooks } = getStreamHooks(ctx)
  if (available) {
    for (const hook of hooks) {
      if (hook && !hook.removed && isOwnedByPlugin(hook.ctx, pluginName)) return true
    }
  }
  return false
}

export function detectAcpActive(ctx) {
  const llm = serviceOf(ctx, 'llm')
  if (typeof llm?.listProviders === 'function') {
    try {
      const providers = llm.listProviders()
      if (Array.isArray(providers)) {
        return providers.some(item => item?.id === ACP_PROVIDER)
      }
    } catch { /* fall through */ }
  }
  if (serviceOf(ctx, 'acpSaveGate') !== undefined) return true
  return hasActivePlugin(ctx, DS_NTR_PLUGIN_NAME)
}
