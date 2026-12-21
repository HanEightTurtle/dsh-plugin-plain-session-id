import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  apply,
  defaultLineagePath,
  forkLineageRootFor,
  installExtensionBridge,
  installForkLineage,
  lineageRootFor,
  readLineage,
  resolvePrefixes,
  resolveShareForkLineage,
  resolveShareSeededRoot,
  rewriteOptions,
  rootSessionId,
  seededRootFor,
  stripPrefix,
  writeLineage,
} from '../index.js'

const TEST_HOME = mkdtempSync(join(tmpdir(), 'plain-session-id-home-'))
process.on('exit', () => {
  try {
    rmSync(TEST_HOME, { recursive: true, force: true })
  } catch {
    /* best effort */
  }
})

const TEST_LINEAGE = join(TEST_HOME, 'state', 'plain-session-id', 'fork-lineage.json')

function fakeContext(llm, sessions, services = new Map()) {
  if (!services.has('dshPath')) {
    services.set('dshPath', (location, ...segments) => {
      assert.deepEqual(location, { category: 'state' })
      return join(TEST_HOME, 'state', ...segments)
    })
  }
  const handlers = new Map()
  const cleanups = []
  const pending = []
  const ctx = {
    llm,
    sessions,
    logger: { warn() {} },
    get(name) {
      return services.get(name)
    },
    provide(name, value) {
      services.set(name, value)
      runPending()
    },
    inject(deps, callback) {
      if (deps.every((dep) => services.has(dep))) run(deps, callback)
      else pending.push({ deps, callback })
      return { dispose() {} }
    },
    effect(fn) {
      const cleanup = fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
      return cleanup
    },
    on(event, handler) {
      handlers.set(event, handler)
    },
    dispose() {
      while (cleanups.length > 0) cleanups.pop()()
    },
    fire(event, ...args) {
      return handlers.get(event)?.(...args)
    },
    has(event) {
      return handlers.has(event)
    },
  }
  function run(deps, callback) {
    const scope = { ...ctx, get: (name) => services.get(name) }
    for (const [name, value] of services) scope[name] = value
    callback(scope)
  }
  function runPending() {
    for (let index = pending.length - 1; index >= 0; index -= 1) {
      const entry = pending[index]
      if (!entry.deps.every((dep) => services.has(dep))) continue
      pending.splice(index, 1)
      run(entry.deps, entry.callback)
    }
  }
  return ctx
}

function traceableController(target) {
  return new Proxy(target, {
    get(object, property, receiver) {
      const value = Reflect.get(object, property, receiver)
      if (property === 'fork' && typeof value === 'function') {
        return new Proxy(value, {
          apply: (method, thisArg, args) => Reflect.apply(method, thisArg, args),
        })
      }
      return value
    },
  })
}

function fakeLlm(adapter) {
  const registry = new Map([['cpa', { adapter }]])
  return {
    listProviders: () => [...registry.keys()].map((id) => ({ id })),
    registration: (id) => registry.get(id),
    adapters: registry,
  }
}

function makeAdapter(calls) {
  return {
    prepareCall(_provider, _model) {
      return {
        model: 'deepseek-flash',
        extra: 'kept',
        stream(options) {
          calls.push(options)
          return []
        },
      }
    },
    stream(options) {
      calls.push(options)
      return []
    },
  }
}

function dispatch(adapter, options = {}) {
  const prepared = adapter.prepareCall(options.provider ?? 'cpa', 'deepseek-flash')
  assert.equal(typeof prepared.then, 'undefined')
  return prepared.stream(options)
}

function header(id, extra = {}) {
  return { version: 4, id, createdAt: 0, isSeeded: false, ...extra }
}

function seededHeader(id, parentSession) {
  return header(id, { isSeeded: true, origin: 'subagent', parentSession })
}

function forkHeader(id, parentSession, origin = 'side') {
  return header(id, { isSeeded: true, origin, parentSession })
}

