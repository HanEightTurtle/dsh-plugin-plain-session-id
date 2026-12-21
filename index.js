/**
 * plain-session-id: send the provider the bare session id.
 *
 * DSH mints session ids such as `session-<uuid>`. Model adapters forward that
 * value to providers as session-affinity headers and, on OpenAI-compatible
 * Responses endpoints, as the body `prompt_cache_key`. This plugin resolves a
 * provider-facing lineage id, strips leading configured prefixes repeatedly,
 * and passes the changed options only to the adapter's prepared stream.
 *
 * The adapter-facing id is the only value this plugin owns. It wraps the
 * registered adapters' `prepareCall` dispatch and preserves the prepared object
 * shape. An optional bridge for `deepseekLlmApiExtensions` keeps in-process
 * DeepSeek request extensions looking up the stored session id while the wire
 * header carries the rewritten id.
 *
 * Default-on sharing extends the same lineage to seeded subagents and every
 * conversation fork. DSH headers record seeded-subagent, side and rewind
 * parents; ordinary forks are recorded in a local best-effort graph by wrapping
 * `sessionController.fork`. DSH's stored id is never changed.
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import { readFileSync } from 'node:fs'
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

const DEFAULT_PREFIXES = ['session-', 'session_', 'sess-', 'sess_']

/** Hop-local tag naming an auxiliary call for the CPA companion. */
const PURPOSE_HEADER = 'x-dsh-request-purpose'

const PATCH = Symbol.for('dsh-plugin-plain-session-id/patch')
const FORK_PATCH = Symbol.for('dsh-plugin-plain-session-id/fork-lineage')
const EXTENSION_PREPARE_PATCH = Symbol.for('dsh-plugin-plain-session-id/extension-prepare')
const EXTENSION_HEADERS_PATCH = Symbol.for('dsh-plugin-plain-session-id/extension-headers')

/** On-disk schema version for the fork-lineage graph. */
const LINEAGE_VERSION = 1

/** The stored session id for the request currently running through an adapter. */
const requestContext = new AsyncLocalStorage()

export const name = 'plain-session-id'

export const inject = ['llm', 'sessions']

/** Normalise the configured prefixes; an absent or empty list keeps the defaults. */
export function resolvePrefixes(config) {
  const raw = config && typeof config.prefixes === 'string'
    ? config.prefixes.split(',')
    : config && config.prefixes
  const source = Array.isArray(raw) ? raw : DEFAULT_PREFIXES
  const prefixes = []
  for (const item of source) {
    if (typeof item !== 'string') continue
    const prefix = item.trim().toLowerCase()
    if (prefix !== '') prefixes.push(prefix)
  }
  return prefixes.length > 0 ? prefixes : [...DEFAULT_PREFIXES]
}

/**
 * Remove every leading configured prefix that leaves a non-empty remainder,
 * ignoring case. `session-sess-abc` becomes `abc`.
 */
export function stripPrefix(value, prefixes) {
  if (typeof value !== 'string' || value === '') return value
  let current = value
  for (;;) {
    const lower = current.toLowerCase()
    let next = current
    for (const prefix of prefixes) {
      if (typeof prefix !== 'string' || prefix === '') continue
      if (!lower.startsWith(prefix)) continue
      const rest = current.slice(prefix.length)
      if (rest !== '') {
        next = rest
        break
      }
    }
    if (next === current) return current
    current = next
  }
}

const FALSE_WORDS = new Set(['false', '0', 'off', 'no'])

/** Resolve an on-by-default switch, accepting boolean and common false spellings. */
function resolveToggle(config, key) {
  const value = config !== null && typeof config === 'object' ? config[key] : undefined
  if (value === undefined || value === null) return true
  if (value === false || value === 0) return false
  if (typeof value === 'string' && FALSE_WORDS.has(value.trim().toLowerCase())) return false
  return true
}

export function resolveShareSeededRoot(config) {
  return resolveToggle(config, 'share-seeded-root')
}

export function resolveShareForkLineage(config) {
  return resolveToggle(config, 'share-fork-lineage')
}

