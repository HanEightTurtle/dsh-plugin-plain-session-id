/**
 * plain-session-id: send the provider the bare session id.
 *
 * DSH mints session ids such as `session-<uuid>`. Model adapters forward that
 * value to providers as session-affinity headers and, on OpenAI-compatible
 * Responses endpoints, as the body `prompt_cache_key`. This plugin removes a
 * leading prefix from the value each adapter receives, so every one of those
 * places carries the same prefix-free id.
 *
 * The agent loop's request object is deep-frozen and no request hook may
 * replace it, so the plugin wraps the registered adapter's `prepareCall`
 * dispatch instead. DSH 0.3 dispatches every model call through that call and
 * its returned `PreparedAdapterCall.stream`, so the adapter's bare `stream`
 * method stays untouched. The `llm/stream` waterfall (session title, billing,
 * request logs) still observes the original request object, and only the
 * adapter sees the replaced value.
 *
 * The default-on `share-seeded-root` mode additionally points a seeded subagent
 * child's provider-facing id at its topmost ancestor, so a soft-forked child
 * reuses the parent's prompt-cache lineage. DSH's stored id is never changed.
 *
 * The default-on `share-fork-lineage` mode extends the same idea to every fork
 * child. DSH 0.3 records `parentSession` with `isSeeded` on side and rewind
 * session headers; the plugin reads that header directly and wraps
 * `sessionController.fork` only for children whose header cannot carry the
 * source (ordinary branches), storing those immediate edges plus any visible
 * header-encoded intermediate fork ancestors in a local plugin-owned file
 * rather than a Session mutation. A failed write never fails the fork. The
 * adapter resolver alternates between the graph, header lineage and seeded
 * subagent headers until none moves. A provider route listed in
 * `exclude-providers` keeps its stored id for in-process request extensions.
 */

import { existsSync, readFileSync } from 'node:fs'
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const DEFAULT_PREFIXES = ['session-', 'session_', 'sess-', 'sess_']

/**
 * Hop-local tag for an auxiliary call. The CPA custom-header plugin reads it to
 * classify a session-title request without inspecting prompt text, and strips
 * it before the upstream request, so it never leaves the DSH-to-proxy hop.
 */
const PURPOSE_HEADER = 'x-dsh-request-purpose'

/** Identify an adapter this module already wrapped, across HMR generations. */
const PATCH = Symbol.for('dsh-plugin-plain-session-id/patch')

/** Identify a Session controller this module already wrapped, across HMR generations. */
const FORK_PATCH = Symbol.for('dsh-plugin-plain-session-id/fork-lineage')

/** On-disk schema version for the fork-lineage graph. */
const LINEAGE_VERSION = 1

/** Defensive bound for a corrupt or adversarial lineage graph. */
const MAX_LINEAGE_DEPTH = 64

/** Serialize graph writes per path across re-applies and concurrent forks. */
const WRITE_QUEUES = new Map()

/** Reuse one in-memory graph per lineage file across re-applies of this module. */
const LINEAGE_GRAPHS = new Map()

export const name = 'plain-session-id'

export const inject = ['llm', 'sessions']

/** Normalise the configured prefixes; an absent or empty list keeps the defaults. */
export function resolvePrefixes(config) {
  const raw = config && config.prefixes
  const source = Array.isArray(raw) ? raw : DEFAULT_PREFIXES
  const prefixes = []
  for (const item of source) {
    if (typeof item !== 'string') continue
    const prefix = item.trim().toLowerCase()
    if (prefix !== '') prefixes.push(prefix)
  }
  return prefixes.length > 0 ? prefixes : [...DEFAULT_PREFIXES]
}

/** Remove the first matching prefix, leaving the value untouched when none matches. */
export function stripPrefix(value, prefixes) {
  if (typeof value !== 'string' || value === '') return value
  const lower = value.toLowerCase()
  for (const prefix of prefixes) {
    if (!lower.startsWith(prefix)) continue
    const rest = value.slice(prefix.length)
    if (rest !== '') return rest
  }
  return value
}

/**
 * The seeded-root mode is on by default: only a literal `false` turns it off,
 * so an absent key, a fresh config, or a non-boolean value keeps the default.
 */
export function resolveShareSeededRoot(config) {
  if (config === null || typeof config !== 'object') return true
  return config['share-seeded-root'] !== false
}