function sessionStore(entries) {
  const map = new Map()
  for (const [id, value] of entries) map.set(id, { header: value })
  return {
    get: (id) => map.get(id),
    list: () => [...map.values()],
  }
}

function tempLineage(t, edges = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'plain-session-id-lineage-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'lineage.json')
  writeFileSync(file, JSON.stringify({ version: 1, edges }))
  return file
}

async function waitFor(predicate, timeout = 1000) {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeout) throw new Error('timed out waiting for condition')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

test('stripPrefix removes repeated matching leading prefixes', () => {
  const prefixes = resolvePrefixes({})
  assert.equal(stripPrefix('session-8f88ffa9-0000-4000-8000-000000000000', prefixes), '8f88ffa9-0000-4000-8000-000000000000')
  assert.equal(stripPrefix('SESSION-abc', prefixes), 'abc')
  assert.equal(stripPrefix('sess-abc', prefixes), 'abc')
  assert.equal(stripPrefix('session-sess-abc', prefixes), 'abc')
  assert.equal(stripPrefix('foo-session-abc', prefixes), 'foo-session-abc')
  assert.equal(stripPrefix('session-', prefixes), 'session-')
  assert.equal(stripPrefix('plain-id', prefixes), 'plain-id')
  assert.equal(stripPrefix(undefined, prefixes), undefined)
})

test('resolvePrefixes accepts strings and lists, falling back to defaults', () => {
  assert.deepEqual(resolvePrefixes({ prefixes: ['Session-', ' ', 7] }), ['session-'])
  assert.deepEqual(resolvePrefixes({ prefixes: 'session-, sess-' }), ['session-', 'sess-'])
  assert.deepEqual(resolvePrefixes({ prefixes: [] }), ['session-', 'session_', 'sess-', 'sess_'])
  assert.deepEqual(resolvePrefixes({}), ['session-', 'session_', 'sess-', 'sess_'])
})

test('sharing switches default on and accept common false spellings', () => {
  for (const value of [undefined, null, true, 'true', 'yes', 1]) {
    assert.equal(resolveShareSeededRoot({ 'share-seeded-root': value }), true)
    assert.equal(resolveShareForkLineage({ 'share-fork-lineage': value }), true)
  }
  for (const value of [false, 0, 'false', '0', 'off', 'no', ' FALSE ']) {
    assert.equal(resolveShareSeededRoot({ 'share-seeded-root': value }), false)
    assert.equal(resolveShareForkLineage({ 'share-fork-lineage': value }), false)
  }
})

test('rewriteOptions copies options only when the id changes', () => {
  const prefixes = resolvePrefixes({})
  const bare = { sessionId: 'abc' }
  assert.equal(rewriteOptions(bare, prefixes), bare)
  const empty = {}
  assert.equal(rewriteOptions(empty, prefixes), empty)
  const rewritten = rewriteOptions({ sessionId: 'session-sess-abc', model: 'm' }, prefixes)
  assert.deepEqual(rewritten, { sessionId: 'abc', model: 'm' })
  assert.equal(rewriteOptions({ sessionId: 42 }, prefixes).sessionId, 42)
})

test('prepareCall wraps prepared streams, preserves fields, and leaves adapter stream untouched', async () => {
  const calls = []
  const adapter = makeAdapter(calls)
  const originalStream = adapter.stream
  const views = []
  const ctx = fakeContext(fakeLlm(adapter), sessionStore([]))
  apply(ctx, {})

  const prepared = adapter.prepareCall('cpa', 'deepseek-flash')
  views.push(prepared)
  assert.equal(prepared.extra, 'kept')
  assert.equal(prepared.model, 'deepseek-flash')
  const result = prepared.stream({ provider: 'cpa', sessionId: 'session-abc' })
  assert.deepEqual(result, [])
  assert.deepEqual(calls, [{ provider: 'cpa', sessionId: 'abc' }])
  assert.equal(adapter.stream, originalStream)

  adapter.stream({ provider: 'cpa', sessionId: 'session-abc' })
  assert.equal(calls.at(-1).sessionId, 'session-abc')

  ctx.dispose()
  dispatch(adapter, { provider: 'cpa', sessionId: 'session-abc' })
  assert.equal(calls.at(-1).sessionId, 'session-abc')
})

