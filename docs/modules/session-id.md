# Session-id rewrite

## Responsibility

This module defines how the provider-facing session id is chosen: prefix stripping, provider route exclusions, seeded-root sharing, fork-lineage sharing and auxiliary-call handling. The fork-lineage graph storage and controller hook details are in [Lineage graph](lineage-graph.md).

## Configuration and resolution order

- `prefixes` (default `session-`, `session_`, `sess-`, `sess_`): normalized to a non-empty case-insensitive list; an absent or empty list falls back to defaults. Only a leading matching prefix is removed; an empty remainder keeps the original value.
- `share-seeded-root` (default `true`): only a literal `false` disables it.
- `share-fork-lineage` (default `true`, independent of seeded-root): only a literal `false` disables it; set both `false` to keep every session on its own provider id.
- `exclude-providers` (default empty): route ids that keep their stored session id; every other route is rewritten. Use it for providers whose in-process request extensions look the id up by `sessionId`.
- Full field table with examples: see [README.md 的 Configuration](../../README.md#configuration).

## Resolution order

1. **Excluded provider** → keep stored id, no rewrite.
2. **Fork-lineage sharing active and the session is a mapped fork** (a recorded graph edge or a header-encoded fork source):
   - ordinary call → lineage id (prefix-free id of the fork lineage, walking recorded fork edges, header-encoded fork parents and seeded parents);
   - auxiliary call with `purpose` (for example `session-title`) → the fork's own prefix-free id, so it cannot pollute the lineage cache entry.
3. **Not a mapped fork (or fork-lineage off)**:
   - seeded-root sharing active and the session descends from a seeded parent → topmost usable seeded ancestor id;
   - cycle stops at the last visited id; a non-live seeded ancestor makes the seeded walk fall back to the own id;
   - otherwise the session's own prefix-free id.
4. **No matching prefix** → original stored value unchanged.

## Adapter rewrite mechanics

- The plugin wraps each registered adapter's `prepareCall` dispatch and its returned prepared stream, explicitly preserving the prepared call's `model` field (including a prototype getter) alongside `stream`; the adapter's own `stream` method stays untouched, and new adapters are picked up from `llm/adapters-updated`. Cleanup restores only the `prepareCall` wrapper this install owns; a foreign wrapper is kept and this module's old wrapper becomes inert. The `llm/stream` waterfall, request logs, billing and session title still receive the original request object.
- With `share-fork-lineage` on, side and rewind headers (`isSeeded` with `origin: 'side'` or `'rewind'` and `parentSession`) resolve directly, and the `sessionController.fork` wrapper records ordinary fork children whose header does not encode the source before resolving, also storing the source's live header-encoded ancestry edges not yet in the graph; a rejected fork records nothing, and a header-covered child skips the write. Wrappers are retargeted when the prefix list or options change and removed when the bundle is disabled.
- With `share-seeded-root` on, the rewrite walks the recorded fork graph, header-encoded fork parents and seeded `header.parentSession` through `ctx.sessions.get` until none moves; with fork-lineage off only the seeded walk runs.
- The plugin adds `x-dsh-request-purpose: session-title` on the `llm-pi-ai/request-headers` waterfall for title calls; the CPA custom-header plugin reads the tag for classification and strips it before upstream, so it never leaves the DSH-to-proxy hop.

## Consequences and caveats

- Changing the value starts a new prompt-cache key on the provider side for the session in flight, so that session's cache is rebuilt once; later requests are stable.
- Every fork of one lineage shares one `prompt_cache_key`; concurrent branches, the main conversation and side tabs compete for the same provider cache entry, and some providers keep one entry and evict others.
- The CPA custom-header plugin synthesizes `thread_id` from the same value, so forked turns can appear in the main conversation's provider thread.
- A route in `exclude-providers` keeps its stored id; this sacrifices cache-lineage reuse on that route to preserve in-process extensions such as `dsh_session_log`.

## Verification

- `test/plain-session-id.test.mjs` covers prefix stripping, case-insensitivity, empty list fallback, exclusion routes, single rewrite, async/class-instance prepared calls, foreign adapter wrapper preservation, seeded/fork lineage resolution, cold intermediate header ancestry, auxiliary-call purpose, missing/live ancestors, cycles, graph persistence and cleanup/HMR behavior.
- Changing resolution rules or defaults updates this file, [README.md](../../README.md) and tests.
