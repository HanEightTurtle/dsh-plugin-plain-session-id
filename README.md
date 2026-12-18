# Plain session id

DSH mints session ids such as `session-<uuid>`. Model adapters pass that value to
providers: an OpenAI-style Responses adapter sends it as the `session-id` and
`x-client-request-id` headers and as the body `prompt_cache_key`. This bundle
removes a leading prefix from the value each adapter receives, so every place
carries the same prefix-free id.

The default-on `share-fork-lineage` mode extends the same reuse to every
conversation fork. A side conversation or rewind child carries its source in
the session header; an ordinary fork is recorded by wrapping
`sessionController.fork` in a local graph, and both kinds point the child's
provider-facing id at their lineage. This covers the native **Branch into a new
conversation** action, a programmatic `sessionController.fork`, a side
conversation, and a fork a client plugin opens in a sidebar. The plugin has no
UI of its own.

The plugin applies to every LLM provider route except the ones listed in
`exclude-providers`. It is the optional DSH-side companion
of [CLIProxyAPI Custom Header](https://github.com/HanEightTurtle/cpa-plugins-custom-header):
that CPA plugin already strips the same prefixes and normalizes the result when
it synthesizes Codex identity, so this bundle is not required for it to work.
Installing this bundle keeps the id bare on the wire instead of only at the CPA
rewrite point, so the provider sees a native value in both the session headers
and `prompt_cache_key`. Either side can be used without the other.

## Documentation

Current state, architecture, module and code constraints are in [docs/README.md](docs/README.md); flow splitting, the issue bucket and the two questions are in [docs/project.md](docs/project.md#flows-and-issue-bucket). Local profile details and cross-project maintenance stay in the ignored `AGENTS.md` and `.local/`; session scripts and drafts go in the ignored `temp/<session ID or title>/`.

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

The same bundle is published on npm, so a registry install also gives the
Plugins page a version list to update from. It declares
`engines.dsh` `^0.3.0-rc.3` and is verified on `0.3.0-rc.3`; DSH `0.2.x` is no
longer supported from `0.4.0` (use `0.3.4` for the transitional `0.2.x` support).
The Node.js requirement follows the running DSH. Available versions:

```sh
npm view dsh-plugin-plain-session-id version
```

Release publishing runs in CI: pushing a `vX.Y.Z` tag triggers the `publish`
workflow, which fails if the tag and `package.json`'s `version` disagree and
otherwise publishes through npm's trusted publisher. No npm token is stored in
the repository or in Actions secrets.

## Use

Enable **Plain session id** in **Plugins**. It applies to every LLM provider
route except the ones listed in `exclude-providers`; the next request in each
session uses its bare id, or its lineage's id when `share-seeded-root` or
`share-fork-lineage` applies. No restart is needed, and
disabling the bundle restores the prefixed value for later requests.

## What changes

- The value the provider sees in session-affinity headers and in
  `prompt_cache_key` loses its leading `session-` (configurable) prefix.
- The session id DSH stores, displays, and resumes is unchanged.
- Changing the value starts a new prompt-cache key on the provider side for the
  session in flight, so that session's cache is rebuilt once. Later requests are
  stable again.
- With `share-seeded-root` on (the default), a seeded subagent child sends its
  lineage id, walking seeded parents and any recorded fork of those parents to
  the final root; every other session keeps its own id.
- With `share-fork-lineage` on (the default), every fork child sends the
  prefix-free id of its lineage. Header-encoded side/rewind forks read their
  source from the session header; ordinary forks record their immediate source
  and any live header-encoded intermediate fork ancestry in the local graph. No
  Session log is modified.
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
direct parent is not itself seeded, the parent's provider-facing id is the right
lineage (including any recorded fork of that parent).
Set `share-seeded-root: false` to stop seeded subagents from reusing a lineage
id. A fork recorded by `share-fork-lineage` still reuses its own lineage; set
that option to `false` as well to give every session its own provider id.

```yaml
share-seeded-root: true
```

With the option on, a seeded child's session-affinity headers and
`prompt_cache_key` carry the prefix-free lineage id (the final root of the
seeded chain, continuing through a recorded fork of the direct parent when one
exists), so the provider can reuse the parent's cached prefix. The session id
DSH stores, displays, and resumes is still the child's own id, and the
seeded-root walk keeps no state of its own (the fork-lineage graph is separate
and controlled by `share-fork-lineage`).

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

`share-fork-lineage` (default `true`) applies to every conversation fork,
including the native **Branch into a new conversation** action, a side
conversation, a rewind child, a programmatic fork, and a fork a client plugin
opens in a sidebar. DSH records `parentSession` with `isSeeded` on side and
rewind session headers, so those children resolve their lineage directly; the
plugin wraps the Session controller's `fork` dispatch and records ordinary
forks in the local graph as:

```text
childSessionId -> immediate sourceSessionId
```

It stores immediate edges only, not a resolved final owner. A child whose header
already records the source skips the write; an ordinary fork also records the
source's live header-encoded ancestry edges that are not already in the graph,
so the child keeps its lineage after an intermediate side or rewind fork is no
longer loaded. The adapter resolver alternates between recorded fork edges,
header-encoded fork parents, and seeded `parentSession` hops until none moves,
so a fork of a seeded subagent keeps walking through the subagent's parent when
that parent is itself a recorded fork. The graph is a plugin-owned file, not a
Session event.

- Default path: `$DSH_HOME/state/plain-session-id/fork-lineage.json`, resolved
  through the Host's `dshPath('state', ...)` helper.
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
- If the graph file is missing when DSH starts, moved to another DSH home, or
  the plugin is disabled, an ordinary fork falls back to its own id. A running
  process keeps its in-memory graph, so deleting the file alone does not stop
  reuse until the next start or path change. Cache reuse stops; the conversation
  still works.
- A fork whose source is a cold seeded subagent can resolve only to the
  subagent's own id when its seeded ancestors are not live. Ordinary forks of a
  normal session are unaffected because the graph answers without loading the
  source.
- An ordinary fork captures intermediate header-encoded ancestry only while
  those ancestors are live when the fork runs. If the source is already cold
  and its session header is not loaded, that parent link stays unknown until
  the source is loaded or the edge is present in the graph.

### Migrate the lineage graph from 0.4.0 or earlier

Versions up to `0.4.0` wrote the graph to
`$DSH_HOME/storages/plain-session-id/fork-lineage.json`. The current version
reads only `$DSH_HOME/state/plain-session-id/fork-lineage.json` and does not
migrate automatically. Side, rewind and seeded-subagent lineage come from
Session headers and are unaffected; only ordinary fork edges recorded in the
old graph lose reuse.

To keep those edges, stop DSH and run this once:

```sh
old="${DSH_HOME:-$HOME/.dsh}/storages/plain-session-id/fork-lineage.json"
new="${DSH_HOME:-$HOME/.dsh}/state/plain-session-id/fork-lineage.json"
[ -f "$old" ] && [ ! -e "$new" ] && mkdir -p -m 700 "$(dirname "$new")" \
  && cp "$old" "$new" && chmod 600 "$new"
```

If the new file already exists (an ordinary fork ran after upgrading), do not
overwrite it; merge the old `edges` into the new file's `edges` by hand instead.

## Configuration

```yaml
prefixes: [session-, session_, sess-, sess_]
share-seeded-root: true
share-fork-lineage: true
# fork-lineage-path: /absolute/path/to/fork-lineage.json
# exclude-providers: [deepseek]
```

Only a prefix that matches the start of the value is removed, and an empty
remainder keeps the original value. The list is case-insensitive; an empty list
falls back to the defaults. The default list matches the prefixes the CPA
custom-header plugin recognizes.

`exclude-providers` lists provider route ids that keep their stored session id;
every other route is rewritten. Use it for a provider whose in-process request
extensions look the session up by `sessionId`:

- The official DeepSeek adapter uses the same value for its
  `x-deepseek-harness-session-id` header and for `deepseekLlmApiExtensions`.
  While this bundle rewrites it, `dsh-session-log-deepseek` cannot load the
  Session, so `dsh_session_log` is omitted, and
  `dsh-plugin-package-inventory-deepseek` loses the Session's preset modules.
- Add that route (the id in your DSH model configuration, often `deepseek`) to
  keep those features; the route then keeps its prefixed id on the wire.

`share-seeded-root` defaults to `true`; a literal `false` stops seeded
subagents from reusing a lineage id (a fork recorded by `share-fork-lineage`
may still reuse its lineage). See
[Reuse the parent's cache for seeded subagents](#reuse-the-parents-cache-for-seeded-subagents).

`share-fork-lineage` defaults to `true` and is independent of
`share-seeded-root`: turning seeded-root off does not turn fork lineage off, and
vice versa. Set both to `false` to keep every session on its own provider id.
See [Reuse the parent's cache for every fork](#reuse-the-parents-cache-for-every-fork).

## Development

The `0.4.2` release keeps the prepared call's `model` metadata for class-based
adapters, preserves another plugin's adapter wrapper on cleanup while making the
old wrapper inert, records live header-encoded fork ancestry when an ordinary
fork is recorded so a cold intermediate fork keeps its lineage, and corrects the
manual title verification note for DSH's default `first-prompt` provider.

The `0.4.1` release adapts to DSH `0.3`'s `prepareCall`-returned prepared
streams (leaving the adapter's own `stream` method untouched), resolves side
and rewind fork lineage directly from live session headers while recording
only ordinary forks in the graph, and moves the default graph file to
`$DSH_HOME/state/plain-session-id/fork-lineage.json` (see the migration step
above for existing ordinary-fork edges).

The `0.4.0` release narrows `engines.dsh` to `^0.3.0-rc.3`, dropping DSH `0.2.x`
support; `0.3.4` was the transitional release that still accepted both `0.2.x`
and `0.3.x`. It has no runtime changes over `0.3.4`.

The `0.3.4` release declares `engines.dsh` `>=0.2.2-rc.5 <0.4.0`, covering DSH
`0.2.2-rc.5` and `0.3.0-rc.3` while keeping `0.3.x` prereleases eligible. It is
a transitional release that keeps DSH `0.2.x` support; later releases require
DSH `0.3.x`. It has no runtime changes over `0.3.3`, so a local linked profile
picks it up after a DSH restart.

The `0.3.3` release is the first one published by CI through npm's trusted
publisher, with a signed provenance attestation; it has no runtime changes over
`0.3.2`.

The `0.3.2` release fixes fork-lineage cleanup under Cordis's traceable service
proxies, alternates the fork and seeded lineage walk, keeps the graph across
re-applies, and adds `exclude-providers` for providers whose request extensions
need the stored session id. It also makes each request rewrite the id once and
narrows the atomic-write fallback. It is tested in a linked profile; restart DSH
after module changes so the new JavaScript generation loads.

```sh
node --test test/*.mjs
```

Quick manual check for the infrastructure: complete a turn in a normal session,
click **Branch into a new conversation**, then send one message in the child and
inspect the provider request log. The child's session-affinity headers and
`prompt_cache_key` should carry the parent's prefix-free id. DSH's default
`first-prompt` title provider skips seeded sessions, so a fork child does not
schedule an automatic session-title request; to verify that path, explicitly
refresh the child's title (for example `ctx.sessionTitle.refresh(session)`) or
switch the profile to the `all-prompts` title provider
(`@deepseek-ai/dsh-session-title-all-prompts-llm`), then confirm the title
request carries the child's own id. The native branch action is the same
`sessionController.fork` path a future sidebar UI would use; no sidebar plugin
is needed to exercise the cache lineage.

## Implementation

The plugin wraps each registered adapter's `prepareCall` dispatch and rewrites
`sessionId` only for the adapter's prepared stream. In DSH `0.3`, every model
call is dispatched through `prepareCall` and its returned
`PreparedAdapterCall.stream`, so the adapter's own `stream` method stays
untouched; new adapters are picked up from `llm/adapters-updated`. The
prepared-call wrapper explicitly keeps the interface's `model` field, so a
class instance exposing it through a prototype getter keeps its metadata, and
the cleanup compares the adapter's own `prepareCall` descriptor with the
wrapper it installed: a foreign wrapper is kept and the old wrapper becomes
inert instead of being overwritten. The
`llm/stream` waterfall, request logs, billing, and session title keep seeing the
original request object. A route in `exclude-providers` keeps its stored id.
The `llm-pi-ai/request-headers` waterfall adds the `x-dsh-request-purpose:
session-title` tag to title calls, so the CPA companion can classify them without
reading prompt text.

When `share-fork-lineage` is on, the plugin optionally injects
`sessionController` and wraps its `fork` method with a Symbol-marked wrapper. The
wrapper records an ordinary fork's direct source plus any live header-encoded
ancestry of that source in memory and awaits a serialized atomic write before
resolving; a rejected fork records nothing, and a child whose header already
records its source skips the write. Cleanup
compares the controller's own `fork` descriptor with the wrapper it installed,
because a Cordis traceable proxy returns a fresh method proxy on every read.
Re-applies share one in-memory graph per file and merge the file at write time,
so an older generation cannot commit a stale snapshot over a newer edge. A
generation token makes older cleanups inert so HMR cannot restore the original
method over a newer wrapper. A missing `sessionController` (for example in a
headless profile) skips the hook without disabling the adapter rewrite.

When `share-seeded-root` is on, the rewrite walks the recorded fork graph,
header-encoded fork parents, and seeded `header.parentSession` through
`ctx.sessions.get`, alternating the kinds until none moves; when the direct
parent is not seeded its own id is used, when a seeded ancestor is not live the
seeded walk falls back to the child's own id, and a cycle stops at the last visited id. With
`share-fork-lineage` off, only the seeded walk runs. Auxiliary calls with a
purpose use the fork's own id for a mapped fork and keep the seeded-root behavior
otherwise. Wrappers are retargeted when the prefix list or an option changes and
removed when the bundle is disabled.