/**
 * The fork-lineage mode is on by default and independent of seeded-root:
 * only a literal `false` turns it off, so an absent key, a fresh config, or a
 * non-boolean value keeps the default. With no recorded or header-encoded
 * forks the option has no effect at all.
 */
export function resolveShareForkLineage(config) {
  if (config === null || typeof config !== 'object') return true
  return config['share-fork-lineage'] !== false
}

/**
 * Provider routes that keep their stored session id. Some providers run
 * in-process request extensions that look the session up by `sessionId`; a
 * rewritten value would make that lookup fail, so an affected route can opt
 * out without disabling the plugin for every provider.
 */
export function resolveExcludedProviders(config) {
  const raw = config !== null && typeof config === 'object' ? config['exclude-providers'] : undefined
  const source = Array.isArray(raw) ? raw : []
  const providers = new Set()
  for (const item of source) {
    if (typeof item !== 'string') continue
    const provider = item.trim()
    if (provider !== '') providers.add(provider)
  }
  return providers
}

/** Read a live session defensively; an absent store, `get`, or entry yields undefined. */
function lookupSession(sessions, id) {
  try {
    if (sessions === null || (typeof sessions !== 'object' && typeof sessions !== 'function')) return undefined
    if (typeof sessions.get !== 'function') return undefined
    const session = sessions.get(id)
    return session !== null && typeof session === 'object' ? session : undefined
  } catch {
    return undefined
  }
}

/** Read a live session header defensively; absent sessions and headers yield undefined. */
function headerOf(sessions, id) {
  const header = lookupSession(sessions, id)?.header
  return header !== null && typeof header === 'object' ? header : undefined
}

/** Whether the header marks a fork child (side, rewind, or ordinary) rather than a subagent. */
function isForkHeader(header) {
  return header.isSeeded === true && header.origin !== 'subagent'
}

/**
 * The immediate source encoded in a live fork child's header. DSH records
 * `parentSession` beside `isSeeded` for side and rewind children (and for
 * historical ordinary forks); the graph only has to cover children whose
 * header does not carry that source.
 */
function headerForkParent(sessions, id) {
  const header = headerOf(sessions, id)
  if (header === undefined || !isForkHeader(header)) return undefined
  const parent = header.parentSession
  return typeof parent === 'string' && parent !== '' ? parent : undefined
}

/** Whether a live session's header marks it as a seeded subagent child. */
function isSeededChild(session) {
  const header = session.header
  return header !== null && typeof header === 'object' && header.origin === 'subagent' && header.isSeeded === true
}

/**
 * The provider-facing id a seeded subagent child should reuse: the topmost
 * ancestor of a chain of seeded forks, or the direct parent when that parent is
 * not itself seeded (its provider key is its own id). Undefined when the session
 * is not a seeded subagent, cannot be loaded, or its chain has a gap. A parent
 * cycle stops at the last visited id so a corrupt header cannot hang.
 */
export function seededRootFor(sessions, id) {
  if (typeof id !== 'string' || id === '') return undefined
  let session = lookupSession(sessions, id)
  if (session === undefined || !isSeededChild(session)) return undefined
  const visited = new Set([id])
  let current = id
  for (;;) {
    const parent = session.header?.parentSession
    // No usable parent marks this session as the root of the chain.
    if (typeof parent !== 'string' || parent === '') return current
    // A cycle cannot be rooted; the last visited id is the best available answer.
    if (visited.has(parent)) return current
    const next = lookupSession(sessions, parent)
    // An ancestor that is not live cannot be trusted as the cache lineage.
    if (next === undefined) return undefined
    // A parent that is not itself seeded keeps its own provider key.
    if (!isSeededChild(next)) return parent
    visited.add(parent)
    current = parent
    session = next
  }
}

/** The provider-facing id: the seeded lineage when resolvable, otherwise `id`. */
export function rootSessionId(sessions, id) {
  const root = seededRootFor(sessions, id)
  return root === undefined ? id : root
}

