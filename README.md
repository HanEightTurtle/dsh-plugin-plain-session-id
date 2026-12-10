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

## Configuration

```yaml
prefixes: [session-, session_, sess-, sess_]
```

Only a prefix that matches the start of the value is removed, and an empty
remainder keeps the original value. The list is case-insensitive; an empty list
falls back to the defaults. The default list matches the prefixes the CPA
custom-header plugin recognizes.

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
billing, and session title keep seeing the original request object. Wrappers are
retargeted when the prefix list changes and removed when the bundle is disabled.