/** Log each distinct failure code once per apply; never let logging fail a request. */
function warningReporter(ctx) {
  const seen = new Set()
  return (code) => {
    if (seen.has(code)) return
    seen.add(code)
    try {
      ctx.logger?.warn(`plain-session-id: ${code}`)
    } catch {
      /* a missing or throwing logger must not change the fallback */
    }
  }
}

/** Read a live session defensively; an absent store, `get`, or entry yields undefined. */
function lookupSession(sessions, id, warn) {
  try {
    if (sessions === null || (typeof sessions !== 'object' && typeof sessions !== 'function')) return undefined
    if (typeof sessions.get !== 'function') return undefined
    const session = sessions.get(id)
    return session !== null && typeof session === 'object' ? session : undefined
  } catch {
    warn?.('session-lookup-failed')
    return undefined
  }
}

/** Read a live session header defensively; absent sessions and headers yield undefined. */
function headerOf(sessions, id, warn) {
  const header = lookupSession(sessions, id, warn)?.header
  return header !== null && typeof header === 'object' ? header : undefined
}

/**
 * The parent id a session header contributes under the enabled sharing modes.
 * A fresh non-seeded subagent keeps its own id; seeded subagents follow only
 * `share-seeded-root`; every other header parent (side, rewind, historical
 * ordinary fork) follows `share-fork-lineage`. Missing `isSeeded` on a subagent
 * is treated as seeded so older headers stay included.
 */
function headerParent(header, shareSeeded, shareFork) {
  if (header === null || typeof header !== 'object') return undefined
  const parent = header.parentSession
  if (typeof parent !== 'string' || parent === '') return undefined
  if (header.isSeeded === false) return undefined
  if (header.origin === 'subagent') {
    return shareSeeded ? parent : undefined
  }
  if (!shareFork) return undefined
  return parent
}

/**
 * Walk every enabled lineage relation to the furthest known ancestor: recorded
 * fork edges first, then header parents (including seeded subagents). A parent
 * id known from a header or edge is used even when that parent is not live;
 * walking stops there. Cycles stop at the last visited id. Returns undefined
 * when the start has no usable parent so callers keep the session's own id.
 */
export function lineageRootFor(sessions, graph, id, options = {}) {
  if (typeof id !== 'string' || id === '') return undefined
  const shareSeeded = options.shareSeeded !== false
  const shareFork = options.shareFork !== false
  const warn = options.warn
  const visited = new Set([id])
  let current = id
  let moved = false
  for (;;) {
    let next
    if (shareFork && graph instanceof Map && graph.has(current)) {
      const recorded = graph.get(current)
      if (typeof recorded === 'string' && recorded !== '' && recorded !== current) next = recorded
    }
    if (next === undefined) {
      const session = lookupSession(sessions, current, warn)
      if (session === undefined) break
      next = headerParent(session.header, shareSeeded, shareFork)
    }
    if (next === undefined || next === current || visited.has(next)) break
    visited.add(next)
    current = next
    moved = true
  }
  return moved ? current : undefined
}

/** Seeded-subagent lineage only, for callers that want that single relation. */
export function seededRootFor(sessions, id, warn) {
  return lineageRootFor(sessions, undefined, id, { shareSeeded: true, shareFork: false, warn })
}

/** The provider-facing id: the resolved lineage root, otherwise `id`. */
export function rootSessionId(sessions, id, warn, options = { shareSeeded: true, shareFork: true }) {
  return lineageRootFor(sessions, options.graph, id, { ...options, warn }) ?? id
}

/** Fork lineage only (graph edges and non-subagent header parents). */
export function forkLineageRootFor(sessions, graph, id, warn) {
  return lineageRootFor(sessions, graph, id, { shareSeeded: false, shareFork: true, warn })
}

