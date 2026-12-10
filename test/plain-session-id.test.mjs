import { test } from 'node:test'
import assert from 'node:assert/strict'
import { apply, resolvePrefixes, rewriteOptions, stripPrefix } from '../index.js'

function fakeContext(llm) {
  const handlers = new Map()
  let cleanup
  const ctx = {
    llm,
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
