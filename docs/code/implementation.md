# Code-level implementation and invariants

## Source map

| Location | Responsibility |
| --- | --- |
| `index.js` | Plugin exports (`name`, `inject`), constants (`DEFAULT_PREFIXES`, `PURPOSE_HEADER`, `PATCH`/`FORK_PATCH` symbols, `LINEAGE_VERSION`, `MAX_LINEAGE_DEPTH`, `WRITE_QUEUES`, `LINEAGE_GRAPHS`), config helpers (`resolvePrefixes`, `stripPrefix`, `resolveShareSeededRoot`, `resolveShareForkLineage`), fork-lineage option/path resolution through `dshPath`, graph read/write, adapter `prepareCall` and prepared-stream wrappers, `llm/adapters-updated` pickup, `sessionController.fork` wrapper, header and seeded ancestor walk, purpose/request-headers tag, cleanup/retarget logic |
| `test/plain-session-id.test.mjs` | Offline unit tests using `mkdtemp` directories |
| `cordis.patch.yml`, `locale/*.json`, `icon.svg`, `assets/icon-180.png`, `package.json` | Bundle patch, metadata, icons and manifest |

## Invariants

- Only a leading matching prefix is removed; empty remainder keeps the original value. Prefix matching is case-insensitive; empty configured list falls back to defaults.
- The stored/displayed/resumed DSH session id is never modified; only the adapter-visible `sessionId` is rewritten once per request through the `prepareCall`-returned prepared stream.
- `llm/stream`, request logs, billing and session title always see the original request object; adapters are wrapped through their own `prepareCall` dispatch, and the adapter's own `stream` method stays untouched. The prepared-call wrapper returns `{ model: prepared.model, stream }` so class-instance getters survive; cleanup restores only the exact `prepareCall` wrapper it owns, keeps a foreign wrapper, makes its old wrapper inert and drops its marker so the replacement can be wrapped later. New adapters are patched from `llm/adapters-updated`.
- `exclude-providers` always keeps the stored id and skips lineage resolution for that route.
- Auxiliary calls with a `purpose` on a mapped fork use the fork's own id; seeded-root fallback applies to non-fork auxiliary calls. The `x-dsh-request-purpose: session-title` tag is hop-local and stripped before upstream by the companion.
- `share-seeded-root` and `share-fork-lineage` are independent and default on unless a literal `false`.
- Header-encoded fork children (`isSeeded` with `origin` side/rewind/ordinary and `parentSession`) resolve through their header; fresh non-seeded subagents do not. An ordinary fork also records the source's live header-encoded ancestry edges not yet in the graph, so a later cold intermediate fork keeps the lineage. Seeded walk alternates recorded fork edges, header fork parents and seeded `header.parentSession` through live sessions; stops at the last usable id when an ancestor is not live or on a cycle; a direct non-seeded parent keeps its own id.
- Graph writes are serialized per path, merged at write time and atomic (directory 700/file 600, 2-space indent + trailing newline, schema version 1); rejected forks record nothing; write failures never fail a fork.
- The default graph path uses the Host's `dshPath({ category: 'state', dshHome }, ...)` helper (with env/OS fallbacks in minimal contexts).
- `sessionController.fork` cleanup only removes the exact installed wrapper (Symbol + generation token); a missing `sessionController` skips the hook without disabling adapter rewrite; re-applies share one graph per file and retarget when options change; a child whose header already records the source skips the graph write, while an ordinary fork captures the source's live header-encoded ancestry before its serialized write.
- No credentials, prompts or session log content are stored or logged.

## Tests and checks

- `npm test` runs `node --test test/*.mjs` offline; tests use `mkdtemp` temp directories and do not touch real state.
- `test/plain-session-id.test.mjs` covers prefix stripping/case/empty-list fallback, exclusion routes, single rewrite, seeded/fork lineage resolution, auxiliary-call purpose, missing/non-live ancestors, cycles, graph persistence/merge/cleanup, missing `sessionController` and option changes.
- Version changes update `package.json` and README; tag-triggered CI verifies tag/package agreement before publishing via npm trusted publishing.