/** Load the local `child -> immediate source` graph. Invalid input yields an empty graph. */
export function readLineage(file, warn) {
  const graph = new Map()
  if (typeof file !== 'string' || file === '') return graph
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    if (error?.code !== 'ENOENT') warn?.('lineage-read-failed')
    return graph
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    warn?.('lineage-read-invalid')
    return graph
  }
  const edges = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
    && parsed.edges !== null && typeof parsed.edges === 'object' && !Array.isArray(parsed.edges)
    ? parsed.edges
    : undefined
  if (edges === undefined) {
    warn?.('lineage-read-invalid')
    return graph
  }
  let skipped = false
  for (const [child, parent] of Object.entries(edges)) {
    if (child !== '' && typeof parent === 'string' && parent !== '') graph.set(child, parent)
    else skipped = true
  }
  if (skipped) warn?.('lineage-read-invalid')
  return graph
}

/**
 * Persist the graph with a temporary file and atomic rename. A failed write
 * leaves the previous file untouched; there is no direct-overwrite fallback.
 */
export async function writeLineage(file, graph) {
  if (typeof file !== 'string' || file === '' || !(graph instanceof Map)) return false
  let temp
  try {
    await mkdir(dirname(file), { recursive: true, mode: 0o700 })
    temp = `${file}.${process.pid}.${randomUUID()}.tmp`
    const text = `${JSON.stringify({ version: LINEAGE_VERSION, edges: Object.fromEntries(graph) }, null, 2)}\n`
    await writeFile(temp, text, { mode: 0o600 })
    await rename(temp, file)
    return true
  } catch {
    if (typeof temp === 'string') {
      try { await unlink(temp) } catch { /* the temporary file is best-effort */ }
    }
    return false
  }
}

/**
 * Wrap one own method while keeping enough ownership state to restore only the
 * exact wrapper this install defined. A re-apply restores the previous owning
 * wrapper first and installs a fresh one; a foreign replacement is left intact.
 */
function wrapOwnMethod(target, method, marker, createWrapper, { define = false } = {}) {
  if (target === null || (typeof target !== 'object' && typeof target !== 'function')) return () => {}
  const existing = target[marker]
  if (existing !== undefined) {
    const descriptor = Object.getOwnPropertyDescriptor(target, method)
    if (descriptor?.value === existing.wrapper) existing.restore?.()
    else {
      existing.active = false
      try {
        if (target[marker] === existing) delete target[marker]
      } catch {
        /* a sealed target keeps its stale marker */
      }
    }
  }
  const original = target[method]
  if (typeof original !== 'function') return () => {}
  const hadOwn = Object.prototype.hasOwnProperty.call(target, method)
  const ownDescriptor = hadOwn ? Object.getOwnPropertyDescriptor(target, method) : undefined
  const state = { active: true }
  const wrapper = createWrapper(original, state)
  state.wrapper = wrapper
  state.restore = () => {
    state.active = false
    try {
      const descriptor = Object.getOwnPropertyDescriptor(target, method)
      if (descriptor?.value === wrapper) {
        if (ownDescriptor !== undefined) Object.defineProperty(target, method, ownDescriptor)
        else delete target[method]
      }
      if (target[marker] === state) delete target[marker]
    } catch {
      /* an unrestorable wrapper stays inert once this module is gone */
    }
  }
  try {
    Object.defineProperty(target, marker, { value: state, configurable: true })
    if (define) Object.defineProperty(target, method, { value: wrapper, configurable: true, writable: true })
    else target[method] = wrapper
  } catch {
    try {
      delete target[marker]
      if (hadOwn) target[method] = original
      else delete target[method]
    } catch {
      /* a sealed target cannot be wrapped */
    }
    return () => {}
  }
  return () => state.restore()
}

/**
 * Map a provider request identity back to the stored session id for in-process
 * extension providers, and tag any declared auxiliary purpose on the hop.
 */
function bridgeRequest(request) {
  const store = requestContext.getStore()
  if (request === null || typeof request !== 'object') return request
  if (store === undefined || request.sessionId === undefined) return request
  if (String(request.sessionId) !== String(store.rewrittenId)) return request
  return { ...request, sessionId: store.originalSessionId }
}

