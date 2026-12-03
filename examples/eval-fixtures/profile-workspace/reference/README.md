# Deployment configuration workspace

`packages/schema` validates version 1 JSON, `packages/resolver` applies profiles, and `packages/cli` reads a file and prints one JSON object. Run `node check.mjs` to check both the library and CLI.

Save the following as `settings.json`.

```json
{
  "version": 1,
  "defaults": { "mode": "safe", "paths": ["src"], "vars": { "LOG": "info", "TRACE": "on" } },
  "profiles": {
    "staging": { "mode": "fast", "vars": { "LOG": "debug" } },
    "smoke": { "extends": "staging", "paths": [], "vars": { "TRACE": null } }
  }
}
```

```sh
node packages/cli/index.mjs settings.json --profile smoke
```

Resolution applies defaults first, then ancestors from oldest to newest, then the selected profile. A listed `mode` overrides the earlier value and a listed `paths` array replaces the earlier one. Profile vars merge by key. Set a key to `null` to unset it. The example resolves to `{"mode":"fast","paths":[],"vars":{"LOG":"debug"}}`. Omitting `--profile` returns only defaults.

Library callers can use `parseConfig(value)` and `resolveConfig(value, profile?)`. Invalid settings produce `CONFIG_INVALID`, unknown selected profiles or parents produce `PROFILE_UNKNOWN`, and cycles produce `PROFILE_CYCLE`. The CLI reports these codes on stderr with exit status 1. Invalid arguments produce `USAGE`, and failed file reads produce `CONFIG_READ`.
