# Code-level implementation and invariants

## Source map

| Area in [index.js](../../index.js) | Entry points |
| --- | --- |
| Setup and configuration | `name`, `inject`, `apply`, `resolvePrefixes`, `resolveShareSeededRoot`, `resolveShareForkLineage` |
| Adapter dispatch and purpose tag | `registeredAdapters`, `patchAdapter`, `wrapPrepared`, `rewriteOptions`, `stripPrefix`, `tagPurpose` |
| Lineage resolution | `lineageRootFor`, `headerParent`, `lookupSession`, `seededRootFor`, `rootSessionId`, `forkLineageRootFor` |
| Fork recording and storage | `installForkLineage`, `configuredLineagePath`, `defaultLineagePath`, `readLineage`, `writeLineage` |
| DeepSeek extension bridge | `installExtensionBridge`, `bridgeRequest`, `addPurposeHeader` |

## Invariants

- `wrapOwnMethod` owns the install/restore logic for adapter `prepareCall`, controller `fork`, and the two DeepSeek extension methods. Markers are `Symbol.for` values; a re-apply restores the previous wrapper only when the current own descriptor still names it and installs a fresh wrapper. Cleanup restores the saved descriptor (or deletes the own property to expose a prototype method) only when its wrapper is still current; otherwise it deactivates its closure and leaves a foreign wrapper in place. No generation tokens are needed because a new apply owns a fresh wrapper.
- `wrapPrepared` creates a wrapper with the prepared object's prototype and own descriptors, then overrides only `stream`. It runs `rewriteOptions` once per stream call and scopes the stored-session mapping with `AsyncLocalStorage`, only when the id changed.
- `lineageRootFor` follows a graph edge before reading a session, then a header parent with `isSeeded !== false`. Header parents include seeded subagents (`origin: 'subagent'`, `share-seeded-root`) and all non-subagent headers (`share-fork-lineage`), including side, rewind and historical ordinary forks. It uses a visited set for cycles and stops at a known parent even when that session is not live.
- `readLineage` ignores the `version` value while requiring an `edges` object, so older and newer files remain usable on a best-effort basis. `writeLineage` uses a temporary file and rename with no direct-overwrite fallback.
- `apply` queues persistence per apply and reads the file before each write to merge missing edges. Fork recording updates memory before starting persistence.
- The DeepSeek extension bridge uses the current stream's rewritten id to decide whether a request identity should see the stored session id. Nested calls with a different rewritten id keep their own identity.
- The default graph path calls `ctx.get('dshPath')({ category: 'state' }, 'plain-session-id', 'fork-lineage.json')` and falls back to `$DSH_HOME` or `~/.dsh` only when no helper is available.

## Diagnostic warnings

`warningReporter` attempts `ctx.logger.warn` once per fixed code per `apply`. Examples: `plain-session-id: lineage-read-invalid`. Only fixed codes are emitted, never ids, paths, error text or request data. A missing or throwing logger does not affect fallback.

| Code | Trigger |
| --- | --- |
| `session-lookup-failed` | live session lookup threw |
| `lineage-read-failed` | file read failed other than `ENOENT` |
| `lineage-read-invalid` | JSON parse failed, invalid schema, or malformed entries were skipped |
| `lineage-write-failed` | writer returned false or queued persistence failed |
| `fork-record-failed` | the post-fork recording step threw |

## Tests and checks

The [offline suite](../../test/plain-session-id.test.mjs) covers:

- adapter dispatch and fork hook: repeated prefix stripping, config normalization, prepared fields and prototype getters, async and inherited prepared calls, late registration, foreign wrappers, overlapping re-application and cleanup;
- lineage resolution: seeded chains, fresh non-seeded subagents, side/rewind/historical fork headers, graph edges, alternating relations, cold known parents, cycles, ordinary and auxiliary purpose equivalence;
- DeepSeek extension bridge: stored-id mapping for prepare/headers, purpose tagging, cleanup;
- persistence: graph round trips, version tolerance, malformed input, atomic write failure, background fork persistence, header-covered children, rejected forks, missing controller and traceable proxies;
- diagnostics: fixed codes, deduplication and a throwing logger.

See the [project verification and release branches](../project.md#special-cases) for checks outside the suite.
