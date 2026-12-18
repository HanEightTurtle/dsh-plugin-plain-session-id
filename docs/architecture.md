# Architecture-level description

## Plugin and DSH boundary

The bundle has a Host half only; it registers no UI. It:

- wraps each registered adapter's `prepareCall` dispatch to rewrite only the adapter-visible `sessionId` on its prepared stream, leaving the adapter's own `stream` method untouched;
- listens to `llm/adapters-updated` to patch adapters registered after the plugin loads;
- reads `header.isSeeded` and `header.parentSession` to resolve header-encoded fork and seeded-subagent lineage;
- wraps `sessionController.fork` when available to record ordinary fork lineage in a local graph file, skipping children whose header already records the source;
- adds an `llm-pi-ai/request-headers` purpose tag for session-title calls so the CPA companion can classify them without reading prompts.

DSH still owns sessions, the stored/displayed/resumed id, provider adapters, model selection, request logs, billing and session title. The plugin never changes stored Session ids or Session logs.

## Rewrite pipeline

1. **Config resolution.** `prefixes` normalize to a non-empty list (defaults when absent/empty); `share-seeded-root`/`share-fork-lineage` are on unless a literal `false`; `exclude-providers` lists routes that keep their stored id.
2. **Adapter wrapper.** For each registered adapter, the plugin wraps `prepareCall` dispatch and the returned prepared stream, explicitly preserving the prepared call's `model` field (including a prototype getter). For every non-excluded route it computes the provider-facing id: mapped fork lineage when fork sharing applies, otherwise seeded-root lineage, otherwise the stripped stored id. Cleanup only restores its own `prepareCall` method and keeps a foreign wrapper, making the old closure inert.
3. **Stripping and single rewrite.** Only a leading prefix is stripped; an empty remainder keeps the original. DSH `0.3` dispatches through `prepareCall`'s prepared stream, so the adapter's own `stream` method needs no wrapper and a request is rewritten once. `llm/stream`, request logs, billing and title keep seeing the original request object.
4. **Auxiliary calls.** Calls with a `purpose` (for example `session-title`) of a mapped fork use the fork's own id; non-fork auxiliary calls keep seeded-root behavior. The `x-dsh-request-purpose: session-title` hop-local tag is added on `llm-pi-ai/request-headers` and removed before upstream by the companion/CPA side.
5. **Seeded-root and header walk.** With `share-seeded-root` on, walk recorded fork edges, header-encoded fork parents, and seeded `header.parentSession` through live sessions, alternating until none moves; stop at the last usable id when a seeded ancestor is not live, and stop on a cycle. Direct non-seeded parents keep their own id.
6. **Fork lineage.** With `share-fork-lineage` on, header-encoded side/rewind/ordinary forks resolve from their session header directly. `sessionController.fork` is wrapped for children whose header cannot carry the source: record the direct source plus any live header-encoded ancestry of the source in memory and await a serialized atomic file write before resolving; a rejected fork records nothing, and a header-covered child skips the write. Re-applies share one in-memory graph per file and merge the file at write time; cleanup compares the controller's own `fork` descriptor with the installed wrapper because a traceable proxy returns a fresh method proxy on each read; a generation token makes older cleanups inert so HMR cannot restore the original over a newer wrapper. Missing `sessionController` (for example headless) skips the hook without disabling adapter rewrite.

## Component responsibilities

| Component | Location | Responsibility |
| --- | --- | --- |
| Config/prefix helpers | `index.js` | `resolvePrefixes`, `stripPrefix`, `resolveShareSeededRoot`, fork-lineage option resolution |
| Adapter rewrite | `index.js` | Per-adapter `prepareCall`/prepared-stream wrapping with explicit `model` preservation, ownership-checked cleanup, `llm/adapters-updated` pickup, id resolution, exclusion handling |
| Fork lineage graph | `index.js` | In-memory per-file graph cache, serialized atomic writes, edge validation, missing/corrupt handling |
| Controller fork hook | `index.js` | Wrapper install/retarget/cleanup, generation token, ordinary fork recording with live header-encoded ancestry capture, header-covered skip |
| Seeded / header walk / auxiliary calls | `index.js` | Header and graph ancestor walk, cycle stop, purpose handling |
| Request-headers tag | `index.js` | `llm-pi-ai/request-headers` waterfall purpose tag |

## Data ownership and boundaries

- Only plugin-owned state is the fork-lineage graph file at a resolved path (default `$DSH_HOME/state/plain-session-id/fork-lineage.json` through `dshPath('state', ...)`); it contains immediate source edges only, written atomically with `0700` directory/`0600` file and 2-space indentation + trailing newline.
- The graph is local plugin state, not Session data; deleting it while running does not stop reuse until next start or path change. A write failure never fails the fork.
- No credentials, prompts or Session content are stored or logged; the plugin uses host services `llm` and `sessions`.

## Failure behavior and design choices

- Excluded routes keep stored ids by design to preserve in-process request extensions (official DeepSeek adapter's session log and package-inventory extensions).
- Missing/corrupt graph or missing parent Session degrades to the best available ancestor/own id instead of failing requests; cycles stop at the last visited id.
- Header-encoded forks (side, rewind, historical ordinary) need no graph edge; the graph exists for ordinary forks whose header omits the source, so a missing graph degrades those to their own id while header-encoded forks still resolve.
- An ordinary fork records header-encoded ancestry only while those ancestors are live at fork time; a cold source cannot expose its header through `ctx.sessions.get`.
- Sharing one lineage `prompt_cache_key` intentionally trades provider cache eviction/thread attribution for cache reuse; the README documents the caveats.
- The plugin rewrites once per request and preserves the original request object for observability.