function addPurposeHeader(headers, request) {
  const purpose = request?.purpose
  if (typeof purpose !== 'string' || purpose === '') return headers
  if (headers === null || typeof headers !== 'object') return headers
  if (Object.prototype.hasOwnProperty.call(headers, PURPOSE_HEADER)) return headers
  return { ...headers, [PURPOSE_HEADER]: purpose }
}

/**
 * Keep DeepSeek's in-process extension registry seeing the stored session id
 * while the adapter receives the rewritten provider id. The adapter always
 * calls `prepare` and `headers` with the same rewritten request identity.
 */
export function installExtensionBridge(service) {
  const disposePrepare = wrapOwnMethod(service, 'prepare', EXTENSION_PREPARE_PATCH, (original) => {
    return function prepare(request) {
      return original.call(this, bridgeRequest(request))
    }
  })
  const disposeHeaders = wrapOwnMethod(service, 'headers', EXTENSION_HEADERS_PATCH, (original) => {
    return function headers(request) {
      return addPurposeHeader(original.call(this, bridgeRequest(request)), request)
    }
  })
  return () => {
    disposePrepare()
    disposeHeaders()
  }
}

/**
 * Wrap one Session controller's `fork` so every child records its immediate
 * source in memory before the call resolves. Persistence is started in the
 * background; a failed write never fails the fork. Re-applying replaces the
 * previous wrapper with a fresh one.
 */
export function installForkLineage(controller, graph, persist, sessions, warn) {
  const dispose = wrapOwnMethod(controller, 'fork', FORK_PATCH, (original, state) => {
    state.graph = graph
    state.persist = persist
    state.sessions = sessions
    state.warn = warn
    return async function fork(request) {
      const result = await original.call(this, request)
      if (!state.active) return result
      try {
        const child = result !== null && typeof result === 'object' ? result.sessionId : undefined
        const source = request !== null && typeof request === 'object' ? request.sessionId : undefined
        if (typeof child === 'string' && child !== '' && typeof source === 'string' && source !== '') {
          const childHeader = headerOf(state.sessions, child, state.warn)
          if (childHeader?.parentSession !== source) {
            state.graph.set(child, source)
            let current = source
            const seen = new Set([child, source])
            for (;;) {
              if (state.graph.has(current)) break
              const session = lookupSession(state.sessions, current, state.warn)
              const parent = headerParent(session?.header, true, true)
              if (parent === undefined || parent === current || seen.has(parent)) break
              state.graph.set(current, parent)
              seen.add(parent)
              current = parent
            }
            if (typeof state.persist === 'function') {
              try {
                const pending = state.persist()
                if (pending !== null && typeof pending === 'object' && typeof pending.then === 'function') {
                  pending.then(undefined, () => state.warn?.('lineage-write-failed'))
                }
              } catch {
                state.warn?.('lineage-write-failed')
              }
            }
          }
        }
      } catch {
        state.warn?.('fork-record-failed')
      }
      return result
    }
  }, { define: true })
  return dispose
}

/** Copy the call options with a prefix-free `sessionId`. */
export function rewriteOptions(options, prefixes, resolveRoot) {
  try {
    if (options === null || typeof options !== 'object') return options
    const current = options.sessionId
    if (current === undefined || current === null) return options
    const text = String(current)
    let chosen = text
    if (typeof resolveRoot === 'function') {
      const root = resolveRoot(text, options.purpose)
      if (typeof root === 'string' && root !== '') chosen = root
    }
    const bare = stripPrefix(chosen, prefixes)
    if (bare === text) return options
    return { ...options, sessionId: bare }
  } catch {
    return options
  }
}

/** Tag any declared auxiliary purpose on the pi-ai request-header waterfall. */
function tagPurpose(request, headers, next) {
  const prepared = next()
  try {
    const purpose = request !== null && typeof request === 'object' ? request.purpose : undefined
    if (typeof purpose === 'string' && purpose !== ''
      && prepared !== null && typeof prepared === 'object' && typeof prepared.set === 'function') {
      prepared.set(PURPOSE_HEADER, purpose)
    }
  } catch {
    /* a frozen header bag stays untagged */
  }
  return prepared
}