test('async prepareCall class instances keep prototype getters and custom fields', async () => {
  const calls = []
  class Prepared {
    constructor() {
      this.extra = 'instance'
    }
    get model() {
      return 'getter-model'
    }
    stream(options) {
      calls.push(options)
      return []
    }
  }
  class Adapter {
    async prepareCall() {
      return new Prepared()
    }
    stream() {}
  }
  const adapter = new Adapter()
  const ctx = fakeContext(fakeLlm(adapter), sessionStore([]))
  apply(ctx, { prefixes: ['session_'] })
  const prepared = await adapter.prepareCall('cpa', 'm')
  assert.equal(prepared.model, 'getter-model')
  assert.equal(prepared.extra, 'instance')
  await prepared.stream({ sessionId: 'session_abc' })
  assert.deepEqual(calls, [{ sessionId: 'abc' }])
  ctx.dispose()
})

test('an inherited prepareCall is wrapped and restored without leaving an own property', () => {
  const calls = []
  class BaseAdapter {
    prepareCall() {
      return { model: 'm', stream: (options) => { calls.push(options); return [] } }
    }
    stream() {}
  }
  class Adapter extends BaseAdapter {}
  const adapter = new Adapter()
  assert.equal(Object.prototype.hasOwnProperty.call(adapter, 'prepareCall'), false)
  const ctx = fakeContext(fakeLlm(adapter), sessionStore([]))
  apply(ctx, {})
  dispatch(adapter, { sessionId: 'session-a' })
  assert.equal(calls.at(-1).sessionId, 'a')
  ctx.dispose()
  assert.equal(Object.prototype.hasOwnProperty.call(adapter, 'prepareCall'), false)
  dispatch(adapter, { sessionId: 'session-a' })
  assert.equal(calls.at(-1).sessionId, 'session-a')
})

test('adapter registration updates are picked up and cleanup restores only our wrapper', () => {
  const calls = []
  const adapter = makeAdapter(calls)
  const llm = fakeLlm(adapter)
  const ctx = fakeContext(llm, sessionStore([]))
  apply(ctx, {})
  const late = makeAdapter(calls)
  llm.adapters.set('late', { adapter: late })
  ctx.fire('llm/adapters-updated')
  dispatch(late, { sessionId: 'session-late' })
  assert.equal(calls.at(-1).sessionId, 'late')

  const wrapper = adapter.prepareCall
  adapter.prepareCall = function foreign(provider, model) {
    return { model, stream: (options) => wrapper.call(this, provider, model).stream(options) }
  }
  ctx.dispose()
  dispatch(adapter, { sessionId: 'session-after' })
  assert.equal(calls.at(-1).sessionId, 'session-after')
  assert.equal(typeof adapter.prepareCall, 'function')
})

test('overlapping re-apply keeps the newer wrapper and old cleanup is inert', async () => {
  const calls = []
  const adapter = makeAdapter(calls)
  const ctx1 = fakeContext(fakeLlm(adapter), sessionStore([]))
  apply(ctx1, {})
  const ctx2 = fakeContext(fakeLlm(adapter), sessionStore([]))
  apply(ctx2, { prefixes: ['session_'] })
  ctx1.dispose()
  dispatch(adapter, { sessionId: 'session_abc' })
  assert.equal(calls.at(-1).sessionId, 'abc')
  ctx2.dispose()
  dispatch(adapter, { sessionId: 'session_abc' })
  assert.equal(calls.at(-1).sessionId, 'session_abc')
})

