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
 */

const DEFAULT_PREFIXES = ['session-', 'session_', 'sess-', 'sess_']

/** Identify an adapter this module already wrapped, across HMR generations. */
const PATCH = Symbol.for('dsh-plugin-plain-session-id/patch')

export const name = 'plain-session-id'

export const inject = ['llm']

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
 * Copy the call options with a prefix-free `sessionId`. Any failure returns the
 * original object so a malformed request never fails because of this plugin.
 */
export function rewriteOptions(options, prefixes) {
  try {
    if (options === null || typeof options !== 'object') return options
    const current = options.sessionId
    if (current === undefined || current === null) return options
    const text = String(current)
    const bare = stripPrefix(text, prefixes)
    if (bare === text) return options
    return { ...options, sessionId: bare }
  } catch {
    return options
  }
}

/** Wrap one `PreparedAdapterCall` so its stream entry point sees the bare id. */
function wrapPrepared(prepared, state) {
  if (prepared === null || typeof prepared !== 'object' || typeof prepared.stream !== 'function') return prepared
  return {
    ...prepared,
    stream: (options) => prepared.stream(rewriteOptions(options, state.prefixes)),
  }
}

/** Wrap one adapter instance in place. Returns false when the adapter refuses it. */
function patchAdapter(adapter, prefixes, patched) {
  if (adapter === null || (typeof adapter !== 'object' && typeof adapter !== 'function')) return false
  const existing = adapter[PATCH]
  if (existing !== undefined) {
    // A config change re-applies the plugin; keep one wrapper and retarget it.
    existing.prefixes = prefixes
    patched.add(adapter)
    return true
  }
  const state = { prefixes, restore: undefined }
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
    return originalStream.call(this, rewriteOptions(options, state.prefixes))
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
  const patched = new Set()
  const patchAll = () => {
    try {
      for (const adapter of registeredAdapters(ctx.llm)) patchAdapter(adapter, prefixes, patched)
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
