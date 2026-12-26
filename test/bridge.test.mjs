/**
 * Unit and simulated Cordis/DSH-LLM tests for `dsh-ntr-bot-bridge`.
 *
 * Note: These tests exercise a faithful in-memory simulation of Cordis
 * (`EventsService`, `reflect.bind` Proxy, fibers, `internal/listener`,
 * `internal/status`), `@deepseek-ai/dsh-llm` (`prepareCall`, `stream`,
 * `llm/stream` waterfall), `ds-bot` (`cacheAffinitySession`, `gateSharedProvider`,
 * `usage`), and `dsh-ntr` (`acp` adapter). Real DSH Desktop end-to-end
 * verification is performed separately.
 */

import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import * as plugin from '../index.js'
import { stableCacheKey } from '../src/history.js'

/**
 * Minimal faithful simulation of Cordis + DSH LlmRuntime for host testing.
 */
function createMockHost({ exposeHooks = true } = {}) {
  const hooksTable = Object.create(null)
  const runtimes = new Map()
  const services = new Map()
  const logs = { debug: [], info: [], warn: [] }
  const adapters = new Map()
  const logger = {
    debug: (...args) => logs.debug.push(args.join(' ')),
    info: (...args) => logs.info.push(args.join(' ')),
    warn: (...args) => logs.warn.push(args.join(' ')),
  }
  services.set('logger', logger)

  function reflectBind(fn) {
    return new Proxy(fn, {
      apply(target, thisArg, args) {
        return Reflect.apply(target, thisArg, args)
      },
    })
  }

  function resolveHooks(name) {
    return (hooksTable[name] ?? []).filter(h => !h.removed)
  }

  const eventsCore = {
    ...(exposeHooks ? { _hooks: hooksTable } : {}),
    emit(name, ...args) {
      for (const hook of [...resolveHooks(name)]) {
        if (!hook.removed) Reflect.apply(hook.callback, null, args)
      }
    },
    bail(thisArg, name, ...args) {
      for (const hook of [...resolveHooks(name)]) {
        if (hook.removed) continue
        const result = Reflect.apply(hook.callback, thisArg, args)
        if (result !== null && result !== false && result !== undefined) return result
      }
      return undefined
    },
    waterfall(thisArg, name, ...args) {
      const hooks = [...resolveHooks(name)]
      const inner = args.pop()
      let index = 0
      const dispatch = () => {
        while (hooks[index]?.removed) index += 1
        const hook = hooks[index++]
        if (!hook) return inner()
        let called = false
        const next = () => {
          if (called) throw new Error('next() called multiple times')
          called = true
          return dispatch()
        }
        return Reflect.apply(hook.callback, thisArg, [...args, next])
      }
      return dispatch()
    },
  }

  const registry = {
    values: () => runtimes.values(),
  }

  let nextUid = 1
  function makePluginContext(pluginName, parentCtx = null) {
    const disposables = []
    let runtime = [...runtimes.values()].find(r => r.name === pluginName)
    if (!runtime) {
      runtime = { name: pluginName, fibers: new Set() }
      runtimes.set(pluginName, runtime)
    }
    const fiber = {
      uid: nextUid++,
      state: 2,
      runtime,
      parent: parentCtx,
      dispose() {
        if (fiber.uid === null) return
        fiber.uid = null
        fiber.state = 4
        runtime.fibers.delete(fiber)
        for (const off of disposables.splice(0).reverse()) off()
        eventsCore.emit('internal/status', fiber, 2)
      },
    }
    runtime.fibers.add(fiber)

    const events = {
      ...eventsCore,
      register(label, name, callback, options = {}) {
        const list = (hooksTable[name] ??= [])
        const hook = { ctx, callback, removed: false, label, ...options }
        if (options.prepend) list.unshift(hook)
        else list.push(hook)
        const off = () => {
          hook.removed = true
          const idx = list.indexOf(hook)
          if (idx >= 0) list.splice(idx, 1)
        }
        disposables.push(off)
        return off
      },
    }

    const ctx = {
      fiber,
      events,
      registry,
      logger,
      get(serviceName) {
        return services.get(serviceName)
      },
      on(name, listener, options) {
        const opts = typeof options === 'object' && options !== null ? options : { prepend: Boolean(options) }
        const bound = reflectBind(listener)
        const bailed = eventsCore.bail(ctx, 'internal/listener', name, bound, opts)
        if (bailed) return bailed
        return events.register(`ctx.on(${JSON.stringify(name)})`, name, bound, opts)
      },
      effect(fn) {
        const cleanup = fn()
        if (typeof cleanup === 'function') {
          disposables.push(cleanup)
          return cleanup
        }
        return () => {}
      },
      get llm() {
        return services.get('llm')
      },
    }
    fiber.ctx = ctx
    eventsCore.emit('internal/status', fiber, 0)
    return { ctx, fiber, dispose: () => fiber.dispose() }
  }

  let waterfallCount = 0
  const llm = {
    registerAdapter(providers, adapter) {
      for (const provider of providers) {
        if (adapters.has(provider)) throw new Error(`DUPLICATE_ADAPTER: ${provider}`)
        adapters.set(provider, adapter)
      }
      eventsCore.emit('llm/adapters-updated')
      return () => {
        for (const provider of providers) adapters.delete(provider)
        eventsCore.emit('llm/adapters-updated')
      }
    },
    listProviders() {
      return [...adapters.keys()].map(id => ({ id, name: id === 'acp' ? 'NTR' : id }))
    },
    async prepareCall(config) {
      const adapter = adapters.get(config.provider)
      if (!adapter) throw new Error(`NO_ADAPTER: ${config.provider}`)
      const prepared = await adapter.prepareCall(config.provider, config.model)
      let dispatched = false
      return Object.freeze({
        config,
        stream(options) {
          if (dispatched) throw new Error('INVALID_PREPARED_CALL: dispatched twice')
          dispatched = true
          waterfallCount += 1
          return eventsCore.waterfall(llm, 'llm/stream', options, () => prepared.stream(options))
        },
      })
    },
    stream(options) {
      waterfallCount += 1
      const adapter = adapters.get(options.provider)
      return eventsCore.waterfall(llm, 'llm/stream', options, async function* () {
        const prepared = await adapter.prepareCall(options.provider, options.model)
        yield* prepared.stream(options)
      })
    },
    get waterfallCount() {
      return waterfallCount
    },
    resetMetrics() {
      waterfallCount = 0
    },
  }
  services.set('llm', llm)

  return {
    hooksTable,
    services,
    logs,
    llm,
    makePluginContext,
    emitService(name) {
      eventsCore.emit('internal/service', name)
    },
  }
}

