import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  apply,
  resolvePrefixes,
  resolveShareSeededRoot,
  rewriteOptions,
  rootSessionId,
  seededRootFor,
  stripPrefix,
} from '../index.js'

function fakeContext(llm, sessions) {
  const handlers = new Map()
  let cleanup
  const ctx = {
    llm,
    sessions,
    effect(fn) {
      cleanup = fn()
    },
    on(event, handler) {
      handlers.set(event, handler)
    },
    dispose() {
      cleanup?.()
    },
    fire(event, ...args) {
      return handlers.get(event)?.(...args)
    },
    has(event) {
      return handlers.has(event)
    },
  }
  return ctx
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
    async prepareCall(_provider, _model) {
      return {
        model: 'deepseek-flash',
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

function header(id, extra = {}) {
  return { version: 4, id, createdAt: 0, isSeeded: false, ...extra }
}

function seededHeader(id, parentSession) {
  return header(id, { isSeeded: true, origin: 'subagent', parentSession })
}

/** A minimal session store: `ctx.sessions` is only read with `get(id)`. */
function sessionStore(entries) {
  const map = new Map()
  for (const [id, value] of entries) map.set(id, { header: value })
  return {
    get: (id) => map.get(id),
    list: () => [...map.values()],
  }
}

test('stripPrefix removes only a matching leading prefix', () => {
  const prefixes = resolvePrefixes({})
  assert.equal(stripPrefix('session-8f88ffa9-0000-4000-8000-000000000000', prefixes), '8f88ffa9-0000-4000-8000-000000000000')
  assert.equal(stripPrefix('SESSION-abc', prefixes), 'abc')
  assert.equal(stripPrefix('sess-abc', prefixes), 'abc')
  assert.equal(stripPrefix('foo-session-abc', prefixes), 'foo-session-abc')
  assert.equal(stripPrefix('session-', prefixes), 'session-')
  assert.equal(stripPrefix('plain-id', prefixes), 'plain-id')
  assert.equal(stripPrefix(undefined, prefixes), undefined)
})

test('resolvePrefixes falls back to defaults and normalises entries', () => {
  assert.deepEqual(resolvePrefixes({ prefixes: ['Session-', ' ', 7] }), ['session-'])
  assert.deepEqual(resolvePrefixes({ prefixes: [] }), ['session-', 'session_', 'sess-', 'sess_'])
  assert.deepEqual(resolvePrefixes({}), ['session-', 'session_', 'sess-', 'sess_'])
})

test('rewriteOptions copies options only when a prefix is removed', () => {
  const prefixes = resolvePrefixes({})
  const bare = { sessionId: 'abc' }
  assert.equal(rewriteOptions(bare, prefixes), bare)
  const empty = {}
  assert.equal(rewriteOptions(empty, prefixes), empty)
  const rewritten = rewriteOptions({ sessionId: 'session-abc', model: 'm' }, prefixes)
  assert.deepEqual(rewritten, { sessionId: 'abc', model: 'm' })
  assert.equal(rewriteOptions({ sessionId: 42 }, prefixes).sessionId, 42)
})

test('prepareCall dispatch sees the bare id and the stream stays untouched', async () => {
  const calls = []
  const adapter = makeAdapter(calls)
  const ctx = fakeContext(fakeLlm(adapter))
  apply(ctx, {})

  const prepared = await adapter.prepareCall('cpa', 'deepseek-flash')
  const original = { sessionId: 'session-8f88ffa9-0000-4000-8000-000000000000', model: 'm' }
  prepared.stream(original)

  assert.equal(calls.length, 1)
  assert.equal(calls[0].sessionId, '8f88ffa9-0000-4000-8000-000000000000')
  assert.equal(calls[0].model, 'm')
  assert.equal(original.sessionId, 'session-8f88ffa9-0000-4000-8000-000000000000')
})

test('direct adapter stream is rewritten too', () => {
  const calls = []
  const adapter = makeAdapter(calls)
  const ctx = fakeContext(fakeLlm(adapter))
  apply(ctx, {})

  adapter.stream({ sessionId: 'sess-abc' })
  assert.equal(calls[0].sessionId, 'abc')
})

test('custom prefixes are honoured', () => {
  const calls = []
  const adapter = makeAdapter(calls)
  const ctx = fakeContext(fakeLlm(adapter))
  apply(ctx, { prefixes: ['conv-'] })

  adapter.stream({ sessionId: 'conv-abc' })
  adapter.stream({ sessionId: 'session-abc' })
  assert.equal(calls[0].sessionId, 'abc')
  assert.equal(calls[1].sessionId, 'session-abc')
})

test('late registration is patched from the stream hook', () => {
  const calls = []
  const adapter = makeAdapter(calls)
  const registry = new Map()
  const llm = {
    listProviders: () => [...registry.keys()].map((id) => ({ id })),
    registration: (id) => registry.get(id),
    adapters: registry,
  }
  const ctx = fakeContext(llm)
  apply(ctx, {})

  registry.set('cpa', { adapter })
  const chunks = ctx.fire('llm/stream', { provider: 'cpa', sessionId: 'session-abc' }, () => [])

  assert.deepEqual(chunks, [])
  adapter.stream({ sessionId: 'session-abc' })
  assert.equal(calls[0].sessionId, 'abc')
})

test('dispose restores the original adapter methods', () => {
  const calls = []
  const adapter = makeAdapter(calls)
  const prepareCall = adapter.prepareCall
  const ctx = fakeContext(fakeLlm(adapter))
  apply(ctx, {})

  assert.notEqual(adapter.prepareCall, prepareCall)
  ctx.dispose()
  assert.equal(adapter.prepareCall, prepareCall)
  adapter.stream({ sessionId: 'session-abc' })
  assert.equal(calls[0].sessionId, 'session-abc')
})

test('share-seeded-root defaults on and only a literal false disables it', () => {
  assert.equal(resolveShareSeededRoot(undefined), true)
  assert.equal(resolveShareSeededRoot(null), true)
  assert.equal(resolveShareSeededRoot({}), true)
  assert.equal(resolveShareSeededRoot({ prefixes: [] }), true)
  assert.equal(resolveShareSeededRoot({ 'share-seeded-root': true }), true)
  assert.equal(resolveShareSeededRoot({ 'share-seeded-root': 'false' }), true)
  assert.equal(resolveShareSeededRoot({ 'share-seeded-root': false }), false)
})

test('share-seeded-root off keeps a seeded child on its own prefix-stripped id', () => {
  const calls = []
  const adapter = makeAdapter(calls)
  const sessions = sessionStore([
    ['session-child', seededHeader('session-child', 'session-root')],
    ['session-root', header('session-root')],
  ])
  apply(fakeContext(fakeLlm(adapter), sessions), { 'share-seeded-root': false })

  adapter.stream({ sessionId: 'session-child' })
  assert.equal(calls[0].sessionId, 'child')
})

test('share-seeded-root on uses the root for a single-level seeded child', async () => {
  const calls = []
  const adapter = makeAdapter(calls)
  const sessions = sessionStore([
    ['session-child', seededHeader('session-child', 'session-root')],
    ['session-root', header('session-root')],
  ])
  apply(fakeContext(fakeLlm(adapter), sessions), { 'share-seeded-root': true })

  const prepared = await adapter.prepareCall('cpa', 'deepseek-flash')
  const original = { sessionId: 'session-child', model: 'm' }
  prepared.stream(original)

  assert.equal(calls[0].sessionId, 'root')
  assert.equal(calls[0].model, 'm')
  assert.equal(original.sessionId, 'session-child')
})

test('share-seeded-root on walks a multi-level chain to the topmost root', () => {
  const calls = []
  const adapter = makeAdapter(calls)
  const sessions = sessionStore([
    ['session-leaf', seededHeader('session-leaf', 'session-mid')],
    ['session-mid', seededHeader('session-mid', 'session-top')],
    ['session-top', header('session-top')],
  ])
  apply(fakeContext(fakeLlm(adapter), sessions), { 'share-seeded-root': true })

  adapter.stream({ sessionId: 'session-leaf' })
  assert.equal(calls[0].sessionId, 'top')
})

test('share-seeded-root on uses the direct parent when it is not itself seeded', () => {
  const calls = []
  const adapter = makeAdapter(calls)
  const sessions = sessionStore([
    ['session-leaf', seededHeader('session-leaf', 'session-parent')],
    ['session-parent', header('session-parent', { isSeeded: false, origin: 'subagent', parentSession: 'session-top' })],
    ['session-top', header('session-top')],
  ])
  apply(fakeContext(fakeLlm(adapter), sessions), { 'share-seeded-root': true })

  adapter.stream({ sessionId: 'session-leaf' })
  assert.equal(calls[0].sessionId, 'parent')
})

test('share-seeded-root on leaves a non-seeded subagent on its own id', () => {
  const calls = []
  const adapter = makeAdapter(calls)
  const sessions = sessionStore([
    ['session-child', header('session-child', { isSeeded: false, origin: 'subagent', parentSession: 'session-root' })],
    ['session-root', header('session-root')],
  ])
  apply(fakeContext(fakeLlm(adapter), sessions), { 'share-seeded-root': true })

  adapter.stream({ sessionId: 'session-child' })
  assert.equal(calls[0].sessionId, 'child')
})

test('share-seeded-root on leaves a root session on its own id', () => {
  const calls = []
  const adapter = makeAdapter(calls)
  const sessions = sessionStore([['session-root', header('session-root')]])
  apply(fakeContext(fakeLlm(adapter), sessions), { 'share-seeded-root': true })

  adapter.stream({ sessionId: 'session-root' })
  assert.equal(calls[0].sessionId, 'root')
})

test('share-seeded-root on falls back to the own id for missing sessions and ancestors', () => {
  const calls = []
  const adapter = makeAdapter(calls)
  const sessions = sessionStore([['session-child', seededHeader('session-child', 'session-gone')]])
  apply(fakeContext(fakeLlm(adapter), sessions), { 'share-seeded-root': true })

  // The child itself is not live.
  adapter.stream({ sessionId: 'session-unloaded' })
  // The child is live but its ancestor is not.
  adapter.stream({ sessionId: 'session-child' })

  assert.equal(calls[0].sessionId, 'unloaded')
  assert.equal(calls[1].sessionId, 'child')
})

test('share-seeded-root on strips the prefix from the chosen root id', () => {
  const calls = []
  const adapter = makeAdapter(calls)
  const sessions = sessionStore([
    ['session-child', seededHeader('session-child', 'session-root-abc')],
    ['session-root-abc', header('session-root-abc')],
  ])
  apply(fakeContext(fakeLlm(adapter), sessions), { 'share-seeded-root': true })

  adapter.stream({ sessionId: 'session-child' })
  assert.equal(calls[0].sessionId, 'root-abc')
})

test('share-seeded-root on stops at the last visited id on a parent cycle', () => {
  const calls = []
  const adapter = makeAdapter(calls)
  const sessions = sessionStore([
    ['session-a', seededHeader('session-a', 'session-b')],
    ['session-b', seededHeader('session-b', 'session-a')],
  ])
  apply(fakeContext(fakeLlm(adapter), sessions), { 'share-seeded-root': true })

  adapter.stream({ sessionId: 'session-a' })
  assert.equal(calls[0].sessionId, 'b')
})

test('rootSessionId handles absent stores, bad ids, and missing entries', () => {
  const sessions = sessionStore([
    ['session-child', seededHeader('session-child', 'session-root')],
    ['session-root', header('session-root')],
    ['session-orphan', seededHeader('session-orphan', 'session-gone')],
  ])

  assert.equal(rootSessionId(sessions, 'session-child'), 'session-root')
  assert.equal(rootSessionId(sessions, 'session-root'), 'session-root')
  assert.equal(rootSessionId(sessions, 'session-orphan'), 'session-orphan')
  assert.equal(rootSessionId(sessions, 'session-missing'), 'session-missing')
  assert.equal(rootSessionId(undefined, 'session-child'), 'session-child')
  assert.equal(rootSessionId({}, 'session-child'), 'session-child')
  assert.equal(rootSessionId({ get() { throw new Error('boom') } }, 'session-child'), 'session-child')
  assert.equal(rootSessionId(sessions, 42), 42)
  assert.equal(rootSessionId(sessions, ''), '')
  assert.equal(seededRootFor(sessions, 'session-child'), 'session-root')
  assert.equal(seededRootFor(sessions, 'session-root'), undefined)
})

test('re-applying the plugin retargets the resolver when the option changes', () => {
  const calls = []
  const adapter = makeAdapter(calls)
  const llm = fakeLlm(adapter)
  const sessions = sessionStore([
    ['session-child', seededHeader('session-child', 'session-root')],
    ['session-root', header('session-root')],
  ])

  apply(fakeContext(llm, sessions), { 'share-seeded-root': false })
  adapter.stream({ sessionId: 'session-child' })
  apply(fakeContext(llm, sessions), { 'share-seeded-root': true })
  adapter.stream({ sessionId: 'session-child' })
  apply(fakeContext(llm, sessions), { 'share-seeded-root': false })
  adapter.stream({ sessionId: 'session-child' })

  assert.deepEqual(
    calls.map((options) => options.sessionId),
    ['child', 'root', 'child'],
  )
})

test('session-title calls carry the hop-local purpose header', () => {
  const ctx = fakeContext(fakeLlm(makeAdapter([])), sessionStore([]))
  apply(ctx, {})

  const titled = new Headers()
  const tagged = ctx.fire('llm-pi-ai/request-headers', { purpose: 'session-title' }, titled, () => titled)
  assert.equal(tagged.get('x-dsh-request-purpose'), 'session-title')

  const plain = new Headers()
  const untouched = ctx.fire('llm-pi-ai/request-headers', { purpose: undefined }, plain, () => plain)
  assert.equal(untouched.get('x-dsh-request-purpose'), null)

  const other = new Headers()
  const otherOut = ctx.fire('llm-pi-ai/request-headers', { purpose: 'session-compact' }, other, () => other)
  assert.equal(otherOut.get('x-dsh-request-purpose'), null)
})
