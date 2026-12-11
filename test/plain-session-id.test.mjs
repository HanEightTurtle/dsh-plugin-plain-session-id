import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  apply,
  defaultLineagePath,
  installForkLineage,
  lineageParentOf,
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

/** A per-run DSH home so a default lineage path never touches the real one. */
const TEST_HOME = mkdtempSync(join(tmpdir(), 'plain-session-id-home-'))
process.on('exit', () => {
  try {
    rmSync(TEST_HOME, { recursive: true, force: true })
  } catch {
    /* a temporary directory that cannot be removed does not fail the run */
  }
})

function fakeContext(llm, sessions, services = new Map()) {
  if (!services.has('dshHomePath')) services.set('dshHomePath', TEST_HOME)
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

/** A temporary lineage file with an explicit graph, removed after the test. */
function tempLineage(t, edges = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'plain-session-id-lineage-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'lineage.json')
  writeFileSync(file, JSON.stringify({ version: 1, edges }))
  return file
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

test('share-fork-lineage defaults on and only a literal false disables it', () => {
  assert.equal(resolveShareForkLineage(undefined), true)
  assert.equal(resolveShareForkLineage(null), true)
  assert.equal(resolveShareForkLineage({}), true)
  assert.equal(resolveShareForkLineage({ 'share-fork-lineage': true }), true)
  assert.equal(resolveShareForkLineage({ 'share-fork-lineage': 'false' }), true)
  assert.equal(resolveShareForkLineage({ 'share-fork-lineage': false }), false)
})

test('lineageParentOf follows the immediate-parent graph to its last mapped ancestor', () => {
  assert.equal(lineageParentOf(new Map([['child', 'main']]), 'child'), 'main')
  assert.equal(lineageParentOf(new Map([['child', 'mid'], ['mid', 'main']]), 'child'), 'main')
  assert.equal(lineageParentOf(new Map([['child', 'main']]), 'main'), undefined)
  assert.equal(lineageParentOf(new Map([['a', 'b'], ['b', 'a']]), 'a'), 'b')
  assert.equal(lineageParentOf(new Map([['a', 'a']]), 'a'), undefined)
  assert.equal(lineageParentOf(new Map([['a', '']]), 'a'), undefined)
  assert.equal(lineageParentOf(undefined, 'a'), undefined)
})

test('lineage file round-trips through an atomic write and rejects malformed data', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'plain-session-id-lineage-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'nested', 'lineage.json')
  assert.equal(readLineage(file).size, 0)
  assert.equal(await writeLineage(file, new Map([['child', 'main']])), true)
  assert.deepEqual([...readLineage(file)], [['child', 'main']])
  assert.equal(readFileSync(file, 'utf8'), [
    '{',
    '  "version": 1,',
    '  "edges": {',
    '    "child": "main"',
    '  }',
    '}',
    '',
  ].join('\n'))
  writeFileSync(file, '{not json')
  assert.equal(readLineage(file).size, 0)
})

test('share-fork-lineage on reuses the immediate parent for an ordinary fork', (t) => {
  const calls = []
  const adapter = makeAdapter(calls)
  const file = tempLineage(t, { 'session-child': 'session-main' })
  const sessions = sessionStore([
    ['session-child', header('session-child')],
    ['session-main', header('session-main')],
  ])
  apply(fakeContext(fakeLlm(adapter), sessions), { 'fork-lineage-path': file })

  adapter.stream({ sessionId: 'session-child' })
  assert.equal(calls[0].sessionId, 'main')
})

test('share-fork-lineage resolves the chain before the seeded root', (t) => {
  const calls = []
  const adapter = makeAdapter(calls)
  const file = tempLineage(t, { 'session-child': 'session-sub' })
  const sessions = sessionStore([
    ['session-child', header('session-child')],
    ['session-sub', seededHeader('session-sub', 'session-root')],
    ['session-root', header('session-root')],
  ])
  apply(fakeContext(fakeLlm(adapter), sessions), { 'fork-lineage-path': file })

  adapter.stream({ sessionId: 'session-child' })
  assert.equal(calls[0].sessionId, 'root')
})

test('share-seeded-root off keeps a mapped fork on its lineage parent', (t) => {
  const calls = []
  const adapter = makeAdapter(calls)
  const file = tempLineage(t, { 'session-child': 'session-sub' })
  const sessions = sessionStore([
    ['session-child', header('session-child')],
    ['session-sub', seededHeader('session-sub', 'session-root')],
    ['session-root', header('session-root')],
  ])
  apply(fakeContext(fakeLlm(adapter), sessions), {
    'fork-lineage-path': file,
    'share-seeded-root': false,
  })

  adapter.stream({ sessionId: 'session-child' })
  assert.equal(calls[0].sessionId, 'sub')
})

test('share-fork-lineage false ignores the graph and the fork hook', async (t) => {
  const calls = []
  const adapter = makeAdapter(calls)
  const file = tempLineage(t, { 'session-child': 'session-main' })
  const controller = { async fork() { return { sessionId: 'session-child' } } }
  const sessions = sessionStore([
    ['session-child', header('session-child')],
    ['session-main', header('session-main')],
  ])
  const ctx = fakeContext(fakeLlm(adapter), sessions, new Map([['sessionController', controller]]))
  apply(ctx, { 'fork-lineage-path': file, 'share-fork-lineage': false })

  await controller.fork({ sessionId: 'session-main' })
  adapter.stream({ sessionId: 'session-child' })
  assert.equal(calls[0].sessionId, 'child')
  // The existing edge is untouched: the option disables both the resolver and
  // the fork hook, so this run must not rewrite the graph.
  assert.deepEqual([...readLineage(file)], [['session-child', 'session-main']])
  ctx.dispose()
})

test('purpose calls of a mapped fork use the fork own id on both adapter paths', async (t) => {
  const calls = []
  const adapter = makeAdapter(calls)
  const file = tempLineage(t, { 'session-child': 'session-main' })
  const sessions = sessionStore([
    ['session-child', header('session-child')],
    ['session-main', header('session-main')],
  ])
  apply(fakeContext(fakeLlm(adapter), sessions), { 'fork-lineage-path': file })

  adapter.stream({ sessionId: 'session-child', purpose: 'session-title' })
  const prepared = await adapter.prepareCall('cpa', 'deepseek-flash')
  prepared.stream({ sessionId: 'session-child', purpose: 'session-title' })
  assert.deepEqual(calls.map((options) => options.sessionId), ['child', 'child'])
})

test('purpose calls of an unmapped seeded child keep the legacy seeded root', (t) => {
  const calls = []
  const adapter = makeAdapter(calls)
  const file = tempLineage(t, {})
  const sessions = sessionStore([
    ['session-child', seededHeader('session-child', 'session-root')],
    ['session-root', header('session-root')],
  ])
  apply(fakeContext(fakeLlm(adapter), sessions), { 'fork-lineage-path': file })

  adapter.stream({ sessionId: 'session-child', purpose: 'session-title' })
  assert.equal(calls[0].sessionId, 'root')
})

test('the fork hook records the immediate source before the fork resolves', async (t) => {
  const calls = []
  const adapter = makeAdapter(calls)
  const file = tempLineage(t, {})
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const originalFork = async () => {
    await gate
    return { sessionId: 'session-child' }
  }
  const controller = { fork: originalFork }
  const ctx = fakeContext(
    fakeLlm(adapter),
    sessionStore([
      ['session-child', header('session-child')],
      ['session-main', header('session-main')],
    ]),
    new Map([['sessionController', controller]]),
  )
  apply(ctx, { 'fork-lineage-path': file })

  const pending = controller.fork({ sessionId: 'session-main' })
  release()
  assert.deepEqual(await pending, { sessionId: 'session-child' })
  adapter.stream({ sessionId: 'session-child' })
  assert.equal(calls[0].sessionId, 'main')
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).edges, { 'session-child': 'session-main' })
  ctx.dispose()
  assert.equal(controller.fork, originalFork)
})