/** Wrap one `PreparedAdapterCall`, preserving its prototype and all fields. */
function wrapPrepared(prepared, state) {
  if (prepared === null || typeof prepared !== 'object' || typeof prepared.stream !== 'function') return prepared
  // Async generators run their body on `next()`, not when the iterable is
  // created, so re-enter the request context for every iterator call.
  const runStream = (options, store) => requestContext.run(store, () => {
    const iterable = prepared.stream(options)
    if (iterable === null || (typeof iterable !== 'object' && typeof iterable !== 'function')) return iterable
    if (typeof iterable[Symbol.asyncIterator] !== 'function') return iterable
    const iterator = iterable[Symbol.asyncIterator]()
    const wrapped = {
      [Symbol.asyncIterator]() {
        return this
      },
      next: (...args) => requestContext.run(store, () => iterator.next(...args)),
    }
    if (typeof iterator.return === 'function') {
      wrapped.return = (...args) => requestContext.run(store, () => iterator.return(...args))
    }
    if (typeof iterator.throw === 'function') {
      wrapped.throw = (...args) => requestContext.run(store, () => iterator.throw(...args))
    }
    return wrapped
  })
  const stream = (options) => {
    if (!state.active) return prepared.stream(options)
    const next = rewriteOptions(options, state.prefixes, state.resolveRoot)
    if (next === options) return runStream(options, undefined)
    const original = options.sessionId === undefined || options.sessionId === null
      ? undefined
      : String(options.sessionId)
    if (original === undefined) return runStream(next, undefined)
    return runStream(
      next,
      { originalSessionId: original, rewrittenId: next.sessionId },
    )
  }
  try {
    const wrapped = Object.create(Object.getPrototypeOf(prepared), Object.getOwnPropertyDescriptors(prepared))
    Object.defineProperty(wrapped, 'stream', { value: stream, configurable: true, writable: true })
    return wrapped
  } catch {
    return { ...prepared, stream }
  }
}

/** Wrap one adapter instance's `prepareCall` dispatch. */
function patchAdapter(adapter, prefixes, resolveRoot) {
  return wrapOwnMethod(adapter, 'prepareCall', PATCH, (original, state) => {
    state.prefixes = prefixes
    state.resolveRoot = resolveRoot
    return function prepareCall(provider, model, signal) {
      const pending = original.call(this, provider, model, signal)
      if (!state.active) return pending
      if (pending !== null && typeof pending === 'object' && typeof pending.then === 'function') {
        return pending.then((prepared) => state.active ? wrapPrepared(prepared, state) : prepared)
      }
      return wrapPrepared(pending, state)
    }
  }, { define: true })
}

/** Every adapter currently registered on the runtime, in registration order. */
function registeredAdapters(llm) {
  const adapters = []
  const seen = new Set()
  const add = (adapter) => {
    if (adapter === null || (typeof adapter !== 'object' && typeof adapter !== 'function') || seen.has(adapter)) return
    seen.add(adapter)
    adapters.push(adapter)
  }
  let providers = []
  try {
    const listed = llm.listProviders()
    if (Array.isArray(listed)) providers = listed
  } catch {
    providers = []
  }
  for (const info of providers) {
    const id = info && typeof info.id === 'string' ? info.id : undefined
    if (id === undefined) continue
    try {
      add(llm.registration(id)?.adapter)
    } catch {
      /* a route that vanished between listing and lookup is skipped */
    }
  }
  return adapters
}

/** Resolve the configured graph path, falling back to the Host's state category. */
export function defaultLineagePath(ctx) {
  const dshPath = ctx?.get?.('dshPath') ?? ctx?.dshPath
  if (typeof dshPath === 'function') {
    try {
      const file = dshPath({ category: 'state' }, 'plain-session-id', 'fork-lineage.json')
      if (typeof file === 'string' && file.trim() !== '') return file
    } catch {
      /* a minimal context without dshPath uses the DSH_HOME fallback */
    }
  }
  const envHome = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.trim() !== ''
    ? process.env.DSH_HOME.trim()
    : undefined
  const home = envHome !== undefined ? envHome : join(homedir(), '.dsh')
  return join(home, 'state', 'plain-session-id', 'fork-lineage.json')
}

