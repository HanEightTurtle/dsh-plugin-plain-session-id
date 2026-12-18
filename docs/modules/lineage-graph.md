# Fork-lineage graph and configuration

## Responsibility

This module covers the local fork-lineage graph file, its persistence/cleanup semantics, the controller fork hook lifecycle, and the complete configuration surface. The id resolution rules live in [Session-id rewrite](session-id.md).

## Graph file

- Default path `$DSH_HOME/state/plain-session-id/fork-lineage.json`, resolved through the Host's `dshPath('state', ...)` helper; configurable absolute `fork-lineage-path`. State file is local state, directory `0700`, file `0600`, JSON with 2-space indent + trailing newline.
- Schema version 1 (`LINEAGE_VERSION`), stores immediate fork edges only (child → direct source) for forks whose header does not already record the source, plus the source's live header-encoded ancestry edges when an ordinary fork is recorded. Maximum lineage walk depth is bounded defensively (`MAX_LINEAGE_DEPTH = 64`).
- Writes are serialized per path across re-applies and concurrent forks; an older generation cannot commit a stale snapshot over a newer edge. The file is merged at write time so another instance's edges are kept.
- A missing graph file or moved DSH home only stops lineage reuse after restart; a running process keeps its in-memory graph until the next start or path change. A failed write never fails the fork.
- Re-applies reuse one in-memory graph per file (`LINEAGE_GRAPHS`); the wrapper cleanup only removes the exact wrapper installed (Symbol-marked and generation-token guarded) so HMR cannot restore the original method over a newer wrapper.

## Fork hook lifecycle

- On apply with `share-fork-lineage` on, the plugin optionally injects `sessionController` and wraps its `fork` method. A missing `sessionController` (for example headless profile) skips the hook without disabling the adapter rewrite.
- DSH `0.3` records `parentSession` with `isSeeded` on side and rewind session headers, so those children resolve from the live session header; the wrapper skips the graph write when the child header already records the source. Ordinary forks do not carry that header source and are recorded together with any live header-encoded ancestry of the source, so a later cold intermediate fork keeps the lineage; a cold source's header is unavailable and leaves that gap.
- The wrapper records the direct source in memory and awaits the serialized atomic write before resolving; rejected forks record nothing.
- Cleanup compares the controller's own `fork` descriptor with the installed wrapper because a Cordis traceable proxy returns a fresh method proxy on every read. A generation token makes older cleanups inert.
- The wrapper is retargeted when the prefix list or `share-fork-lineage`/`fork-lineage-path` options change and removed when the bundle is disabled.

## Configuration reference

| Option | Default | Meaning |
| --- | --- | --- |
| `prefixes` | `['session-', 'session_', 'sess-', 'sess_']` | Prefixes stripped case-insensitively from the provider-facing id; empty list falls back to defaults |
| `share-seeded-root` | `true` | Seeded subagents reuse the lineage root id |
| `share-fork-lineage` | `true` | Every conversation fork child reuses its lineage id (header-encoded forks directly, ordinary forks through the graph) |
| `fork-lineage-path` | `$DSH_HOME/state/plain-session-id/fork-lineage.json` | Absolute path of the local lineage graph |
| `exclude-providers` | `[]` | Provider route ids that keep their stored id |

## Verification

- `test/plain-session-id.test.mjs` covers graph read/write, serialized merges, missing/corrupt file fallback, rejected fork, cold intermediate header ancestry, HMR cleanup/generation token, missing `sessionController`, option changes and configuration `exclude-providers`.
- Changing graph schema, persistence or options updates this file, [README.md](../../README.md) and tests.