/** Resolve the DSH home from the app-boot helper, with env and OS fallbacks for minimal contexts. */
function resolveDshHome(ctx) {
  let home
  try {
    const service = ctx?.get?.('dshHomePath')
    if (typeof service === 'function') {
      const resolved = service()
      if (typeof resolved === 'string' && resolved.trim() !== '') home = resolved
    } else if (typeof service === 'string' && service.trim() !== '') {
      home = service
    }
  } catch {
    home = undefined
  }
  if (typeof home !== 'string' || home.trim() === '') home = process.env.DSH_HOME
  if (typeof home !== 'string' || home.trim() === '') home = join(homedir(), '.dsh')
  if (home === '~') home = homedir()
  else if (home.startsWith('~/') || home.startsWith('~\\')) home = join(homedir(), home.slice(2))
  return resolve(home)
}

/**
 * Default graph path under the DSH home's `state` category. The app-boot
 * `dshPath` helper owns category routing; `dshHomePath` and the env/OS
 * fallbacks serve minimal contexts.
 */
export function defaultLineagePath(ctx) {
  const home = resolveDshHome(ctx)
  try {
    const service = ctx?.get?.('dshPath')
    if (typeof service === 'function') {
      const file = service({ category: 'state', dshHome: home }, 'plain-session-id', 'fork-lineage.json')
      if (typeof file === 'string' && file.trim() !== '') return file
    }
  } catch {
    /* a minimal context without dshPath falls back to the state category under the resolved home */
  }
  return join(home, 'state', 'plain-session-id', 'fork-lineage.json')
}

/**
 * Load the local `child -> immediate source` graph. A missing, malformed, or
 * future-version file yields an empty graph; the next successful fork rewrites
 * it. The graph is plugin-owned state, separate from every Session log.
 */
export function readLineage(file) {
  try {
    if (typeof file !== 'string' || file === '' || !existsSync(file)) return new Map()
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (parsed === null || typeof parsed !== 'object' || parsed.version !== LINEAGE_VERSION
      || parsed.edges === null || typeof parsed.edges !== 'object' || Array.isArray(parsed.edges)) {
      return new Map()
    }
    const graph = new Map()
    for (const [child, parent] of Object.entries(parsed.edges)) {
      if (typeof child === 'string' && child !== '' && typeof parent === 'string' && parent !== '') {
        graph.set(child, parent)
      }
    }
    return graph
  } catch {
    return new Map()
  }
}

/**
 * The shared graph for one lineage file. Every re-apply of this module reuses
 * the same Map, and the current file is merged into it, so a re-apply cannot
 * start from a stale snapshot and overwrite an edge an older generation is
 * still writing. The newest in-memory edge wins over the file.
 */
function lineageGraphFor(file) {
  let graph = LINEAGE_GRAPHS.get(file)
  if (graph === undefined) {
    graph = new Map()
    LINEAGE_GRAPHS.set(file, graph)
  }
  for (const [child, parent] of readLineage(file)) {
    if (!graph.has(child)) graph.set(child, parent)
  }
  return graph
}

/**
 * Whether a failed `rename` is one of the platform refusals to replace an
 * existing destination that the direct-write fallback can handle. Any other
 * error (missing permission, read-only mount, I/O failure) must keep the old
 * file intact instead of truncating it.
 */
export function isReplaceFallback(error) {
  const code = error !== null && typeof error === 'object' ? error.code : undefined
  return code === 'EEXIST' || code === 'EPERM' || code === 'EBUSY'
}

/**
 * Persist the graph atomically. A failure is reported to the caller but never
 * thrown into a model request or a fork. The Windows fallback keeps the bytes
 * when replacing an existing destination is refused.
 */
export async function writeLineage(file, graph) {
  if (typeof file !== 'string' || file === '' || !(graph instanceof Map)) return false
  let temp
  try {
    await mkdir(dirname(file), { recursive: true, mode: 0o700 })
    temp = `${file}.${process.pid}.${randomUUID()}.tmp`
    const text = `${JSON.stringify({ version: LINEAGE_VERSION, edges: Object.fromEntries(graph) }, null, 2)}\n`
    await writeFile(temp, text, { mode: 0o600 })
    try {
      await rename(temp, file)
    } catch (error) {
      // Only a replacement refusal gets the direct overwrite; anything else
      // propagates to the outer catch, which removes the temp file and leaves
      // the previous graph on disk untouched.
      if (!isReplaceFallback(error)) throw error
      await writeFile(file, text, { mode: 0o600 })
      try { await unlink(temp) } catch { /* the temporary file is best-effort */ }
    }
    return true
  } catch {
    if (typeof temp === 'string') {
      try { await unlink(temp) } catch { /* the temporary file is best-effort */ }
    }
    return false
  }
}