test('lineage resolution follows seeded chains, fork headers, graph edges and cycles', () => {
  const sessions = sessionStore([
    ['session-root', header('session-root')],
    ['session-a', seededHeader('session-a', 'session-root')],
    ['session-b', seededHeader('session-b', 'session-a')],
    ['session-fresh', header('session-fresh', { origin: 'subagent', isSeeded: false, parentSession: 'session-root' })],
    ['session-side', forkHeader('session-side', 'session-root', 'side')],
    ['session-rewind', forkHeader('session-rewind', 'session-root', 'rewind')],
    ['session-old', header('session-old', { isSeeded: true, origin: 'side', parentSession: 'session-root' })],
    ['session-unseeded', header('session-unseeded', { origin: 'side', parentSession: 'session-root' })],
    ['session-ordinary', header('session-ordinary')],
  ])
  const wins = (id, options) => lineageRootFor(sessions, undefined, id, options)
  assert.equal(wins('session-b', { shareSeeded: true, shareFork: true }), 'session-root')
  assert.equal(wins('session-b', { shareSeeded: true, shareFork: false }), 'session-root')
  assert.equal(wins('session-fresh', { shareSeeded: true, shareFork: true }), undefined)
  assert.equal(wins('session-side', { shareSeeded: false, shareFork: true }), 'session-root')
  assert.equal(wins('session-rewind', { shareSeeded: false, shareFork: true }), 'session-root')
  assert.equal(wins('session-old', { shareSeeded: false, shareFork: true }), 'session-root')
  assert.equal(wins('session-unseeded', { shareSeeded: true, shareFork: true }), undefined)
  assert.equal(wins('session-ordinary', { shareSeeded: true, shareFork: true }), undefined)

  const graph = new Map([
    ['session-g1', 'session-g0'],
    ['session-g0', 'session-root'],
    ['session-up', 'session-side'],
  ])
  assert.equal(lineageRootFor(sessions, graph, 'session-g1', { shareSeeded: false, shareFork: true }), 'session-root')
  assert.equal(forkLineageRootFor(sessions, graph, 'session-up', undefined), 'session-root')
  assert.equal(lineageRootFor(sessions, graph, 'session-b', { shareSeeded: true, shareFork: true }), 'session-root')

  const cyclic = sessionStore([
    ['session-x', seededHeader('session-x', 'session-y')],
    ['session-y', seededHeader('session-y', 'session-x')],
  ])
  assert.equal(lineageRootFor(cyclic, undefined, 'session-x', { shareSeeded: true, shareFork: true }), 'session-y')
})

test('a known parent id is kept even when that parent is not live', () => {
  const sessions = sessionStore([
    ['session-child', seededHeader('session-child', 'session-parent')],
    ['session-side', forkHeader('session-side', 'session-parent', 'side')],
    ['session-grandchild', seededHeader('session-grandchild', 'session-child')],
  ])
  assert.equal(lineageRootFor(sessions, undefined, 'session-child', { shareSeeded: true, shareFork: true }), 'session-parent')
  assert.equal(lineageRootFor(sessions, undefined, 'session-side', { shareSeeded: false, shareFork: true }), 'session-parent')
  assert.equal(lineageRootFor(sessions, undefined, 'session-grandchild', { shareSeeded: true, shareFork: true }), 'session-parent')
})

test('ordinary sessions and auxiliary purposes use the same lineage resolution', async (t) => {
  let lookups = 0
  const base = sessionStore([
    ['session-root', header('session-root')],
    ['session-child', seededHeader('session-child', 'session-root')],
    ['session-plain', header('session-plain')],
  ])
  const sessions = {
    get(id) {
      lookups += 1
      return base.get(id)
    },
  }
  assert.equal(rootSessionId(sessions, 'session-plain', undefined), 'session-plain')
  assert.equal(lookups, 1)
  lookups = 0
  assert.equal(rootSessionId(sessions, 'session-child', undefined), 'session-root')
  assert.equal(lookups, 2)
  assert.equal(seededRootFor(sessions, 'session-child', undefined), 'session-root')

  const calls = []
  const adapter = makeAdapter(calls)
  const ctx = fakeContext(fakeLlm(adapter), base)
  apply(ctx, {})
  dispatch(adapter, { sessionId: 'session-child', purpose: 'session-title' })
  assert.equal(calls.at(-1).sessionId, 'root')
  ctx.dispose()
})

