# Fork-lineage graph

## Responsibility

This module records fork relationships for [id resolution](session-id.md#resolution-order). See [failure behavior](../architecture.md#failure-behavior-and-design-choices) for how missing services, unreadable data and failed writes affect requests.

## Graph file

- New directories and files request modes `0700` and `0600` respectively. The file is JSON with two-space indentation and a trailing newline.
- Schema version 1 writes `edges` as child id → immediate source id, not a resolved root. Reading accepts any `version` value as long as `edges` is an object; malformed containers yield an empty graph and invalid entries are skipped while valid entries count.
- Each apply loads the file into its own in-memory graph. Removing the file does not clear memory for that apply. Before writing, a queued write reads the file and adds missing edges (the live value wins on conflict), then writes a snapshot.
- Writes are serialized within one apply. Each write uses a temporary file plus rename; a failure leaves the previous file intact and removes the temporary file. There is no direct-overwrite fallback and no cross-process lock. A running process keeps its in-memory graph, and a later fork can recreate the file.

## Fork hook lifecycle

1. With fork sharing enabled, wrap the optional `sessionController.fork`. Wait for the original fork to succeed; a rejected fork records nothing.
2. If the child's live header already carries the source as `parentSession`, skip the write. Otherwise record the direct edge in memory and capture any missing live header ancestry of the source (including side/rewind and seeded parents). Waiting for the first model request could lose those headers; a source already unloaded at fork time leaves a gap.
3. Persistence starts in the background after the in-memory update; the fork result does not wait for disk I/O. Ordinary model calls do no graph file I/O.

Re-applying restores the previous fork wrapper when it is still the controller's own method and installs a fresh wrapper. Cleanup removes only the exact wrapper owned by that installation; a foreign replacement stays and the old closure becomes inert.

## Configuration reference

See [Configuration](../../README.md#configuration) for options and the default path. A nonblank `fork-lineage-path` is trimmed and used as supplied. Disabling `share-fork-lineage` skips graph loading and hook installation entirely.

## Verification

See [regression coverage](../code/implementation.md#tests-and-checks) and the [project verification flow](../project.md#main-flow).