/**
 * Follow the immediate-parent graph from `id` to its last mapped ancestor.
 * The graph stores stored DSH SessionIds; seeded-root resolution is the
 * caller's job, so a fork of a seeded child still resolves to its provider
 * root. A cycle stops at the last visited id so corrupt data cannot hang.
 */
export function lineageParentOf(graph, id) {
  if (!(graph instanceof Map) || typeof id !== 'string' || id === '') return undefined
  let current = id
  let moved = false
  const visited = new Set([id])
  for (let depth = 0; depth < MAX_LINEAGE_DEPTH; depth += 1) {
    const next = graph.get(current)
    if (typeof next !== 'string' || next === '' || next === current || visited.has(next)) break
    moved = true
    current = next
    visited.add(next)
  }
  return moved ? current : undefined
}

/**
 * Walk both parent kinds to the provider-facing lineage root: a recorded fork
 * edge first, then a fork source encoded in the session header, then a seeded
 * subagent's `parentSession`, alternating until none moves. A single pass of
 * each is not enough: a fork of a seeded child whose direct parent is itself a
 * recorded fork must keep walking after the seeded hop. Every hop is bounded
 * and a shared `visited` set makes a corrupt mixed cycle stop at the last
 * reached id. Undefined when the start has no lineage at all, so callers keep
 * the session's own id.
 */
export function lineageRootFor(sessions, graph, id) {
  if (typeof id !== 'string' || id === '') return undefined
  let current = id
  let moved = false
  const visited = new Set([id])
  for (let depth = 0; depth < MAX_LINEAGE_DEPTH; depth += 1) {
    const next = lineageParentOf(graph, current)
      ?? headerForkParent(sessions, current)
      ?? seededRootFor(sessions, current)
    if (next === undefined || next === current || visited.has(next)) break
    moved = true
    visited.add(next)
    current = next
  }
  return moved ? current : undefined
}

/**
 * Walk fork lineage only: recorded graph edges plus fork children whose
 * header records their source (`origin` side/rewind or a seeded ordinary
 * fork). Seeded subagent parents are not followed here, so
 * `share-fork-lineage` stays independent from `share-seeded-root`. Undefined
 * when the start has no fork lineage, so callers keep the session's own id.
 */
export function forkLineageRootFor(sessions, graph, id) {
  if (typeof id !== 'string' || id === '') return undefined
  let current = id
  let moved = false
  const visited = new Set([id])
  for (let depth = 0; depth < MAX_LINEAGE_DEPTH; depth += 1) {
    const next = lineageParentOf(graph, current) ?? headerForkParent(sessions, current)
    if (next === undefined || next === current || visited.has(next)) break
    moved = true
    visited.add(next)
    current = next
  }
  return moved ? current : undefined
}

/** Whether the id is a fork child mapped by the graph or by its own header. */
function isMappedFork(sessions, graph, id) {
  if (graph instanceof Map && graph.has(id)) return true
  return headerForkParent(sessions, id) !== undefined
}

/**
 * Wrap one Session controller's `fork` so every child records its immediate
 * source before the call resolves. The in-memory graph is authoritative for
 * the next provider request; `persist` is best-effort. A failed write never
 * fails the fork. A child whose header already records its source (a side
 * conversation) needs no graph edge and does not touch the file. Re-applying
 * retargets the existing wrapper.
 */
