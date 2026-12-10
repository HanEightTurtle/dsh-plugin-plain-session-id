# Plain session id

DSH mints session ids such as `session-<uuid>`. Model adapters pass that value to
providers: an OpenAI-style Responses adapter sends it as the `session-id` and
`x-client-request-id` headers and as the body `prompt_cache_key`. This bundle
removes a leading prefix from the value each adapter receives, so every place
carries the same prefix-free id.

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
next request in each session uses the bare id. No restart is needed, and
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
still the child's own id, and the plugin persists nothing.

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

## Configuration

```yaml
prefixes: [session-, session_, sess-, sess_]
share-seeded-root: true
```

Only a prefix that matches the start of the value is removed, and an empty
remainder keeps the original value. The list is case-insensitive; an empty list
falls back to the defaults. The default list matches the prefixes the CPA
custom-header plugin recognizes.

`share-seeded-root` defaults to `true`; a literal `false` gives every session
its own provider id. See
[Reuse the parent's cache for seeded subagents](#reuse-the-parents-cache-for-seeded-subagents).

## Development

```sh
node --test test/*.mjs
```

For local iteration, install the working directory into a profile with a
`link:<absolute path>` dependency; restart DSH after module changes so the new
JavaScript generation loads.

## Implementation

The plugin wraps each registered adapter's `prepareCall` dispatch and rewrites
`sessionId` only for the adapter. The `llm/stream` waterfall, request logs,
billing, and session title keep seeing the original request object. The
`llm-pi-ai/request-headers` waterfall adds the `x-dsh-request-purpose:
session-title` tag to title calls, so the CPA companion can classify them without
reading prompt text. When `share-seeded-root` is on, the rewrite walks
`header.parentSession` through `ctx.sessions.get` up a chain of seeded forks;
when the direct parent is not seeded its own id is used, when the child or a
seeded ancestor is not live the child keeps its own id, and a parent cycle stops
at the last visited id. Wrappers are retargeted when the prefix list or the
option changes and removed when the bundle is disabled.
