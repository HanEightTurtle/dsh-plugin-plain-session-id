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

The plugin applies to every LLM provider route. A bridge for the official
DeepSeek extension registry keeps in-process request extensions looking up the
stored session id while the wire carries the rewritten id. It is the optional
DSH-side companion
of [CLIProxyAPI Custom Header](https://github.com/HanEightTurtle/cpa-plugins-custom-header):
that CPA plugin already strips the same prefixes and normalizes the result when
it synthesizes Codex identity, so this bundle is not required for it to work.
Installing this bundle keeps the id bare on the wire instead of only at the CPA
rewrite point, so the provider sees a native value in both the session headers
and `prompt_cache_key`. Either side can be used without the other.

## Documentation

See the [documentation index](docs/README.md) for the current architecture,
module and code constraints. [Flows and debugging](docs/project.md#flows-and-debugging)
covers the main flow, special cases, log-based diagnosis and the two questions.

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
route; the next request in each session uses its bare id, or its lineage's id
when `share-seeded-root` or
`share-fork-lineage` applies. No restart is needed, and
disabling the bundle restores the prefixed value for later requests.

## What changes

- The plugin chooses the session or ancestor id first, then repeatedly strips
  matching leading prefixes until none remains. An id without a prefix can
  still change: a side conversation `child` of `parent` sends `parent` when
  fork sharing applies.
- The session id DSH stores, displays, and resumes is unchanged.
- Changing the value starts a new prompt-cache key on the provider side for the
  session in flight, so that session's cache is rebuilt once. Later requests are
  stable again.
- With `share-seeded-root` on (the default), a seeded subagent child follows
  its live parent chain. Ordinary calls can continue through fork parents when
  fork sharing is also on.
- With `share-fork-lineage` on (the default), every fork child sends the
  prefix-free id of its lineage. Header-encoded side/rewind forks read their
  source from the session header; ordinary forks record their immediate source
  and any live header-encoded intermediate fork ancestry in the local graph. No
  Session log is modified.
- Auxiliary calls with a `purpose` (for example `session-title`) resolve the
  same lineage as ordinary calls, so every request path uses one rule.
- A call with a declared `purpose` carries `x-dsh-request-purpose: <purpose>`;
  the CPA companion uses it to classify auxiliary traffic instead of inspecting
  prompt text. The tag is added on the pi-ai header waterfall and on the
  DeepSeek extension bridge. It stays on the DSH-to-proxy hop: the CPA plugin
  strips it before the upstream request.

## Reuse the parent's cache for seeded subagents

By default a seeded subagent child shares its lineage's provider key, so a
soft-forked child reuses the parent's prompt-cache lineage instead of starting a
new one even though its first request replays the parent's completed-turn prefix.
The rewrite applies whenever the session header says `origin: 'subagent'` and
`isSeeded` is not `false`. A chain of seeded forks resolves to the topmost root; when the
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
- The chain needs each likely-live header while walking. When an ancestor is not
  loaded from the live session store (`ctx.sessions.get`), the walk stops at
  the last known parent id from the previous live header or recorded graph edge
  instead of discarding the whole lineage.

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
  through the Host's `dshPath` helper (the plugin only reproduces the `DSH_HOME`
  / `~/.dsh` fallback when no Host helper is available).
- Override with `fork-lineage-path` (absolute path recommended).
- Memory is updated before the fork resolves; persistence starts in the
  background. Writes are serialized within one apply and replace the file with a
  temporary file plus rename. A failed write leaves the previous file intact
  and does not fail the fork.
- Missing files and unloaded sessions are normal. Unexpected read or write
  errors can produce one `plain-session-id: <code>` warning per apply without
  session ids, paths or request content.
- The plugin assumes one active Host per DSH home for this graph. Multiple Hosts
  have separate in-memory copies; merging the file before a write is not a
  cross-process lock or a file watcher.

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
- Without a recorded edge at startup, an ordinary fork whose header omits the
  source uses its own id. A running process keeps its in-memory graph, so
  deleting the file alone does not stop reuse and a later fork can recreate it.
  Turning off fork sharing disables both graph and header fork resolution,
  not seeded subagent sharing.
- A fork whose source is a cold seeded subagent can resolve only to the
  subagent's own id when its header is not live and no graph edge records its
  ancestry. Ordinary forks of a normal session are unaffected because the graph
  answers without loading intermediate sources.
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

Defaults (the graph path is resolved by the Host unless overridden):

```yaml
prefixes: [session-, session_, sess-, sess_]
share-seeded-root: true
share-fork-lineage: true
# fork-lineage-path: $DSH_HOME/state/plain-session-id/fork-lineage.json
```

Use an absolute path for a `fork-lineage-path` override, not a literal
`$DSH_HOME` placeholder. Prefixes may be a YAML list or a comma-separated
string; entries are trimmed and compared ignoring case in list order. Matching
prefixes are removed repeatedly as long as a non-empty remainder remains
(`session-sess-abc` becomes `abc`). An empty list restores the defaults
recognized by the CPA companion.

Routes are not excluded. The automatic DeepSeek extension bridge keeps
in-process request extensions (`dsh_session_log`, package inventory and
header providers) resolving the stored session id, so the official DeepSeek
route keeps those features without giving up cache-lineage reuse.

Sharing for [seeded subagents](#reuse-the-parents-cache-for-seeded-subagents)
and [conversation forks](#reuse-the-parents-cache-for-every-fork) is independent.
`false`, `0`, `off` and `no` (case-insensitive strings or the matching numbers)
disable either option; an absent key or any other value keeps the default on.
Set both to `false` to strip prefixes without sharing ids.

## Development

The `0.4.3` release consolidates request paths: `prepareCall`
prepared objects keep their prototype and all fields, every declared purpose
shares the same lineage resolution, prefixes strip repeatedly, and the
DeepSeek extension bridge replaces the former `exclude-providers` opt-out.
Lineage walking includes seeded subagents, side/rewind and historical ordinary
fork headers, graph edges, cold known parents and cycles; persistence no longer
falls back to a non-atomic direct overwrite, and wrapper ownership uses one
simple restore helper without generation tokens.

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
DSH `0.3.x`. It has no runtime changes over `0.3.3`.

The `0.3.3` release is the first one published by CI through npm's trusted
publisher, with a signed provenance attestation; it has no runtime changes over
`0.3.2`.

The `0.3.2` release fixes fork-lineage cleanup under Cordis's traceable service
proxies, alternates the fork and seeded lineage walk, keeps the graph across
re-applies, and adds `exclude-providers` for providers whose request extensions
need the stored session id. It also makes each request rewrite the id once and
narrows the atomic-write fallback.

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
request carries the child's lineage id and the purpose tag. The native branch action is the same
`sessionController.fork` path a future sidebar UI would use; no sidebar plugin
is needed to exercise the cache lineage.

## Implementation

The plugin's internal design is documented at its owning level: see the
[architecture](docs/architecture.md) for the rewrite pipeline and failure
behavior, the [session-id](docs/modules/session-id.md) and
[lineage-graph](docs/modules/lineage-graph.md) modules for resolution rules and
fork lifecycle, and [code-level constraints](docs/code/implementation.md) for
symbols, invariants and diagnostic codes. The
[documentation index](docs/README.md) maps the remaining topics.