export function installForkLineage(controller, graph, persist, sessions) {
  if (controller === null || (typeof controller !== 'object' && typeof controller !== 'function')) {
    return () => {}
  }
  const existing = controller[FORK_PATCH]
  if (existing !== undefined) {
    // A re-apply (HMR or config change) retargets the live wrapper. The
    // generation token makes every older cleanup inert: the last install owns
    // the only cleanup that may restore the original method.
    const token = Symbol('plain-session-id/fork-lineage-generation')
    existing.graph = graph
    existing.persist = persist
    existing.sessions = sessions
    existing.token = token
    return () => {
      if (existing.token !== token) return
      existing.restore?.()
    }
  }
  const original = controller.fork
  if (typeof original !== 'function') return () => {}
  const ownDescriptor = Object.getOwnPropertyDescriptor(controller, 'fork')
  const state = {
    graph,
    persist,
    sessions,
    token: Symbol('plain-session-id/fork-lineage-generation'),
  }
  const fork = async function fork(request) {
    const result = await original.call(this, request)
    try {
      const child = result !== null && typeof result === 'object' ? result.sessionId : undefined
      const source = request !== null && typeof request === 'object' ? request.sessionId : undefined
      if (typeof child === 'string' && child !== '' && typeof source === 'string' && source !== '') {
        const childHeader = headerOf(state.sessions, child)
        const headerCovers = childHeader !== undefined
          && isForkHeader(childHeader)
          && childHeader.parentSession === source
        if (!headerCovers) {
          state.graph.set(child, source)
          // An intermediate side/rewind/ordinary fork is only resolvable from
          // its live header. Record that visible ancestry now, while it is
          // live, so a later ordinary fork does not lose its lineage when the
          // intermediate fork is no longer in memory.
          let current = source
          const seen = new Set([child, source])
          for (let depth = 0; depth < MAX_LINEAGE_DEPTH; depth += 1) {
            if (state.graph.has(current)) break
            const parent = headerForkParent(state.sessions, current)
            if (parent === undefined || parent === current || seen.has(parent)) break
            state.graph.set(current, parent)
            seen.add(current)
            current = parent
          }
          if (typeof state.persist === 'function') await state.persist()
        }
      }
    } catch {
      /* lineage is best-effort; the fork result stands */
    }
    return result
  }
  const restore = () => {
    try {
      // A Cordis traceable service proxy wraps every function-valued property
      // in a fresh method proxy on access, so `controller.fork !== fork` is
      // always true there. Read the own descriptor instead: it names the
      // wrapper this install actually defined (or undefined when a later
      // owner replaced it), and it is what an own-property restore must see.
      const descriptor = Object.getOwnPropertyDescriptor(controller, 'fork')
      if (descriptor?.value !== fork) {
        // Another plugin replaced the wrapper. Drop this state so a later
        // install wraps the replacement instead of retargeting a wrapper that
        // is no longer in the call path.
        try { delete controller[FORK_PATCH] } catch { /* a sealed controller keeps its state */ }
        return
      }
      // Restore the exact own descriptor when the method was an own property;
      // otherwise delete the wrapper so the prototype method is visible again.
      if (ownDescriptor !== undefined) Object.defineProperty(controller, 'fork', ownDescriptor)
      else delete controller.fork
      delete controller[FORK_PATCH]
    } catch {
      /* an unrestorable wrapper is inert without this module */
    }
  }
  state.restore = restore
  try {
    Object.defineProperty(controller, FORK_PATCH, { value: state, configurable: true })
    // `Object.defineProperty`, not assignment: the controller may be a Cordis
    // traceable proxy, and this defines the own wrapper on its service target.
    Object.defineProperty(controller, 'fork', { value: fork, configurable: true, writable: true })
  } catch {
    try { delete controller[FORK_PATCH] } catch { /* a sealed controller cannot be wrapped */ }
    return () => {}
  }
  const token = state.token
  return () => {
    if (state.token !== token) return
    restore()
  }
}

/**
 * Copy the call options with a prefix-free `sessionId`. Any failure returns the
 * original object so a malformed request never fails because of this plugin.
 * The optional `resolveRoot` maps the id (for a fork lineage or a seeded
 * subagent, to its root) before the prefix is removed; an absent or empty
 * result keeps the own id. `purpose` lets auxiliary calls opt out of the fork
 * lineage without changing the legacy seeded-root behavior.
 */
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

/** Tag a session-title call on the pi-ai adapter's request-header waterfall. */
function tagTitlePurpose(request, headers, next) {
  const prepared = next()
  try {
    if (request !== null && typeof request === 'object' && request.purpose === 'session-title'
      && prepared !== null && typeof prepared === 'object' && typeof prepared.set === 'function') {
      prepared.set(PURPOSE_HEADER, 'session-title')
    }
  } catch {
    /* a frozen header bag stays untagged; the proxy falls back to prompt text */
  }
  return prepared
}

/** Whether this provider route must keep the stored id for in-process consumers. */
function isExcludedProvider(state, provider) {
  return typeof provider === 'string' && state.excluded.has(provider)
}

