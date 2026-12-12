# Plain session id

DSH mints session ids such as `session-<uuid>`. Model adapters pass that value to
providers: an OpenAI-style Responses adapter sends it as the `session-id` and
`x-client-request-id` headers and as the body `prompt_cache_key`. This bundle
removes a leading prefix from the value each adapter receives, so every place
carries the same prefix-free id.

The default-on `share-fork-lineage` mode extends the same reuse to every
`ctx.sessions.fork` child: the plugin records each child's immediate source in
a local graph and points the child's provider-facing id at its lineage. This
makes the native **Branch into a new conversation** action reuse the parent's
prompt-cache lineage; the plugin has no UI of its own.

The plugin applies to every LLM provider. It is the optional DSH-side companion
of [CLIProxyAPI Custom Header](https://github.com/HanEightTurtle/cpa-plugins-custom-header):
that CPA plugin already strips the same prefixes and normalizes the result when
it synthesizes Codex identity, so this bundle is not required for it to work.
Installing this bundle keeps the id bare on the wire instead of only at the CPA
rewrite point, so the provider sees a native value in both the session headers
and `prompt_cache_key`. Either side can be used without the other.

## Install

From **Plugins → Add plugin** in DSH, or with `plugin_manager`'s
`install_bundle`, install a Git spec pinned to a full commit:

```text
github:HanEightTurtle/dsh-plugin-plain-session-id#<40-character-commit>
```

The pin matters: DSH records a Git bundle's origin only from a spec pinned to a
full commit, and that is what its update operation compares against. A branch or
tag installs but cannot be updated in place. Use the Plugins page or
`install_bundle` rather than `dsh plugin add` alone — the latter only forwards to
pnpm and does not select the bundle in the profile.

To update, uninstall the bundle and add it again with the new pinned commit, or
call `plugin_manager`'s `updateBundle` with the same repository pinned to the new
commit.

The package is not published on npm. To publish it, remove `"private": true`
first; a registry install then supports version listing and the Plugins page's
update flow.

## Use

Enable **Plain session id** in **Plugins**. It applies to every LLM provider; the
next request in each session uses its bare id, or its lineage's id when
`share-seeded-root` or `share-fork-lineage` applies. No restart is needed, and
disabling the bundle restores the prefixed value for later requests.

## What changes

- The value the provider sees in session-affinity headers and in
  `prompt_cache_key` loses its leading `session-` (configurable) prefix.
- The session id DSH stores, displays, and resumes is unchanged.
- Changing the value starts a new prompt-cache key on the provider side for the
  session in flight, so that session's cache is rebuilt once. Later requests are
  stable again.
- With `share-seeded-root` on (the default), a seeded subagent child sends its
  lineage id (the topmost root of a seeded chain, or the direct parent when that
  parent is not seeded); every other session keeps its own id.
- With `share-fork-lineage` on (the default), every `ctx.sessions.fork` child
  records its immediate source and sends the prefix-free id of its lineage.
  The graph is local plugin state; no Session log is modified.
- Auxiliary calls with a `purpose` (for example `session-title`) of a mapped
  fork use the fork's own id, so they cannot pollute the lineage's cache entry.
  An unmapped session keeps the legacy seeded-root behavior.
- A `session-title` call carries `x-dsh-request-purpose: session-title`; the CPA
  companion uses it to treat the title helper as an auxiliary call instead of a
  full turn. That tag stays on the DSH-to-proxy hop: the CPA plugin strips it
  before the upstream request.

## Reuse the parent's cache for seeded subagents

By default a seeded subagent child shares its lineage's provider key, so a
soft-forked child reuses the parent's prompt-cache lineage instead of starting a
new one even though its first request replays the parent's completed-turn prefix.
The rewrite applies whenever the session header says `origin: 'subagent'` and
`isSeeded: true`. A chain of seeded forks resolves to the topmost root; when the
direct parent is not itself seeded, the parent's own id is the right lineage.
Set `share-seeded-root: false` to give every session its own provider id again.

```yaml
share-seeded-root: true
```

With the option on, a seeded child's session-affinity headers and
`prompt_cache_key` carry the prefix-free lineage id (the root of a seeded chain,
or the direct parent when that parent is not seeded), so the provider can reuse
the parent's cached prefix. The session id DSH stores, displays, and resumes is
still the child's own id, and the seeded-root walk keeps no state of its own
(the fork-lineage graph is separate and controlled by `share-fork-lineage`).

A cache hit additionally requires:

- the parent to have a completed turn — the soft fork seeds from that prefix;
- the child's first request to use the same model, reasoning effort, tool set,
  and account as the parent's cached request;
- the provider prompt-cache entry to still be within its TTL.

Caveats:

- All concurrent seeded children of one lineage share one `prompt_cache_key`;
  their diverging suffixes compete for the same entry.
- The CPA custom-header plugin synthesizes `thread_id` from this same value, so
  with the option on `thread_id` becomes the lineage id as well.
- Every seeded ancestor in the chain must be loadable from the live session
  store (`ctx.sessions.get`). If the child or a seeded ancestor is not loaded,
  the child falls back to its own id; load or resume the parent first when a hit
  matters.

## Reuse the parent's cache for every fork

`share-fork-lineage` (default `true`) applies to every `sessionController.fork`
call, including the native **Branch into a new conversation** action, a
programmatic fork, and a fork a client plugin opens in a sidebar. The plugin
wraps the Session controller's `fork` dispatch and records:

```text
childSessionId -> immediate sourceSessionId
```

It stores only the direct edge, not a resolved final owner. The adapter resolver
walks the graph to the last mapped ancestor and then runs the existing seeded-root
resolution, so a fork of a seeded subagent still resolves to that subagent's
provider root. The graph is a plugin-owned file, not a Session event.

- Default path: `$DSH_HOME/storages/plain-session-id/fork-lineage.json`.
- Override with `fork-lineage-path` (absolute path recommended).
- Memory is updated before the fork resolves; the write is a serialized,
  atomic replace. A failed write only warns, and the fork still succeeds.
- A missing graph, a disabled option, or a removed plugin falls back to the old
  behavior. There is no cold start: the in-memory graph answers the next request.
- The plugin assumes one active Host per DSH home for this graph. Multiple Hosts
  would each hold their own in-memory copy; v0.3 does not add cross-process
  merging or file watching.

A cache hit still requires the usual conditions: the same model, reasoning
effort, tool set, system prompt, workspace, and upstream account, plus a live
provider cache entry. The fork's seed ends at a completed-turn boundary; a
native branch passes that boundary explicitly. Do not copy the source's current
model selection over the child: the seed carries the `request/header` for the
boundary, and a current selection may belong to a later, unrelated turn. Verify
the child's first request route when branching from an older turn.

Caveats:

- Every fork of one lineage shares one `prompt_cache_key`. Concurrent branches,
  the main conversation, and any side tabs with the same lineage compete for the
  same provider cache entry; some providers keep one entry and evict others.
- The CPA custom-header plugin synthesizes `thread_id` from the same value, so
  forked turns can appear in the main conversation's provider thread. This is
  the price of sharing the cache key.
- If the graph file is deleted, moved to another DSH home, or the plugin is
  disabled, an ordinary fork falls back to its own id. Cache reuse stops; the
  conversation still works.
- A fork whose source is a cold seeded subagent can resolve only to the
  subagent's own id when its seeded ancestors are not live. Ordinary forks of a
  normal session are unaffected because the graph answers without loading the
  source.

## Configuration

```yaml
prefixes: [session-, session_, sess-, sess_]
share-seeded-root: true
share-fork-lineage: true
# fork-lineage-path: /absolute/path/to/fork-lineage.json
```

Only a prefix that matches the start of the value is removed, and an empty
remainder keeps the original value. The list is case-insensitive; an empty list
falls back to the defaults. The default list matches the prefixes the CPA
custom-header plugin recognizes.

`share-seeded-root` defaults to `true`; a literal `false` gives every session
its own provider id. See
[Reuse the parent's cache for seeded subagents](#reuse-the-parents-cache-for-seeded-subagents).

`share-fork-lineage` defaults to `true` and is independent of
`share-seeded-root`: turning seeded-root off does not turn fork lineage off, and
vice versa. Set both to `false` to keep every session on its own provider id.
See [Reuse the parent's cache for every fork](#reuse-the-parents-cache-for-every-fork).

## Development

The `0.3.1` release adds a raster storefront icon and a tighter package
description; runtime behavior is unchanged from `0.3.0`. It is tested in a
linked profile; restart DSH after module changes so the new JavaScript
generation loads.

```sh
node --test test/*.mjs
```

Quick manual check for the infrastructure: complete a turn in a normal session,
click **Branch into a new conversation**, then send one message in the child and
inspect the provider request log. The child's session-affinity headers and
`prompt_cache_key` should carry the parent's prefix-free id, while the child's
session title call should carry the child's own id. The native branch action is
the same `sessionController.fork` path a future sidebar UI would use; no sidebar
plugin is needed to exercise the cache lineage.

## Implementation

The plugin wraps each registered adapter's `prepareCall` dispatch and rewrites
`sessionId` only for the adapter. The `llm/stream` waterfall, request logs,
billing, and session title keep seeing the original request object. The
`llm-pi-ai/request-headers` waterfall adds the `x-dsh-request-purpose:
session-title` tag to title calls, so the CPA companion can classify them without
reading prompt text.

When `share-fork-lineage` is on, the plugin optionally injects
`sessionController` and wraps its `fork` method with a Symbol-marked wrapper. The
wrapper records the direct source in memory and awaits a serialized atomic write
before resolving; a rejected fork records nothing. Re-applying retargets the live
wrapper, and a generation token makes older cleanups inert so HMR cannot restore
the original method over a newer wrapper. A missing `sessionController` (for
example in a headless profile) skips the hook without disabling the adapter
rewrite.

When `share-seeded-root` is on, the rewrite walks `header.parentSession` through
`ctx.sessions.get` up a chain of seeded forks; when the direct parent is not
seeded its own id is used, when the child or a seeded ancestor is not live the
child keeps its own id, and a parent cycle stops at the last visited id. With
`share-fork-lineage` on, the graph walk runs first and the seeded-root walk runs
on its result, so both lineages compose. Auxiliary calls with a purpose skip the
graph walk for mapped sessions. Wrappers are retargeted when the prefix list or
an option changes and removed when the bundle is disabled.