test('graph edges resolve without loading intermediate ancestors', (t) => {
  const graphFile = tempLineage(t, { 'session-g1': 'session-g0', 'session-g0': 'session-root' })
  const graph = readLineage(graphFile)
  let lookups = 0
  const sessions = { get() { lookups += 1; return undefined } }
  assert.equal(lineageRootFor(sessions, graph, 'session-g1', { shareSeeded: false, shareFork: true }), 'session-root')
  assert.equal(lookups, 1)
})

test('DeepSeek extension bridge maps the rewritten id back to the stored session id', async () => {
  const seen = []
  const service = {
    prepare(request) {
      seen.push(['prepare', request.sessionId, request.purpose])
      return { fields: {} }
    },
    headers(request) {
      seen.push(['headers', request.sessionId, request.purpose])
      return { 'x-test': '1' }
    },
  }
  const calls = []
  const adapter = {
    prepareCall() {
      return {
        model: 'm',
        stream(options) {
          calls.push(options)
          service.prepare({ sessionId: options.sessionId, purpose: options.purpose, signal: options.signal })
          const headers = service.headers({ sessionId: options.sessionId, purpose: options.purpose, signal: options.signal })
          assert.deepEqual(headers, { 'x-test': '1', 'x-dsh-request-purpose': 'session-title' })
          return []
        },
      }
    },
    stream() {},
  }
  const services = new Map([['deepseekLlmApiExtensions', service]])
  const sessions = sessionStore([
    ['session-root', header('session-root')],
    ['session-child', seededHeader('session-child', 'session-root')],
  ])
  const ctx = fakeContext(fakeLlm(adapter), sessions, services)
  apply(ctx, {})
  dispatch(adapter, { sessionId: 'session-child', purpose: 'session-title', signal: new AbortController().signal })
  assert.equal(calls[0].sessionId, 'root')
  assert.deepEqual(seen, [
    ['prepare', 'session-child', 'session-title'],
    ['headers', 'session-child', 'session-title'],
  ])
  ctx.dispose()
  assert.equal(service.prepare({ sessionId: 'session-child' }).fields !== undefined, true)
})

test('extension bridge context survives an async generator that awaits before calling extensions', async () => {
  const seen = []
  const service = {
    prepare(request) {
      seen.push(request.sessionId)
      return { fields: {} }
    },
    headers(request) {
      seen.push(request.sessionId)
      return {}
    },
  }
  const adapter = {
    prepareCall() {
      return {
        model: 'm',
        async *stream(options) {
          await Promise.resolve()
          service.prepare({ sessionId: options.sessionId, signal: options.signal })
          await Promise.resolve()
          service.headers({ sessionId: options.sessionId, signal: options.signal })
          yield 'chunk'
        },
      }
    },
    stream() {},
  }
  const services = new Map([['deepseekLlmApiExtensions', service]])
  const sessions = sessionStore([
    ['session-root', header('session-root')],
    ['session-child', seededHeader('session-child', 'session-root')],
  ])
  const ctx = fakeContext(fakeLlm(adapter), sessions, services)
  apply(ctx, {})
  const chunks = []
  for await (const chunk of adapter.prepareCall('cpa', 'm').stream({
    sessionId: 'session-child',
    signal: new AbortController().signal,
  })) {
    chunks.push(chunk)
  }
  assert.deepEqual(chunks, ['chunk'])
  assert.deepEqual(seen, ['session-child', 'session-child'])
  ctx.dispose()
})