/**
 * Installs a faithful simulation of `ds-bot`'s `chatgpt.js` + `provider-gate.js` + `usage.js`.
 */
function installMockDsBot(host, {
  listenerName = 'cacheAffinitySession',
  nativeAcpFix = false,
} = {}) {
  const { ctx, fiber, dispose } = host.makePluginContext('ds-bot')
  const affinityOriginal = new WeakMap()
  const usageSeen = []
  const gateSeen = []
  const otherHooksSeen = []

  const rt = {
    ctx,
    isLocalAgentRoute: provider => typeof provider === 'string' && provider.startsWith('local-'),
    isCacheAffinityRewritten: options => options !== null && typeof options === 'object' && affinityOriginal.has(options),
    originalSessionId: options => (options !== null && typeof options === 'object' ? affinityOriginal.get(options) : undefined),
    cacheAffinityOf: id => id,
    ownRequest: () => false,
  }

  // Earlier ds-bot hook (like images/tools/secrets)
  ctx.on('llm/stream', function filterBuiltinTools(options, next) {
    if (rt.isCacheAffinityRewritten(options)) return next()
    otherHooksSeen.push({ provider: options.provider, sessionId: options.sessionId })
    return next()
  })

  // Faithful `chatgpt.js` cacheAffinitySession listener
  const cacheFn = {
    [listenerName](options, next) {
      if (affinityOriginal.has(options)) return next()
      if (typeof options.sessionId !== 'string' || options.sessionId === '') return next()
      if (rt.ownRequest(options) && !['aside', 'compaction', 'handoff', 'steward'].includes(options.purpose)) return next()
      if (rt.isLocalAgentRoute(options.provider) === true) return next()
      if (nativeAcpFix && options.provider === 'acp') return next()
      const affinity = rt.cacheAffinityOf(options.sessionId) ?? options.sessionId
      const cacheSessionId = stableCacheKey('session', affinity)
      if (cacheSessionId === undefined || cacheSessionId === options.sessionId) return next()
      if (!Object.isFrozen(options)) {
        affinityOriginal.set(options, options.sessionId)
        options.sessionId = cacheSessionId
        return next()
      }
      const rewritten = Object.freeze({ ...options, sessionId: cacheSessionId })
      affinityOriginal.set(rewritten, options.sessionId)
      return rt.ctx.llm.stream(rewritten)
    },
  }[listenerName]

  ctx.on('llm/stream', cacheFn)

  // Downstream ds-bot hooks (`provider-gate.js` + `usage.js`)
  ctx.on('llm/stream', function gateSharedProvider(options, next) {
    gateSeen.push({ provider: options.provider, sessionId: options.sessionId, logical: rt.originalSessionId(options) ?? options.sessionId })
    return next()
  })

  ctx.on('llm/stream', function usageMeter(options, next) {
    usageSeen.push({ provider: options.provider, sessionId: options.sessionId, logical: rt.originalSessionId(options) ?? options.sessionId })
    return next()
  })

  return { ctx, fiber, dispose, rt, usageSeen, gateSeen, otherHooksSeen }
}