function configuredLineagePath(ctx, config) {
  const raw = config !== null && typeof config === 'object' ? config['fork-lineage-path'] : undefined
  if (typeof raw === 'string' && raw.trim() !== '') return raw.trim()
  return defaultLineagePath(ctx)
}

export function apply(ctx, config) {
  const warn = warningReporter(ctx)
  const prefixes = resolvePrefixes(config)
  const shareSeededRoot = resolveShareSeededRoot(config)
  const shareForkLineage = resolveShareForkLineage(config)
  const lineageFile = shareForkLineage ? configuredLineagePath(ctx, config) : undefined
  const graph = shareForkLineage ? readLineage(lineageFile, warn) : undefined
  let persistChain = Promise.resolve()
  const persistLineage = shareForkLineage
    ? () => {
        const write = () => {
          for (const [child, parent] of readLineage(lineageFile, warn)) {
            if (!graph.has(child)) graph.set(child, parent)
          }
          return writeLineage(lineageFile, new Map(graph))
        }
        persistChain = persistChain
          .then(write)
          .then((written) => {
            if (!written) warn('lineage-write-failed')
          }, () => warn('lineage-write-failed'))
        return persistChain
      }
    : undefined
  const resolveRoot = shareSeededRoot || shareForkLineage
    ? (id) => lineageRootFor(ctx.sessions, graph, id, { shareSeeded: shareSeededRoot, shareFork: shareForkLineage, warn }) ?? id
    : undefined

  if (shareForkLineage) {
    const installFork = (scope) => installForkLineage(
      scope?.sessionController ?? scope?.get?.('sessionController'),
      graph,
      persistLineage,
      ctx.sessions,
      warn,
    )
    if (typeof ctx.inject === 'function') {
      ctx.inject(['sessionController'], (scope) => {
        const restore = installFork(scope)
        if (typeof scope.effect === 'function') scope.effect(() => restore, 'plain-session-id: fork lineage')
      })
    } else {
      installFork(ctx)
    }
  }
  const installBridge = (scope) => installExtensionBridge(
    scope?.deepseekLlmApiExtensions ?? scope?.get?.('deepseekLlmApiExtensions'),
  )
  if (typeof ctx.inject === 'function') {
    ctx.inject(['deepseekLlmApiExtensions'], (scope) => {
      const restore = installBridge(scope)
      if (typeof scope.effect === 'function') scope.effect(() => restore, 'plain-session-id: extension bridge')
    })
  } else {
    installBridge(ctx)
  }

  const patched = new Map()
  const patchAll = () => {
    try {
      for (const adapter of registeredAdapters(ctx.llm)) {
        const state = adapter[PATCH]
        const descriptor = Object.getOwnPropertyDescriptor(adapter, 'prepareCall')
        if (patched.has(adapter) && state?.wrapper !== undefined && descriptor?.value === state.wrapper) continue
        const previous = patched.get(adapter)
        if (previous !== undefined) {
          try { previous() } catch { /* disposal keeps going for the remaining adapters */ }
        }
        const dispose = patchAdapter(adapter, prefixes, resolveRoot)
        if (typeof dispose === 'function') patched.set(adapter, dispose)
      }
    } catch {
      /* never let adapter discovery break a model call */
    }
  }
  ctx.effect(() => {
    patchAll()
    return () => {
      for (const dispose of patched.values()) {
        try {
          dispose()
        } catch {
          /* disposal keeps going for the remaining adapters */
        }
      }
      patched.clear()
    }
  }, 'plain-session-id: adapter patches')
  ctx.on('llm/adapters-updated', () => patchAll(), { global: true })
  ctx.on('llm-pi-ai/request-headers', tagPurpose, { global: true })
}
