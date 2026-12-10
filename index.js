/**
 * plain-session-id: send the provider the bare session id.
 *
 * DSH mints session ids such as `session-<uuid>`. Model adapters forward that
 * value to providers as session-affinity headers and, on OpenAI-compatible
 * Responses endpoints, as the body `prompt_cache_key`. This plugin removes a
 * leading prefix from the value each adapter receives, so every one of those
 * places carries the same prefix-free id.
 *
 * The seam has no request hook that may rewrite the frozen call options, so the
 * plugin wraps the registered adapter's `prepareCall` dispatch instead: the
 * `llm/stream` waterfall (session title, billing, request logs) still observes
 * the original request object, and only the adapter sees the replaced value.
 *
 * The default-on `share-seeded-root` mode additionally points a seeded subagent
 * child's provider-facing id at its topmost ancestor, so a soft-forked child
 * reuses the parent's prompt-cache lineage. DSH's stored id is never changed.
 */

const DEFAULT_PREFIXES = ['session-', 'session_', 'sess-', 'sess_']

/**
 * Hop-local tag for an auxiliary call. The CPA custom-header plugin reads it to
 * classify a session-title request without inspecting prompt text, and strips
 * it before the upstream request, so it never leaves the DSH-to-proxy hop.
 */
const PURPOSE_HEADER = 'x-dsh-request-purpose'

/** Identify an adapter this module already wrapped, across HMR generations. */
const PATCH = Symbol.for('dsh-plugin-plain-session-id/patch')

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

/**
 * Copy the call options with a prefix-free `sessionId`. Any failure returns the
 * original object so a malformed request never fails because of this plugin.
 * The optional `resolveRoot` maps the id (for a seeded subagent, to its root)
 * before the prefix is removed; an absent or empty result keeps the own id.
 */
export function rewriteOptions(options, prefixes, resolveRoot) {
  try {
    if (options === null || typeof options !== 'object') return options
    const current = options.sessionId
    if (current === undefined || current === null) return options
    const text = String(current)
    let chosen = text
    if (typeof resolveRoot === 'function') {
      const root = resolveRoot(text)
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

/** Wrap one `PreparedAdapterCall` so its stream entry point sees the bare id. */
function wrapPrepared(prepared, state) {
  if (prepared === null || typeof prepared !== 'object' || typeof prepared.stream !== 'function') return prepared
  return {
    ...prepared,
    stream: (options) => prepared.stream(rewriteOptions(options, state.prefixes, state.resolveRoot)),
  }
}

/** Wrap one adapter instance in place. Returns false when the adapter refuses it. */
function patchAdapter(adapter, prefixes, resolveRoot, patched) {
  if (adapter === null || (typeof adapter !== 'object' && typeof adapter !== 'function')) return false
  const existing = adapter[PATCH]
  if (existing !== undefined) {
    // A config change re-applies the plugin; keep one wrapper and retarget it.
    existing.prefixes = prefixes
    existing.resolveRoot = resolveRoot
    patched.add(adapter)
    return true
  }
  const state = { prefixes, resolveRoot, restore: undefined }
  const hadPrepare = Object.prototype.hasOwnProperty.call(adapter, 'prepareCall')
  const hadStream = Object.prototype.hasOwnProperty.call(adapter, 'stream')
  const originalPrepare = typeof adapter.prepareCall === 'function' ? adapter.prepareCall : undefined
  const originalStream = typeof adapter.stream === 'function' ? adapter.stream : undefined
  const prepareCall = function prepareCall(provider, model, signal) {
    const pending = originalPrepare.call(this, provider, model, signal)
    if (pending !== null && typeof pending === 'object' && typeof pending.then === 'function') {
      return pending.then((prepared) => wrapPrepared(prepared, state))
    }
    return wrapPrepared(pending, state)
  }
  const stream = function stream(options) {
    return originalStream.call(this, rewriteOptions(options, state.prefixes, state.resolveRoot))
  }
  try {
    Object.defineProperty(adapter, PATCH, { value: state, configurable: true })
    if (originalPrepare !== undefined) adapter.prepareCall = prepareCall
    if (originalStream !== undefined) adapter.stream = stream
  } catch {
    try {
      delete adapter[PATCH]
      if (originalPrepare !== undefined) {
        if (hadPrepare) adapter.prepareCall = originalPrepare
        else delete adapter.prepareCall
      }
      if (originalStream !== undefined) {
        if (hadStream) adapter.stream = originalStream
        else delete adapter.stream
      }
    } catch {
      /* a sealed adapter cannot be wrapped at all */
    }
    return false
  }
  state.restore = () => {
    try {
      if (originalPrepare !== undefined) {
        if (hadPrepare) adapter.prepareCall = originalPrepare
        else delete adapter.prepareCall
      }
      if (originalStream !== undefined) {
        if (hadStream) adapter.stream = originalStream
        else delete adapter.stream
      }
      delete adapter[PATCH]
    } catch {
      /* an adapter that cannot be restored keeps its wrapper; it is inert without this module */
    }
  }
  patched.add(adapter)
  return true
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
  if (adapters.length === 0) {
    try {
      const map = llm.adapters
      if (map instanceof Map) for (const registration of map.values()) add(registration?.adapter)
    } catch {
      /* the private registry is only a fallback for runtimes without registration() */
    }
  }
  return adapters
}

export function apply(ctx, config) {
  const prefixes = resolvePrefixes(config)
  // Off keeps the historical path: no session lookups and no resolver call.
  const resolveRoot = resolveShareSeededRoot(config) ? (id) => rootSessionId(ctx.sessions, id) : undefined
  const patched = new Set()
  const patchAll = () => {
    try {
      for (const adapter of registeredAdapters(ctx.llm)) patchAdapter(adapter, prefixes, resolveRoot, patched)
    } catch {
      /* never let adapter discovery break a model call */
    }
  }
  ctx.effect(() => {
    patchAll()
    return () => {
      for (const adapter of patched) {
        try {
          adapter[PATCH]?.restore?.()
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
  ctx.on(
    'llm/stream',
    (_options, next) => {
      // Late registration or a swapped adapter must be wrapped before dispatch.
      patchAll()
      return next()
    },
    { global: true, prepend: true },
  )
}