/** Wrap one `PreparedAdapterCall` so its stream entry point sees the bare id. */
function wrapPrepared(prepared, state) {
  if (prepared === null || typeof prepared !== 'object' || typeof prepared.stream !== 'function') return prepared
  return {
    // DSH's PreparedAdapterCall interface is exactly `model` + `stream`.
    // Read `model` explicitly: a class instance may expose it through a
    // prototype getter that an object spread would drop.
    model: prepared.model,
    stream: (options) => isExcludedProvider(state, options?.provider)
      ? prepared.stream(options)
      : prepared.stream(rewriteOptions(options, state.prefixes, state.resolveRoot)),
  }
}

/**
 * Wrap one adapter instance's `prepareCall` dispatch and return its
 * generation-scoped disposer. Undefined when the adapter refuses the wrapper.
 * DSH 0.3 dispatches every model call through `adapter.prepareCall` and the
 * returned `PreparedAdapterCall.stream`, so the bare adapter `stream` method
 * stays untouched. A re-apply shares one wrapper and retargets it; the
 * generation token makes every older cleanup inert, so an overlapping old
 * instance cannot restore the original over a newer one.
 */
function patchAdapter(adapter, prefixes, resolveRoot, excluded) {
  if (adapter === null || (typeof adapter !== 'object' && typeof adapter !== 'function')) return undefined
  const existing = adapter[PATCH]
  if (existing !== undefined) {
    // A config change re-applies the plugin; keep one wrapper and retarget it.
    existing.prefixes = prefixes
    existing.resolveRoot = resolveRoot
    existing.excluded = excluded
    existing.active = true
    const token = Symbol('plain-session-id/adapter-generation')
    existing.token = token
    return () => {
      if (existing.token !== token) return
      existing.restore?.()
    }
  }
  const state = {
    prefixes,
    resolveRoot,
    excluded,
    active: true,
    token: Symbol('plain-session-id/adapter-generation'),
    restore: undefined,
  }
  const hadPrepare = Object.prototype.hasOwnProperty.call(adapter, 'prepareCall')
  const originalPrepare = typeof adapter.prepareCall === 'function' ? adapter.prepareCall : undefined
  if (originalPrepare === undefined) return undefined
  const ownDescriptor = hadPrepare ? Object.getOwnPropertyDescriptor(adapter, 'prepareCall') : undefined
  const prepareCall = function prepareCall(provider, model, signal) {
    const pending = originalPrepare.call(this, provider, model, signal)
    if (!state.active || isExcludedProvider(state, provider)) return pending
    if (pending !== null && typeof pending === 'object' && typeof pending.then === 'function') {
      return pending.then((prepared) => wrapPrepared(prepared, state))
    }
    return wrapPrepared(pending, state)
  }
  try {
    Object.defineProperty(adapter, PATCH, { value: state, configurable: true })
    adapter.prepareCall = prepareCall
  } catch {
    try {
      delete adapter[PATCH]
      if (hadPrepare) adapter.prepareCall = originalPrepare
      else delete adapter.prepareCall
    } catch {
      /* a sealed adapter cannot be wrapped at all */
    }
    return undefined
  }
  state.restore = () => {
    try {
      // A later plugin may have wrapped or replaced our prepareCall. Only the
      // install whose wrapper is still the current own method may restore it;
      // otherwise keep the foreign wrapper and make our old closure inert.
      const descriptor = Object.getOwnPropertyDescriptor(adapter, 'prepareCall')
      if (descriptor?.value !== prepareCall) {
        state.active = false
        try { delete adapter[PATCH] } catch { /* a sealed adapter keeps its marker */ }
        return
      }
      state.active = false
      if (ownDescriptor !== undefined) Object.defineProperty(adapter, 'prepareCall', ownDescriptor)
      else delete adapter.prepareCall
      delete adapter[PATCH]
    } catch {
      /* an adapter that cannot be restored keeps its wrapper; it is inert without this module */
    }
  }
  const token = state.token
  return () => {
    if (state.token !== token) return
    state.restore()
  }
}