test('purpose tag works only for declared purposes on the pi-ai header waterfall', () => {
  const ctx = fakeContext(fakeLlm(makeAdapter([])), sessionStore([]))
  apply(ctx, {})
  const set = []
  const headers = { set: (name, value) => set.push([name, value]) }
  ctx.fire('llm-pi-ai/request-headers', { purpose: 'session-title' }, headers, () => headers)
  ctx.fire('llm-pi-ai/request-headers', { purpose: 'compaction' }, headers, () => headers)
  ctx.fire('llm-pi-ai/request-headers', {}, headers, () => headers)
  assert.deepEqual(set, [
    ['x-dsh-request-purpose', 'session-title'],
    ['x-dsh-request-purpose', 'compaction'],
  ])
  ctx.dispose()
})

test('fork hook records immediate and live header ancestry, then persists', async (t) => {
  const file = tempLineage(t, {})
  const graph = readLineage(file)
  const sessions = sessionStore([
    ['session-root', header('session-root')],
    ['session-side', forkHeader('session-side', 'session-root', 'side')],
    ['session-child', header('session-child')],
  ])
  const controller = {
    async fork(request) {
      return { sessionId: `session-new-${request.sessionId}` }
    },
  }
  const stored = sessionStore([
    ['session-side', forkHeader('session-side', 'session-root', 'side')],
    ['session-root', header('session-root')],
    ['session-new-session-side', header('session-new-session-side')],
  ])
  let persisted = 0
  const dispose = installForkLineage(controller, graph, () => { persisted += 1; return writeLineage(file, new Map(graph)) }, stored, () => {})
  await controller.fork({ sessionId: 'session-side' })
  assert.equal(graph.get('session-new-session-side'), 'session-side')
  assert.equal(graph.get('session-side'), 'session-root')
  assert.equal(persisted, 1)
  await waitFor(() => {
    const edges = JSON.parse(readFileSync(file, 'utf8')).edges
    return edges['session-new-session-side'] === 'session-side' && edges['session-side'] === 'session-root'
  })
  dispose()
  await controller.fork({ sessionId: 'session-side' })
  assert.equal(graph.has('session-new-session-side'), true)
})

test('fork hook skips children whose header already records the source and restores cleanly', async () => {
  const graph = new Map()
  let persisted = 0
  let forked = 0
  const controller = {
    async fork() {
      forked += 1
      return { sessionId: 'session-child' }
    },
  }
  const stored = sessionStore([
    ['session-child', forkHeader('session-child', 'session-parent', 'side')],
  ])
  const dispose = installForkLineage(controller, graph, () => { persisted += 1 }, stored, () => {})
  await controller.fork({ sessionId: 'session-parent' })
  assert.equal(forked, 1)
  assert.equal(graph.size, 0)
  assert.equal(persisted, 0)
  dispose()
})

test('fork hook handles rejected forks, missing controllers and traceable proxies', async () => {
  let called = 0
  const controller = traceableController({
    async fork() {
      called += 1
      throw new Error('rejected')
    },
  })
  const graph = new Map()
  const dispose = installForkLineage(controller, graph, () => {}, sessionStore([]), () => {})
  await assert.rejects(() => controller.fork({ sessionId: 'session-a' }))
  assert.equal(called, 1)
  assert.equal(graph.size, 0)
  dispose()
  await assert.rejects(() => controller.fork({ sessionId: 'session-a' }))
  assert.equal(called, 2)
  assert.equal(installForkLineage(undefined, graph, () => {}, sessionStore([]), () => {})(), undefined)
})

test('lineage read accepts older or newer versions and rejects malformed containers', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'plain-session-id-read-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'lineage.json')
  writeFileSync(file, JSON.stringify({ version: 99, edges: { 'a': 'b', 'c': 'd' } }))
  assert.deepEqual([...readLineage(file)], [['a', 'b'], ['c', 'd']])
  writeFileSync(file, '{bad json')
  const warnings = []
  assert.equal(readLineage(file, (code) => warnings.push(code)).size, 0)
  assert.deepEqual(warnings, ['lineage-read-invalid'])
  writeFileSync(file, JSON.stringify({ version: 1, edges: { 'x': '', 'y': 'z' } }))
  const partial = readLineage(file, (code) => warnings.push(code))
  assert.deepEqual([...partial], [['y', 'z']])
  assert.equal(warnings.at(-1), 'lineage-read-invalid')
})

