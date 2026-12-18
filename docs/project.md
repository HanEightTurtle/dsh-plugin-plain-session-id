# Project-level description

## Purpose

`dsh-plugin-plain-session-id` is a DeepSeek Harness (DSH) plugin that removes a leading prefix from the session id each LLM adapter receives, so provider affinity headers and `prompt_cache_key` carry one prefix-free id.

- The default-on `share-seeded-root` mode points a seeded subagent child's provider-facing id at its lineage root.
- The default-on `share-fork-lineage` mode points each conversation fork child's provider-facing id at its lineage: side and rewind headers carry their source directly, and the plugin records ordinary `sessionController.fork` children's immediate source in a local graph.

The plugin has no UI of its own. It does not change the stored, displayed or resumed session id, and it does not modify Session logs.

## Current state and host baseline

- Package version: `0.4.2` (`package.json`); runtime code exports no version.
- DSH baseline: `engines.dsh` is `^0.3.0-rc.3` (DSH 0.3.x starting at `0.3.0-rc.3`); verified on `0.3.0-rc.3`. DSH `0.2.x` is no longer supported. The runtime code uses no `@deepseek-ai/dsh*` peer imports; the Node.js requirement follows the running DSH (`^24.22.3 || >=26.13.1` at `0.3.0-rc.3`).
- Optional companion relation: it is the DSH-side companion of `cpa-plugins-custom-header`; either side works without the other. Installing this bundle keeps the id bare on the wire instead of only at the CPA rewrite point.
- Published on npm with tag-triggered CI (`publish.yml`, trusted publishing / OIDC, provenance); no npm token in the repository or Actions secrets.

## Scope and constraints

### Behavior

- Rewrite applies to every LLM provider route except those listed in `exclude-providers`; only a leading matching prefix is removed, and an empty remainder keeps the original value. Prefix matching is case-insensitive; an empty list falls back to defaults.
- Default prefixes `session-`, `session_`, `sess-`, `sess_` match the prefixes the CPA custom-header plugin recognizes.
- The session id DSH stores, displays and resumes is unchanged; only the adapter-visible value is rewritten. The rewrite happens on the `prepareCall`-returned adapter stream in DSH `0.3` so the adapter's own `stream` method stays untouched and `llm/stream`, request logs, billing and session title still see the original request object.
- `share-seeded-root` and `share-fork-lineage` are independent, both default `true`; only a literal `false` turns either off.
- For a mapped fork, auxiliary calls with a `purpose` (for example `session-title`) use the fork's own id so they cannot pollute the lineage cache entry; the `llm-pi-ai/request-headers` waterfall tags title calls with `x-dsh-request-purpose: session-title` for the CPA companion.
- A route in `exclude-providers` keeps its stored id for in-process request extensions. The official DeepSeek adapter uses the same id value for its `x-deepseek-harness-session-id` header and extensions; excluding that route keeps `dsh_session_log` and session-based features usable at the cost of not sharing its cache lineage.
- Known trade-offs: every fork of one lineage shares one `prompt_cache_key`, so concurrent branches and side tabs compete for the same provider cache entry; the CPA custom-header plugin synthesizes `thread_id` from the same value, so forked turns can appear in the main conversation's provider thread. This is the price of sharing the cache key.

### Data and safety

- Only local plugin state is the fork-lineage graph JSON (`fork-lineage.json`), default `$DSH_HOME/state/plain-session-id/fork-lineage.json` through the Host's `dshPath('state', ...)` helper, directory `0700`/file `0600`, 2-space indent with trailing newline, atomic write. It stores immediate edges for forks whose header does not already record the source and never copies prompts, credentials or Session logs.
- Never commit real `$DSH_HOME` state, credentials or profile files. Tests use `mkdtemp` isolated directories and do not touch real state.
- The graph file is local state; deleting it while the process runs does not stop reuse until the next start or path change. Missing/disabled state only stops graph-backed cache reuse (header-encoded forks still resolve); conversations still work.

### Repository and documentation conventions

- `docs/` records only current landed behavior and knowledge; entry and level rules are in [docs/README.md](README.md). Lower levels link to upper constraints instead of repeating them.
- Temporary scripts, probes and drafts go in the ignored `temp/<session ID or title>/`; builds, tests and runtime do not depend on `temp/`.
- Local profile details and cross-project maintenance belong in `AGENTS.md` and `.local/`, both ignored by Git.
- Changing code, defaults, lineage semantics or release metadata updates the owning documentation level and regression tests.

## Flows and issue bucket

Project flows are split into the main flow (trunk), special cases (branches) and an issue bucket. The main flow covers the vast majority of changes; a special case states its trigger, the added/removed/replaced steps relative to the main flow, where it rejoins the main flow and how it is verified; anything neither covers goes to the issue bucket for periodic agent review.

### Main flow

