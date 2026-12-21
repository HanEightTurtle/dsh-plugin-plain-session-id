# Session-id rewrite

## Responsibility

This module chooses the provider-facing id in the [rewrite pipeline](../architecture.md#rewrite-pipeline). [Lineage graph](lineage-graph.md) describes where recorded fork edges come from.

## Configuration and resolution order

See [Configuration](../../README.md#configuration) for defaults and switch semantics. Prefixes may be a list or comma-separated string; entries drop non-strings and blank values, trim whitespace and lowercase in list order. Matching prefixes are removed repeatedly while a non-empty remainder remains.

## Resolution order

1. **Choose the id.** Start with the session's own id. When either sharing option is on, walk all enabled relations until no parent moves:
   - a recorded fork edge (when `share-fork-lineage` is on);
   - else a live header `parentSession` with `isSeeded !== false`: for `origin: 'subagent'` when `share-seeded-root` is on; for every other origin (side, rewind, historical ordinary fork) when `share-fork-lineage` is on.
2. **Stop at the furthest known ancestor.** A known parent id from a live header or graph edge is used even when that parent is not live; the walk stops there. Cycles stop at the last visited id.
3. **Strip repeatedly, after selection.** Remove matching configured leading prefixes until none remains, ignoring case. Otherwise keep the **chosen** id, not necessarily the stored one. For example a side session `child` of `parent` sends `parent` with fork sharing, even though neither id has a prefix.

Ordinary and auxiliary (`purpose`) calls use the same resolution order. A missing `sessionId` needs no work.

## Rewrite rules

- Only the adapter-facing `sessionId` changes. `llm/stream`, request logs, billing, title and stored sessions keep the original values.
- Prepared adapter calls keep their prototype and all fields; only `stream` is wrapped. A re-apply replaces the previous wrapper with a fresh one; cleanup restores the exact own descriptor this install defined and leaves a foreign replacement in place.
- The optional DeepSeek extension bridge substitutes the stored session id when a request identity matches the rewritten id from the current adapter stream's async-local context. This keeps `dsh_session_log`, package inventory and header providers working without excluding routes.
- On `llm-pi-ai/request-headers` the plugin sets `x-dsh-request-purpose` to any declared `purpose` string. The DeepSeek extension bridge adds the same header to its returned headers. The CPA companion reads the tag and strips it before forwarding upstream.

## Consequences and caveats

- Changing the value starts a new prompt-cache key on the provider side for the session in flight, so that session's cache is rebuilt once; later requests are stable.
- When forks share one `prompt_cache_key`, concurrent branches, the main conversation and side tabs compete for the same provider cache entry, and some providers keep one entry and evict others.
- The CPA custom-header plugin synthesizes `thread_id` from the same value, so forked turns can appear in the main conversation's provider thread.
- Auxiliary calls now share the lineage id too, matching ordinary calls; a title or token-count request can therefore use the lineage's provider cache entry.

## Verification

See [regression coverage](../code/implementation.md#tests-and-checks) and the [project verification flow](../project.md#main-flow).