/**
 * Installs a mock `dsh-ntr` ACP adapter and records every received sessionId + prepareCall count.
 */
function installMockNtr(host) {
  const { ctx, fiber, dispose } = host.makePluginContext('dsh-ntr')
  const received = []
  let prepareCallCount = 0

  const adapter = {
    async prepareCall(provider, model) {
      prepareCallCount += 1
      return {
        model: { id: model },
        async *stream(options) {
          received.push({ provider, model, sessionId: options.sessionId, purpose: options.purpose })
          // Yield a small async hop to exercise real concurrency interleaving.
          await Promise.resolve()
          yield { type: 'text', text: `acp:${options.sessionId}` }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      }
    },
  }

  const unregister = host.llm.registerAdapter(['acp'], adapter)
  ctx.effect(() => unregister)
  return {
    ctx,
    fiber,
    dispose,
    received,
    get prepareCallCount() { return prepareCallCount },
  }
}

/**
 * Installs a mock non-ACP provider (e.g. `openai-chatgpt` or `self`).
 */
function installMockOrdinaryProvider(host, providerId = 'openai-chatgpt') {
  const received = []
  let prepareCallCount = 0
  const unregister = host.llm.registerAdapter([providerId], {
    async prepareCall(provider, model) {
      prepareCallCount += 1
      return {
        model: { id: model },
        async *stream(options) {
          received.push({ provider, model, sessionId: options.sessionId })
          await Promise.resolve()
          yield { type: 'text', text: `ok:${options.sessionId}` }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      }
    },
  })
  return {
    received,
    unregister,
    get prepareCallCount() { return prepareCallCount },
  }
}

async function collectText(iterable) {
  const out = []
  for await (const chunk of iterable) {
    if (chunk.type === 'text') out.push(chunk.text)
  }
  return out.join('')
}

test('exports named Cordis plugin metadata only (no default export)', () => {
  assert.equal(plugin.name, 'dsh-ntr-bot-bridge')
  assert.deepEqual(plugin.inject, [])
  assert.equal(typeof plugin.apply, 'function')
  assert.equal('default' in plugin, false)
})

test('Scenario 1 & 3: ACP unfrozen & frozen requests keep original sessionId and preserve preparedCall without recursion', async () => {
  const host = createMockHost()
  const bot = installMockDsBot(host)
  const ntr = installMockNtr(host)
  const bridgeCtx = host.makePluginContext('dsh-ntr-bot-bridge')
  const bridge = plugin.apply(bridgeCtx.ctx)

  assert.equal(bridge.status().wrappedCount, 1)

  // Unfrozen ACP request
  const unfrozen = { provider: 'acp', model: 'agy@gemini-4-neon', sessionId: 'session-unfrozen-1', messages: [] }
  assert.equal(await collectText(host.llm.stream(unfrozen)), 'acp:session-unfrozen-1')
  assert.equal(unfrozen.sessionId, 'session-unfrozen-1')
  assert.equal(ntr.received[0].sessionId, 'session-unfrozen-1')

  // Frozen ACP request through preparedCall (real dsh-agent-loop path)
  host.llm.resetMetrics()
  const beforePrepare = ntr.prepareCallCount
  const prepared = await host.llm.prepareCall({ provider: 'acp', model: 'agy@gemini-4-neon' })
  const frozen = Object.freeze({ provider: 'acp', model: 'agy@gemini-4-neon', sessionId: 'session-frozen-1', messages: [] })
  assert.equal(await collectText(prepared.stream(frozen)), 'acp:session-frozen-1')

  // Must traverse llm/stream ONCE and call adapter.prepareCall ONCE (zero re-entry!)
  assert.equal(host.llm.waterfallCount, 1)
  assert.equal(ntr.prepareCallCount - beforePrepare, 1)
  assert.equal(ntr.received[1].sessionId, 'session-frozen-1')
  // Downstream DS Bot middleware still ran and saw the real sessionId
  assert.equal(bot.gateSeen.at(-1).sessionId, 'session-frozen-1')
  assert.equal(bot.usageSeen.at(-1).logical, 'session-frozen-1')

  bridgeCtx.dispose()
})

test('Scenario 2 & 11: ordinary non-ACP requests still use DS Bot cache affinity rewriting normally', async () => {
  const host = createMockHost()
  const bot = installMockDsBot(host)
  installMockNtr(host)
  const chatgpt = installMockOrdinaryProvider(host, 'openai-chatgpt')
  const bridgeCtx = host.makePluginContext('dsh-ntr-bot-bridge')
  plugin.apply(bridgeCtx.ctx)

  const sid = 'session-regular-123'
  const expectedHash = stableCacheKey('session', sid)

  // Unfrozen ordinary request
  const req1 = { provider: 'openai-chatgpt', model: 'gpt-5', sessionId: sid, messages: [] }
  assert.equal(await collectText(host.llm.stream(req1)), `ok:${expectedHash}`)
  assert.equal(chatgpt.received[0].sessionId, expectedHash)
  assert.equal(bot.usageSeen.at(-1).logical, sid)

  // Frozen ordinary request
  const req2 = Object.freeze({ provider: 'openai-chatgpt', model: 'gpt-5', sessionId: sid, messages: [] })
  assert.equal(await collectText(host.llm.stream(req2)), `ok:${expectedHash}`)
  assert.equal(chatgpt.received[1].sessionId, expectedHash)
  assert.equal(bot.usageSeen.at(-1).logical, sid)

  bridgeCtx.dispose()
})

test('Scenario 4 & 5: concurrent multi-session ACP and non-ACP requests never cross-talk or recurse', async () => {
  const host = createMockHost()
  installMockDsBot(host)
  const ntr = installMockNtr(host)
  const ordinary = installMockOrdinaryProvider(host, 'self')
  const bridgeCtx = host.makePluginContext('dsh-ntr-bot-bridge')
  plugin.apply(bridgeCtx.ctx)

  host.llm.resetMetrics()
  const tasks = []
  for (let i = 0; i < 15; i += 1) {
    const acpId = `session-acp-${i}`
    const stdId = `session-std-${i}`
    tasks.push((async () => {
      const prep = await host.llm.prepareCall({ provider: 'acp', model: 'agy@neon' })
      const req = Object.freeze({ provider: 'acp', model: 'agy@neon', sessionId: acpId, messages: [] })
      const text = await collectText(prep.stream(req))
      assert.equal(text, `acp:${acpId}`)
    })())
    tasks.push((async () => {
      const req = Object.freeze({ provider: 'self', model: 'deepseek', sessionId: stdId, messages: [] })
      const text = await collectText(host.llm.stream(req))
      assert.equal(text, `ok:${stableCacheKey('session', stdId)}`)
    })())
  }
  await Promise.all(tasks)

  assert.equal(ntr.received.length, 15)
  assert.equal(ordinary.received.length, 15)
  // 15 ACP (1 waterfall each) + 15 frozen non-ACP (2 waterfalls each due to DS Bot re-entry) = 45
  assert.equal(host.llm.waterfallCount, 45)

  bridgeCtx.dispose()
})

test('Scenario 6: DS Bot not enabled — starts safely without errors', async () => {
  const host = createMockHost()
  const ntr = installMockNtr(host)
  const bridgeCtx = host.makePluginContext('dsh-ntr-bot-bridge')
  const bridge = plugin.apply(bridgeCtx.ctx)

  assert.equal(bridge.status().dsBotActive, false)
  assert.equal(bridge.status().wrappedCount, 0)
  assert.equal(host.logs.warn.length, 0)

  const req = Object.freeze({ provider: 'acp', model: 'agy@neon', sessionId: 'session-no-bot', messages: [] })
  assert.equal(await collectText(host.llm.stream(req)), 'acp:session-no-bot')
  assert.equal(ntr.received[0].sessionId, 'session-no-bot')

  bridgeCtx.dispose()
})

test('Scenario 7: NTR not enabled — leaves ds-bot hook untouched, engages when NTR activates and detaches when NTR unloads', async () => {
  const host = createMockHost()
  installMockDsBot(host)
  const origCallback = host.hooksTable['llm/stream'].find(h => h.callback.name === 'cacheAffinitySession').callback

  const bridgeCtx = host.makePluginContext('dsh-ntr-bot-bridge')
  const bridge = plugin.apply(bridgeCtx.ctx)

  assert.equal(bridge.status().acpActive, false)
  assert.equal(bridge.status().wrappedCount, 0)
  // ds-bot's callback reference must remain completely untouched
  assert.equal(host.hooksTable['llm/stream'].find(h => h.callback === origCallback).callback, origCallback)

  // NTR activates dynamically
  const ntr = installMockNtr(host)
  assert.equal(bridge.status().acpActive, true)
  assert.equal(bridge.status().wrappedCount, 1)
  const req = Object.freeze({ provider: 'acp', model: 'agy@neon', sessionId: 'session-late-ntr', messages: [] })
  assert.equal(await collectText(host.llm.stream(req)), 'acp:session-late-ntr')

  // NTR unloads dynamically -> bridge restores exact original ds-bot callback
  ntr.dispose()
  assert.equal(bridge.status().acpActive, false)
  assert.equal(bridge.status().wrappedCount, 0)
  assert.equal(host.hooksTable['llm/stream'].some(h => h.callback === origCallback), true)

  bridgeCtx.dispose()
})

test('Scenario 8: unloading bridge restores original ds-bot listener and original behavior', async () => {
  const host = createMockHost()
  installMockDsBot(host)
  const ntr = installMockNtr(host)
  const targetHook = host.hooksTable['llm/stream'].find(h => h.callback.name === 'cacheAffinitySession')
  const origCallback = targetHook.callback

  const bridgeCtx = host.makePluginContext('dsh-ntr-bot-bridge')
  plugin.apply(bridgeCtx.ctx)
  assert.notEqual(targetHook.callback, origCallback)

  // While active: ACP preserves sessionId
  const req1 = Object.freeze({ provider: 'acp', model: 'agy@neon', sessionId: 'session-unload-1', messages: [] })
  assert.equal(await collectText(host.llm.stream(req1)), 'acp:session-unload-1')

  // Unload bridge: exact original callback reference restored
  bridgeCtx.dispose()
  assert.equal(targetHook.callback, origCallback)

  // After unload: unpatched DS Bot behavior returns (rewrites sessionId)
  const req2 = Object.freeze({ provider: 'acp', model: 'agy@neon', sessionId: 'session-unload-2', messages: [] })
  assert.equal(await collectText(host.llm.stream(req2)), `acp:${stableCacheKey('session', 'session-unload-2')}`)
  assert.equal(ntr.received.at(-1).sessionId, stableCacheKey('session', 'session-unload-2'))
})

test('Scenario 9: works across all plugin load orders and DS Bot hot-reload', async () => {
  const orders = [
    ['bot', 'ntr', 'bridge'],
    ['bot', 'bridge', 'ntr'],
    ['ntr', 'bridge', 'bot'],
    ['bridge', 'bot', 'ntr'],
    ['bridge', 'ntr', 'bot'],
    ['ntr', 'bot', 'bridge'],
  ]

  for (const order of orders) {
    const host = createMockHost()
    let bot, ntr, bridgeCtx
    for (const step of order) {
      if (step === 'bot') bot = installMockDsBot(host)
      else if (step === 'ntr') ntr = installMockNtr(host)
      else {
        bridgeCtx = host.makePluginContext('dsh-ntr-bot-bridge')
        plugin.apply(bridgeCtx.ctx)
      }
    }
    // Allow any microtask sync to settle for bridge-before-both orders.
    await Promise.resolve()

    const sid = `session-order-${order.join('-')}`
    const req = Object.freeze({ provider: 'acp', model: 'agy@neon', sessionId: sid, messages: [] })
    assert.equal(await collectText(host.llm.stream(req)), `acp:${sid}`, `failed for load order: ${order.join(' -> ')}`)

    // Hot-reload DS Bot while bridge & NTR stay running
    bot.dispose()
    await Promise.resolve()
    const reloadedBot = installMockDsBot(host)
    await Promise.resolve()

    const sid2 = `session-reloaded-${order.join('-')}`
    const req2 = Object.freeze({ provider: 'acp', model: 'agy@neon', sessionId: sid2, messages: [] })
    assert.equal(await collectText(host.llm.stream(req2)), `acp:${sid2}`, `failed after ds-bot reload in order: ${order.join(' -> ')}`)

    bridgeCtx.dispose()
    reloadedBot.dispose()
    ntr.dispose()
  }
})

test('Scenario 12a: safe degradation when DS Bot renames or removes cacheAffinitySession', async () => {
  const host = createMockHost()
  const bot = installMockDsBot(host, { listenerName: 'renamedCacheMiddleware' })
  installMockNtr(host)
  const bridgeCtx = host.makePluginContext('dsh-ntr-bot-bridge')
  const bridge = plugin.apply(bridgeCtx.ctx)

  assert.equal(bridge.status().wrappedCount, 0)
  assert.equal(host.logs.warn.length, 1)
  assert.match(host.logs.warn[0], /cacheAffinitySession/)

  // Calling sync again must not spam duplicate warnings
  bridge.sync()
  assert.equal(host.logs.warn.length, 1)

  // Other ds-bot hooks remain untouched
  assert.equal(bot.otherHooksSeen.length, 0)
  bridgeCtx.dispose()
})

test('Scenario 12b: works via internal/listener even if Cordis hides _hooks, and warns safely if pre-loaded', async () => {
  // Case 1: Bridge loads before DS Bot with `_hooks` hidden -> still works synchronously!
  const host1 = createMockHost({ exposeHooks: false })
  installMockNtr(host1)
  const bridgeCtx1 = host1.makePluginContext('dsh-ntr-bot-bridge')
  const bridge1 = plugin.apply(bridgeCtx1.ctx)
  installMockDsBot(host1)

  const req1 = Object.freeze({ provider: 'acp', model: 'agy@neon', sessionId: 'session-no-hooks-ok', messages: [] })
  assert.equal(await collectText(host1.llm.stream(req1)), 'acp:session-no-hooks-ok')
  assert.equal(host1.logs.warn.length, 0)

  // Disposing bridge1 flips state.active = false so passthrough resumes
  bridgeCtx1.dispose()
  const req2 = Object.freeze({ provider: 'acp', model: 'agy@neon', sessionId: 'session-no-hooks-after', messages: [] })
  assert.equal(await collectText(host1.llm.stream(req2)), `acp:${stableCacheKey('session', 'session-no-hooks-after')}`)
  assert.equal(bridge1.status().disposed, true)

  // Case 2: DS Bot pre-loaded before bridge with `_hooks` hidden -> warns cleanly without throwing
  const host2 = createMockHost({ exposeHooks: false })
  installMockDsBot(host2)
  installMockNtr(host2)
  const bridgeCtx2 = host2.makePluginContext('dsh-ntr-bot-bridge')
  plugin.apply(bridgeCtx2.ctx)
  assert.equal(host2.logs.warn.length, 1)
  assert.match(host2.logs.warn[0], /_hooks/)
  bridgeCtx2.dispose()
})

test('Scenario 12c: idempotent when future DS Bot natively skips provider === acp', async () => {
  const host = createMockHost()
  installMockDsBot(host, { nativeAcpFix: true })
  const ntr = installMockNtr(host)
  const bridgeCtx = host.makePluginContext('dsh-ntr-bot-bridge')
  plugin.apply(bridgeCtx.ctx)

  const req = Object.freeze({ provider: 'acp', model: 'agy@neon', sessionId: 'session-future-fix', messages: [] })
  assert.equal(await collectText(host.llm.stream(req)), 'acp:session-future-fix')
  assert.equal(ntr.received.length, 1)
  bridgeCtx.dispose()
})

test('Scenario 12d: prevents double-wrapping and never throws on broken/minimal context or logs secrets', async () => {
  // Broken minimal ctx must not throw
  assert.doesNotThrow(() => plugin.apply(null))
  assert.doesNotThrow(() => plugin.apply({}))

  // Two simultaneous bridge activations must not double-wrap
  const host = createMockHost()
  installMockDsBot(host)
  installMockNtr(host)
  const b1 = host.makePluginContext('dsh-ntr-bot-bridge')
  const b2 = host.makePluginContext('dsh-ntr-bot-bridge')
  const inst1 = plugin.apply(b1.ctx)
  const inst2 = plugin.apply(b2.ctx)
  assert.equal(inst1.status().wrappedCount, 1)
  assert.equal(inst2.status().wrappedCount, 1)

  const secretPayload = 'sk-super-secret-token-12345'
  const req = Object.freeze({
    provider: 'acp',
    model: 'agy@neon',
    sessionId: 'session-privacy-test',
    messages: [{ role: 'user', content: secretPayload }],
  })
  await collectText(host.llm.stream(req))

  const allLogs = [...host.logs.debug, ...host.logs.info, ...host.logs.warn].join('\n')
  assert.equal(allLogs.includes(secretPayload), false)

  b1.dispose()
  b2.dispose()
})

test('Local integration: protects against real installed ds-bot chatgpt.js module (skipped if ds-bot not present locally)', async (t) => {
  const dshHome = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
  const chatgptPath = join(dshHome, 'profiles', 'desktop', 'node_modules', 'ds-bot', 'src', 'host', 'chatgpt.js')
  if (!existsSync(chatgptPath)) {
    t.skip('local ds-bot chatgpt.js not found')
    return
  }

  const chatgptMod = await import(pathToFileURL(chatgptPath).href)
  const host = createMockHost()
  const botFiber = host.makePluginContext('ds-bot')
  const rt = {
    ctx: botFiber.ctx,
    isLocalAgentRoute: provider => typeof provider === 'string' && provider.startsWith('local-'),
    cacheAffinityOf: id => id,
    ownRequest: () => false,
  }
  chatgptMod.install(rt, { env: {} })

  const ntr = installMockNtr(host)
  const ordinary = installMockOrdinaryProvider(host, 'openai-chatgpt')

  // Baseline WITHOUT bridge: real ds-bot chatgpt.js rewrites ACP frozen request sessionId
  const beforeReq = Object.freeze({ provider: 'acp', model: 'agy@neon', sessionId: 'session-real-baseline', messages: [] })
  assert.equal(
    await collectText(host.llm.stream(beforeReq)),
    `acp:${stableCacheKey('session', 'session-real-baseline')}`,
  )

  // WITH bridge: real ds-bot chatgpt.js preserves ACP sessionId, still hashes ordinary requests
  const bridgeCtx = host.makePluginContext('dsh-ntr-bot-bridge')
  plugin.apply(bridgeCtx.ctx)

  host.llm.resetMetrics()
  const prep = await host.llm.prepareCall({ provider: 'acp', model: 'agy@neon' })
  const acpReq = Object.freeze({ provider: 'acp', model: 'agy@neon', sessionId: 'session-real-protected', messages: [] })
  assert.equal(await collectText(prep.stream(acpReq)), 'acp:session-real-protected')
  assert.equal(host.llm.waterfallCount, 1)
  assert.equal(ntr.received.at(-1).sessionId, 'session-real-protected')

  const stdReq = Object.freeze({ provider: 'openai-chatgpt', model: 'gpt-5', sessionId: 'session-real-ordinary', messages: [] })
  assert.equal(
    await collectText(host.llm.stream(stdReq)),
    `ok:${stableCacheKey('session', 'session-real-ordinary')}`,
  )
  assert.equal(ordinary.received.at(-1).sessionId, stableCacheKey('session', 'session-real-ordinary'))

  // After bridge unload: real ds-bot chatgpt.js behavior is restored
  bridgeCtx.dispose()
  const afterReq = Object.freeze({ provider: 'acp', model: 'agy@neon', sessionId: 'session-real-restored', messages: [] })
  assert.equal(
    await collectText(host.llm.stream(afterReq)),
    `acp:${stableCacheKey('session', 'session-real-restored')}`,
  )

  botFiber.dispose()
  ntr.dispose()
})

