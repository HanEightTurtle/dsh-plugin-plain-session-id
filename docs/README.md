# Project documentation

`docs/` records the current landed state of the plugin and knowledge that moves with the repository. It does not hold machine profile paths, credentials, temporary investigations or release history. Each constraint is written once at the level that owns it; lower levels link rather than repeat.

| Level | Document | Records | Does not repeat |
| --- | --- | --- | --- |
| Project | [project.md](project.md) | Purpose, current version and host baseline, scope/non-goals, data and repository conventions, flows and issue-bucket review | Module fields, function-level flow |
| Architecture | [architecture.md](architecture.md) | Plugin/DSH boundary, session-id rewrite pipeline, fork-lineage graph ownership, failure behavior | Single configuration field, source-line walkthrough |
| Module | [modules/session-id.md](modules/session-id.md) · [modules/lineage-graph.md](modules/lineage-graph.md) | Provider-facing id rewrite, prefixes/exclusions, auxiliary calls; fork-lineage graph, cleanup and configuration | Constraints already stated above |
| Code | [code/implementation.md](code/implementation.md) | Source map, invariants, test touchpoints | Restatement of upper-level rules |

Machine profile details, local deployment and cross-project maintenance stay in the ignored `AGENTS.md` and `.local/`. Session scripts and drafts go in the ignored `temp/<session ID or title>/`. The user-facing reference remains [README.md](../README.md).

## Topic index

| Topic | Entry |
| --- | --- |
| Purpose, version baseline, scope, documentation rules | [project.md](project.md) |
| Main flow, special cases, issue bucket and the two questions | [Flows and issue bucket](project.md#flows-and-issue-bucket) |
| Plugin boundary, rewrite pipeline, graph ownership | [architecture.md](architecture.md) |
| Prefix stripping, provider rewrite, exclusions, auxiliary calls, fork/seeded lineage reuse | [modules/session-id.md](modules/session-id.md) |
| Fork-lineage graph, persistence, cleanup, configuration table | [modules/lineage-graph.md](modules/lineage-graph.md) |
| Source map, invariants and tests | [code/implementation.md](code/implementation.md) |
| Full user configuration, install and development instructions | [README.md](../README.md) |

## Documentation checks

- Changing the host baseline, package metadata or publishing flow updates [project.md](project.md#current-state-and-host-baseline), [README.md](../README.md) and `package.json`.
- Changing prefix/lineage resolution, exclusions or auxiliary-call behavior updates [modules/session-id.md](modules/session-id.md) and `test/plain-session-id.test.mjs`.
- Changing graph shape, persistence or cleanup updates [modules/lineage-graph.md](modules/lineage-graph.md) and `test/plain-session-id.test.mjs`.
- Verification is offline: `npm test` (`node --test test/*.mjs`); tests use `mkdtemp` and never touch real state.