/** Every adapter currently registered on the runtime, in registration order. */
function registeredAdapters(llm) {
  const adapters = []
  const seen = new Set()
  const add = (adapter) => {
    if (adapter === null || typeof adapter !== 'object' || seen.has(adapter)) return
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

/** Resolve the configured graph path, falling back to the DSH home. */
function configuredLineagePath(ctx, config) {
  const raw = config !== null && typeof config === 'object' ? config['fork-lineage-path'] : undefined
  if (typeof raw === 'string' && raw.trim() !== '') return raw.trim()
  return defaultLineagePath(ctx)
}

export function apply(ctx, config) {
  const prefixes = resolvePrefixes(config)
  const shareSeededRoot = resolveShareSeededRoot(config)
  const shareForkLineage = resolveShareForkLineage(config)
  // Off keeps the historical path: no session lookups and no resolver call.
  const seeded = (target) => shareSeededRoot ? rootSessionId(ctx.sessions, target) : target
  const excludedProviders = resolveExcludedProviders(config)
  const lineageFile = shareForkLineage ? configuredLineagePath(ctx, config) : undefined
  // Re-applies share one in-memory graph per file, so a fresh config cannot
  // load a stale snapshot over edges another generation is still writing.
  const graph = shareForkLineage ? lineageGraphFor(lineageFile) : undefined
  let persistLineage
  if (shareForkLineage) {
    // Writes are serialized per path and merge the file into the live graph at
    // write time, so concurrent forks and overlapping generations cannot
    // commit in reverse order or drop an edge recorded since the last apply.
    // The fork awaits the chain before resolving; a write failure only warns.
    persistLineage = () => {
      const previous = WRITE_QUEUES.get(lineageFile) ?? Promise.resolve()
      const next = previous
        .then(() => {
          for (const [child, parent] of readLineage(lineageFile)) {
            if (!graph.has(child)) graph.set(child, parent)
          }
          return writeLineage(lineageFile, new Map(graph))
        })
        .then((written) => {
          if (written) return
          try {
            ctx.logger?.warn(`plain-session-id: failed to write fork lineage to ${lineageFile}`)
          } catch {
            /* a logger that is absent or throws cannot fail the fork */
          }
        })
        .catch(() => {
          /* writeLineage reports failure; never reject the fork */
        })
      WRITE_QUEUES.set(lineageFile, next)
      // Drop the settled tail so repeated forks do not grow the queue map.
      const settle = () => {
        if (WRITE_QUEUES.get(lineageFile) === next) WRITE_QUEUES.delete(lineageFile)
      }
      next.then(settle, settle)
      return next
    }
  }
  // A mapped fork reuses its lineage's provider id for ordinary turns. An
  // auxiliary call with a purpose uses the fork's own id instead, so a title
  // or token-count request cannot pollute the lineage's cache entry. An
  // unmapped seeded child keeps the legacy seeded-root behavior.
  const resolveRoot = shareSeededRoot || shareForkLineage
    ? (id, purpose) => {
        if (!shareForkLineage) return seeded(id)
        if (!shareSeededRoot) {
          if (purpose !== undefined) return id
          return forkLineageRootFor(ctx.sessions, graph, id) ?? id
        }
        if (purpose !== undefined) {
          if (isMappedFork(ctx.sessions, graph, id)) return id
          return seeded(id)
        }
        const root = lineageRootFor(ctx.sessions, graph, id)
        return root === undefined ? seeded(id) : root
      }
    : undefined

  if (shareForkLineage) {
    const install = (scope) => installForkLineage(
      scope?.sessionController ?? scope?.get?.('sessionController'),
      graph,
      persistLineage,
      ctx.sessions,
    )
    if (typeof ctx.inject === 'function') {
      ctx.inject(['sessionController'], (scope) => {
        const restore = install(scope)
        if (typeof scope.effect === 'function') {
          scope.effect(() => restore, 'plain-session-id: fork lineage')
        }
      })
    } else {
      // Minimal contexts (and a few tests) expose the service directly rather
      // than through Cordis injection; install when it is already present.
      install(ctx)
    }
  }

  const patched = new Map()
  const patchAll = () => {
    try {
      for (const adapter of registeredAdapters(ctx.llm)) {
        // Keep one wrapper and one generation per adapter while this apply is
        // live. A later apply starts with an empty map and retargets the
        // shared wrapper; re-patching per request would rotate the token and
        // could make this generation's cleanup inert.
        if (patched.has(adapter) && adapter[PATCH] !== undefined) continue
        const dispose = patchAdapter(adapter, prefixes, resolveRoot, excludedProviders)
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
  // The title helper is an auxiliary call, not a conversation turn; tag it so
  // the proxy recognizes it from the transport instead of the prompt prefix.
  ctx.on('llm-pi-ai/request-headers', tagTitlePurpose, { global: true })
}
