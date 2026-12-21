# Architecture-level description

## Plugin and DSH boundary

The Host plugin uses `llm` to discover adapters and `sessions` to read live
headers. DSH owns sessions, adapters, model selection and storage paths. The
plugin optionally hooks `sessionController` to record ordinary forks and
`deepseekLlmApiExtensions` to keep in-process DeepSeek extensions on the stored
session id while the wire carries the rewritten id. The plugin does not need
the CPA companion to rewrite ids.

## Rewrite pipeline

1. **Apply.** Resolve [configuration](../README.md#configuration), wrap existing
   adapters and listen for `llm/adapters-updated` to pick up new ones. No
   adapter scan is needed per request.
2. **Prepare.** Intercept `prepareCall` and wrap its returned stream while
   preserving the prepared object's prototype and all fields.
3. **Dispatch.** On each stream call, resolve one lineage id, strip leading
   prefixes repeatedly, and pass changed options only to the adapter. `llm/stream`,
   request logs, billing and title keep seeing the original request object.
   While the adapter runs, an async-local request context lets the optional
   extension bridge restore the stored session id for extension callbacks.

Two hooks run separately from id selection. The [fork hook](modules/lineage-graph.md#fork-hook-lifecycle)
records relationships at fork time. The purpose tag on the pi-ai header
waterfall and the extension bridge lets the companion classify auxiliary
traffic without inspecting prompt text.

## Component responsibilities

Components and their implementation symbols are mapped in [code/implementation.md](code/implementation.md#source-map); this table states architecture-level responsibility only.

| Component | Responsibility |
| --- | --- |
| Config/prefix helpers | Resolve prefix and sharing options |
| Adapter rewrite | Wrap registered adapters' `prepareCall` dispatch and prepared streams, pick up late adapters, preserve prepared fields |
| Lineage resolver | Walk graph edges and header parents with one rule for ordinary and auxiliary calls |
| Fork lineage graph | Own the local graph state, background persistence and read recovery |
| Controller fork hook | Install and restore the controller fork wrapper and record ordinary fork lineage |
| Extension bridge | Map rewritten ids back to stored ids for DeepSeek extensions and tag declared purposes |
| Request-purpose tag | Attach the hop-local purpose tag on the pi-ai header waterfall |

## Data ownership and boundaries

The [graph](modules/lineage-graph.md#graph-file) can outlive a request. Live
session lookups cannot: the Host may load or unload an ancestor between calls.
The default path belongs to the Host's `dshPath` helper; the plugin only
reproduces the `DSH_HOME` / `~/.dsh` fallback for minimal contexts. Both the
graph and lookups follow [project data and safety constraints](project.md#data-and-safety).

## Failure behavior and design choices

- A missing or invalid graph contributes no new edges; valid entries in a
  partially invalid `edges` object still count, and a different `version` value
  does not discard usable edges. A header or graph parent id stays usable when
  that parent is not live; walking stops there. Cycles stop at the last usable
  id.
- Graph recording and persistence are best effort. A failure does not undo a
  successful fork. Expected misses (absent file or unloaded session) are silent.
  Unexpected failures can emit one fixed-code [diagnostic warning](code/implementation.md#diagnostic-warnings)
  per apply; ordinary calls need no extra logging.
- A missing `sessionController` or `deepseekLlmApiExtensions` (for example a
  headless profile) skips that optional hook without disabling adapter rewrite.
