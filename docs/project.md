# Project-level description

## Purpose

`dsh-plugin-plain-session-id` is a DeepSeek Harness (DSH) plugin that lets seeded subagents and conversation forks reuse a provider cache key. It removes a leading prefix from the id chosen for the adapter, keeping affinity headers and `prompt_cache_key` consistent.

The plugin has no UI of its own. It does not change the stored, displayed or resumed session id, and it does not modify Session logs.

## Current state and host baseline

- Package version: `0.4.3` (`package.json`); runtime code exports no version.
- DSH baseline: `engines.dsh` is `^0.3.0-rc.3` (DSH 0.3.x starting at `0.3.0-rc.3`); verified on `0.3.0-rc.3`. DSH `0.2.x` is no longer supported. The runtime code uses no `@deepseek-ai/dsh*` peer imports; the Node.js requirement follows the running DSH (`^24.22.3 || >=26.13.1` at `0.3.0-rc.3`).
- Optional companion relation: it is the DSH-side companion of `cpa-plugins-custom-header`; either side works without the other. Installing this bundle keeps the id bare on the wire instead of only at the CPA rewrite point; the default prefix list matches the prefixes the CPA custom-header plugin recognizes.
- Published on npm with tag-triggered CI (`publish.yml`, trusted publishing / OIDC, provenance); no npm token in the repository or Actions secrets.

## Scope and constraints

### Behavior

- Only the adapter-facing id is eligible for the [rewrite](architecture.md#rewrite-pipeline). Every route is rewritten; the DeepSeek extension bridge keeps in-process extensions on the stored session id. See [public options and defaults](../README.md#configuration) and [id selection](modules/session-id.md#resolution-order).
- Key sharing enables cache reuse, not a guaranteed cache hit. See [eviction, thread attribution and route trade-offs](modules/session-id.md#consequences-and-caveats).

### Data and safety

- The only persistent plugin state is the local [fork-lineage graph](modules/lineage-graph.md#graph-file). It stores relationships, not prompts, credentials or Session logs. Losing the file can reduce cache reuse but does not remove conversations.
- Plugin warnings use fixed [codes](code/implementation.md#diagnostic-warnings) once per apply, not raw errors or private state.
- Never commit real `$DSH_HOME` state, credentials or profile files. Tests use `mkdtemp` isolated directories and do not touch real state.

### Repository and documentation conventions

- The [documentation index](README.md) identifies which level owns each constraint.
- Temporary scripts, probes and drafts go in the ignored `temp/<session ID or title>/`; builds, tests and runtime do not depend on `temp/`.
- Local deployment, profile details and cross-project maintenance belong in `AGENTS.md` and `.local/`, both ignored by Git.

## Flows and debugging

Use the main flow for ordinary changes. Apply only the differences for a matching special case. If neither explains the result, [debug from evidence](#unknown-scenarios).

### Main flow

| Step | Cost without an exception | Can it wait? |
| --- | --- | --- |
| 1. Make the change, update the [owning documentation](README.md) and add regression tests for changed behavior. | Authoring time, no work on user requests. | No. Once the change ships, users may rely on stale instructions or untested behavior. |
| 2. Review the diff and run `npm test` offline. | Test time, no interruption to DSH. | No. Catch a wrong provider id before the first affected request. |
| 3. Hand off the changed files, verification results and outstanding checks for user acceptance. Leave the changes uncommitted. | One review by the requester. | No. Resolve scope or evidence gaps before creating shared history. |

### Special cases

| Trigger | Change to the main flow and verification | Cost and timing |
| --- | --- | --- |
| Documentation only | In step 2 replace `npm test` with checks for relative links, anchors and stale references. Report the checks at step 3. | No runtime interruption. Check now, before a reader follows a broken instruction. |
| Runtime code or configuration changed | After step 2, verify the changed behavior and logs in DSH. If loading the change would interrupt a session, confirm timing and save work first. At step 3 distinguish live evidence from offline results; mark any deferred live check pending. | A live check may interrupt work. Limit it to runtime changes, but do not wait for a user-visible failure to test the integration. |
| User accepts and explicitly requests a commit or push | After step 3 perform only the requested operations. Report the resulting commit and, if pushed, verify the remote ref. | No history change for ordinary reviews. Waiting for authorization is safe; a commit request is not a release request. |
| User accepts and explicitly requests a release | After step 3 synchronize the manifest version and README release notes. Verify the release commit and matching `vX.Y.Z` tag before pushing the branch and tag. Report the [publish workflow](../.github/workflows/publish.yml) result and verify local, remote and npm versions. | No release work on other changes. Wait for authorization but check the tag before publication: a published npm version cannot be reused. |

### Unknown scenarios

1. **Capture evidence before retrying.** Check for `plain-session-id:` [warnings](code/implementation.md#diagnostic-warnings) near plugin load, the fork or the request. A quiet log is not proof of success: expected misses are silent, repeated warnings are limited and the logger may be unavailable. Host request logs see the original id, not necessarily the one sent by the adapter.
2. **Reproduce safely.** Keep only redacted excerpts, reproduction steps and, if relevant, a synthetic sketch of the parent chain in the ignored session directory or hand-off report. A later fork can replace the graph. Do not replay an uncertain mutation to collect evidence.
3. **Classify and verify.** Fix a reproducible defect at its owning level with a regression test. If it needs a new branch, document its trigger and changes to the normal steps. Return to verification. If evidence is insufficient, state what signal to collect next; do not create a separate register or background task.

**Cost and timing:** ordinary requests emit no diagnostic log. Capture a failure code when the fault happens, because later state may hide the cause. Detailed investigation can wait for a symptom.

### The two questions

For each ordinary step and each exception, ask:

1. If the exception did not happen this time, what did the ordinary user pay extra for it?
2. Would this work still be timely if done only after signs appear?

Record both answers with the decision at its owning level. A new exception needs a trigger, the steps it adds, removes or replaces, where it rejoins and how to verify it. If the cost or timing is unclear, collect evidence before adding work to the ordinary path.

## Repository layout

| Path | Content |
| --- | --- |
| `index.js` | Complete plugin: exports, config resolution, repeated prefix stripping, adapter rewrite, unified lineage walk, fork graph, purpose tag and DeepSeek extension bridge |
| `test/plain-session-id.test.mjs` | Offline unit tests |
| `cordis.patch.yml`, `locale/*.json`, `icon.svg`, `assets/icon-180.png` | Bundle patch, metadata and icons |
| `docs/` | Current state and knowledge docs, entry in [docs/README.md](README.md) |
| `temp/`, `AGENTS.md`, `.local/` | Ignored temporary work and local maintenance |