test('writeLineage writes JSON and reports failure without touching an existing file', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'plain-session-id-write-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'lineage.json')
  assert.equal(await writeLineage(file, new Map([['a', 'b']])), true)
  assert.equal(readFileSync(file, 'utf8'), '{\n  "version": 1,\n  "edges": {\n    "a": "b"\n  }\n}\n')
  const blocker = join(dir, 'blocker')
  writeFileSync(blocker, 'not a directory')
  assert.equal(await writeLineage(join(blocker, 'lineage.json'), new Map([['a', 'b']])), false)
})

test('warnings use fixed codes and tolerate a throwing logger', () => {
  const seen = []
  const ctx = fakeContext(fakeLlm(makeAdapter([])), {
    get() { throw new Error('boom') },
  })
  ctx.logger = { warn: (message) => seen.push(message) }
  apply(ctx, {})
  dispatch(ctx.llm.registration('cpa').adapter, { sessionId: 'session-a' })
  dispatch(ctx.llm.registration('cpa').adapter, { sessionId: 'session-b' })
  assert.deepEqual(seen, ['plain-session-id: session-lookup-failed'])
  ctx.dispose()

  const ctx2 = fakeContext(fakeLlm(makeAdapter([])), { get() { throw new Error('boom') } })
  ctx2.logger = { warn() { throw new Error('logger broke') } }
  apply(ctx2, {})
  assert.doesNotThrow(() => dispatch(ctx2.llm.registration('cpa').adapter, { sessionId: 'session-a' }))
  ctx2.dispose()
})

test('defaultLineagePath uses the host dshPath helper and DSH_HOME fallback', () => {
  const calls = []
  const ctx = {
    get(name) {
      if (name !== 'dshPath') return undefined
      return (location, ...segments) => {
        calls.push([location, ...segments])
        return join('/host/state', ...segments)
      }
    },
  }
  assert.equal(defaultLineagePath(ctx), join('/host/state', 'plain-session-id', 'fork-lineage.json'))
  assert.deepEqual(calls, [[{ category: 'state' }, 'plain-session-id', 'fork-lineage.json']])

  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = TEST_HOME
  try {
    assert.equal(defaultLineagePath({ get: () => undefined }), join(TEST_HOME, 'state', 'plain-session-id', 'fork-lineage.json'))
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
})

test('fork-lineage-path overrides the host path and share switches add relations', (t) => {
  const file = tempLineage(t, {})
  const sessions = sessionStore([
    ['session-root', header('session-root')],
    ['session-child', seededHeader('session-child', 'session-root')],
    ['session-side', forkHeader('session-side', 'session-root', 'side')],
  ])
  const calls = []
  const adapter = makeAdapter(calls)
  const ctx = fakeContext(fakeLlm(adapter), sessions)
  apply(ctx, { 'fork-lineage-path': file, 'share-fork-lineage': false })
  dispatch(adapter, { sessionId: 'session-side' })
  assert.equal(calls.at(-1).sessionId, 'side')
  dispatch(adapter, { sessionId: 'session-child' })
  assert.equal(calls.at(-1).sessionId, 'root')
  ctx.dispose()
})

test('installExtensionBridge restores the extension service methods', () => {
  const service = {
    prepare(request) { return request },
    headers(request) { return { sessionId: request.sessionId } },
  }
  const prepare = service.prepare
  const headers = service.headers
  const dispose = installExtensionBridge(service)
  assert.equal(typeof service.prepare, 'function')
  assert.notEqual(service.prepare, prepare)
  dispose()
  assert.equal(service.prepare, prepare)
  assert.equal(service.headers, headers)
})