1. **Change and verify.** Confirm the owning documentation level and affected adapter/session seams. Update `test/plain-session-id.test.mjs` alongside the change. Run `npm test` (`node --test test/*.mjs`); all tests are offline and use `mkdtemp` directories. Restart DSH after module changes so the linked profile loads the new generation.
2. **Version and publish.** Bump `package.json` version, update README release notes, commit/push `main`, create an annotated tag `vX.Y.Z` and push branch + tag. CI publishes through npm trusted publishing (OIDC, provenance) after verifying tag/package agreement. Tag/package disagreement fails the workflow; a published version cannot be re-tagged.
3. **Problem handling.** Existing flows handle known failures by their module rules. Anything neither the main flow nor a special case explains: preserve the graph file and reproduction steps, record a de-identified entry in the issue bucket without retrying uncertain mutations, and fix the owning level plus regression tests before closing the entry.

### Special cases

| Trigger | Steps relative to the main flow | Rejoin and verification |
| --- | --- | --- |
| `exclude-providers` route (for example official DeepSeek) | Skip the adapter rewrite on that route so its stored id stays visible to in-process request extensions; the route keeps its prefixed id on the wire | Return to the main request path; verify with `test/plain-session-id.test.mjs` exclusion cases |
| Missing graph file, moved DSH home or disabled plugin | A running process keeps its in-memory graph until next start or path change; header-encoded side/rewind forks still resolve from the session header; after start the graph is recreated on first ordinary fork; an unmapped ordinary fork falls back to its own id without failing the fork | Return to the main flow; verify with `test/plain-session-id.test.mjs` graph persistence/cleanup/header cases |
| Cold seeded subagent ancestor or cycle | The seeded walk answers through live sessions, falls back to the child's own id when a required seeded ancestor is not live, and stops at the last visited id on a cycle; ordinary forks still work without loading the source | Return to the main request path; verify with `test/plain-session-id.test.mjs` ancestor/cycle cases |
| Ordinary fork of a header-encoded fork | While recording the ordinary child's direct edge, also record the source's live header-encoded ancestry edges not yet in the graph, so a later cold intermediate side/rewind fork keeps the lineage; if the source is already cold, its header is unavailable and the gap remains until the source loads or the graph has the edge | Return to the main request path; verify with `test/plain-session-id.test.mjs` cold intermediate ancestor case |
| Foreign adapter `prepareCall` wrapper | On cleanup restore only the exact wrapper this install owns; if another plugin replaced it, keep the foreign wrapper, make this module's old wrapper inert, and drop the ownership marker so a later install wraps the replacement; prepared calls explicitly preserve `model` beside `stream` | Return to the main flow; verify with `test/plain-session-id.test.mjs` class-instance prepared-call and foreign-wrapper cases |
| Auxiliary call with `purpose` on a mapped fork | Use the fork's own id instead of the lineage id so title/auxiliary calls do not pollute the lineage cache entry; apply the same purpose tag for the CPA companion | Return to the main request path; verify with `test/plain-session-id.test.mjs` title-purpose cases |
| Concurrent forks or re-applies sharing a graph file | Serialized per-path writes merge the file at write time; an older generation cannot commit a stale snapshot over a newer edge; cleanup only removes the exact wrapper it installed | Return to the main flow; verify with `test/plain-session-id.test.mjs` cleanup/HMR and merge cases |

### Issue bucket and review

The issue bucket records unknown scenarios outside the main flow and known special cases, plus items awaiting a decision because evidence is missing. The machine issue bucket is `.local/issues.md`, ignored by Git.

1. Merge duplicates; record first/last date, known occurrence count, impact, de-identified evidence, status, next review date and conclusion. Mark unknown counts as unknown and never double-count one event.
2. Before a write-capable maintenance task starts, check the review date per `AGENTS.md`; review all open items on the first maintenance after 7 days since the last review, and earlier when the same issue recurs or affects usability. Read-only tasks only report findings and do not edit records or widen authorization.
3. Answer both questions below for each open item and record the trade-off. Fix reproducible common defects in the main flow; add a special case with a clear trigger and regression tests; keep observing with the next evidence to collect when evidence is insufficient; record the closure basis when resolved or no longer applicable.
4. Update the review date and conclusion after a full review; never mark unreviewed items handled. There is no background scheduled job.

### The two questions

Maintain every main-flow step, special case and issue-bucket item by asking the same two questions:

1. If the exception did not happen this time, what did the ordinary user pay extra for it?
2. Would this work still be timely if done only after signs appear?

If the extra cost and timing trade-off cannot be stated, do not add the step or branch; keep observing or record it in the issue bucket.

## Repository layout

| Path | Content |
| --- | --- |
| `index.js` | Complete plugin: exports, config resolution, prefix stripping, adapter rewrite, fork graph, seeded walk, auxiliary-call handling |
| `test/plain-session-id.test.mjs` | Offline unit tests |
| `cordis.patch.yml`, `locale/*.json`, `icon.svg`, `assets/icon-180.png` | Bundle patch, metadata and icons |
| `docs/` | Current state and knowledge docs, entry in [docs/README.md](README.md) |
| `temp/`, `AGENTS.md`, `.local/` | Ignored temporary work, local maintenance and issue bucket |
