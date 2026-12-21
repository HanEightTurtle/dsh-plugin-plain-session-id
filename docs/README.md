# Project documentation

`docs/` describes the plugin as it works now and the knowledge needed to maintain it. Give each constraint one owner; other levels link to it. If a page gets too large, split it into a directory with an index and update incoming links.

| Level | Document | Records | Does not repeat |
| --- | --- | --- | --- |
| Project | [project.md](project.md) · [User configuration](../README.md#configuration) | Purpose, baseline, scope, safety, work and release flow; public options and defaults | Implementation steps |
| Architecture | [architecture.md](architecture.md) | Host boundary, component interaction, rewrite pipeline and failure policy | Field defaults, source walkthrough |
| Module | [Session id](modules/session-id.md) · [Lineage graph](modules/lineage-graph.md) | Id selection and auxiliary calls; graph schema, permissions, persistence and fork lifecycle | Project and architecture rules |
| Code | [implementation.md](code/implementation.md) | Symbols, implementation invariants, diagnostic codes and test coverage | Public options, storage contract or release process |

For local-only work and session material see [repository conventions](project.md#repository-and-documentation-conventions). Release history and user-facing examples belong in the [package README](../README.md).

## Topic index

| Topic | Entry |
| --- | --- |
| Purpose, version baseline, scope, documentation rules | [project.md](project.md) |
| Main flow, special cases, unknown-scenario debugging and the two questions | [Flows and debugging](project.md#flows-and-debugging) |
| Plugin boundary, rewrite pipeline, graph ownership | [architecture.md](architecture.md) |
| Repeated prefix stripping, provider rewrite, extension bridge, unified auxiliary and fork/seeded lineage reuse | [modules/session-id.md](modules/session-id.md) |
| Fork-lineage graph, persistence and cleanup | [modules/lineage-graph.md](modules/lineage-graph.md) |
| Diagnostic codes, regression coverage | [Diagnostic warnings](code/implementation.md#diagnostic-warnings) · [Tests and checks](code/implementation.md#tests-and-checks) |
| Installation, defaults and examples | [Install](../README.md#install) · [Configuration](../README.md#configuration) |

## Documentation checks

Check the owning page against the [manifest](../package.json), [implementation](../index.js) or [workflow](../.github/workflows/publish.yml) as appropriate. Follow the [main flow](project.md#main-flow) and the [verification changes](project.md#special-cases) that apply.