test('a late Session controller installs the fork hook', async (t) => {
  const calls = []
  const adapter = makeAdapter(calls)
  const file = tempLineage(t, {})
  const ctx = fakeContext(
    fakeLlm(adapter),
    sessionStore([
      ['session-child', header('session-child')],
      ['session-main', header('session-main')],
    ]),
  )
  apply(ctx, { 'fork-lineage-path': file })

  const controller = { async fork() { return { sessionId: 'session-child' } } }
  ctx.provide('sessionController', controller)
  await controller.fork({ sessionId: 'session-main' })
  adapter.stream({ sessionId: 'session-child' })
  assert.equal(calls[0].sessionId, 'main')
  ctx.dispose()
})

test('a rejected fork records nothing', async (t) => {
  const calls = []
  const adapter = makeAdapter(calls)
  const file = tempLineage(t, {})
  const controller = { async fork() { throw new Error('boom') } }
  const ctx = fakeContext(
    fakeLlm(adapter),
    sessionStore([['session-child', header('session-child')]]),
    new Map([['sessionController', controller]]),
  )
  apply(ctx, { 'fork-lineage-path': file })

  await assert.rejects(controller.fork({ sessionId: 'session-main' }), /boom/)
  adapter.stream({ sessionId: 'session-child' })
  assert.equal(calls[0].sessionId, 'child')
  assert.equal(readLineage(file).size, 0)
  ctx.dispose()
})

test('installForkLineage retargets an existing wrapper and restores the own method', async () => {
  const original = async () => ({ sessionId: 'session-child' })
  const controller = { fork: original }
  const first = new Map()
  const second = new Map()
  const restoreFirst = installForkLineage(controller, first, () => {})
  const restoreSecond = installForkLineage(controller, second, () => {})

  await controller.fork({ sessionId: 'session-main' })
  assert.equal(first.size, 0)
  assert.equal(second.get('session-child'), 'session-main')

  // HMR order: the old cleanup may run after the new install retargeted the
  // wrapper. It must not restore the original over the live generation.
  restoreFirst()
  assert.notEqual(controller.fork, original)
  await controller.fork({ sessionId: 'session-main-2' })
  assert.equal(second.get('session-child'), 'session-main-2')

  restoreSecond()
  assert.equal(controller.fork, original)
})

test('installForkLineage restores an inherited fork without leaving an own property', () => {
  const proto = { async fork() { return { sessionId: 'session-child' } } }
  const controller = Object.create(proto)
  const restore = installForkLineage(controller, new Map(), () => {})
  assert.equal(Object.prototype.hasOwnProperty.call(controller, 'fork'), true)
  restore()
  assert.equal(Object.prototype.hasOwnProperty.call(controller, 'fork'), false)
  assert.equal(controller.fork, proto.fork)
})

test('defaultLineagePath follows dshHomePath', () => {
  const home = join(TEST_HOME, 'home')
  assert.equal(
    defaultLineagePath({ get: (name) => name === 'dshHomePath' ? home : undefined }),
    join(home, 'storages', 'plain-session-id', 'fork-lineage.json'),
  )
})
