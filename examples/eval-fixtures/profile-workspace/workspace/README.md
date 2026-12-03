# Deployment configuration workspace

`packages/schema` validates a version 1 JSON document. `packages/resolver` turns it into resolved settings and `packages/cli` loads and prints those settings. All three packages run directly in Node. From the repository root, `node check.mjs` runs the existing compatibility and profile tests.

## Existing API

- `parseConfig(value)` in `packages/schema/index.mjs` takes a decoded JSON value. It returns a normalized document and uses `ConfigError` with `code: "CONFIG_INVALID"` for invalid input.
- The existing `resolveConfig(value)` export in `packages/resolver/index.mjs` takes the same decoded JSON input and returns only `{ mode, paths, vars }`. Each call returns fresh values and does not mutate input.
- `node packages/cli/index.mjs settings.json` prints one resolved JSON object and exits 0. Failures exit 1, print nothing to stdout, and begin stderr with `<CODE>:`. `USAGE` means invalid arguments, `CONFIG_READ` means the file could not be read, and `CONFIG_INVALID` covers malformed JSON or invalid settings.

## Named profiles (draft contract)

- Keep `version: 1`. The root contains `version`, `defaults`, and an optional `profiles` object. Defaults require `mode`, `paths`, and `vars`. A profile may supply any subset of these fields and an optional `extends` naming one parent profile. Unknown fields are errors at both levels and in individual settings. The entire document must be validated for shape and field values before resolution, including unselected profiles. `parseConfig` returns the same field structure using fresh plain objects and arrays, with `profiles` omitted if absent from the input.
- Profile names and `extends` values match `[a-z][a-z0-9-]*`. Mode is `safe` or `fast`. Paths is an array of non-empty strings. Vars is an object with keys matching `[A-Z][A-Z0-9_]*` and string values, including empty strings. In profile vars only, `null` deletes an inherited value. The reference graph is followed only for the selected profile. Unknown selected profiles or parents throw `ConfigError` with `PROFILE_UNKNOWN`. A cycle in that chain throws `PROFILE_CYCLE`.
- Extend `resolveConfig(value, profile?)` and the CLI flag `--profile NAME`. Preserve the invocation without a profile and return only defaults in that case. Resolve defaults first, then ancestors from oldest to newest, then the selected profile. Mode overrides, paths replace the whole array even when empty, and vars merge by key. Deleted vars are omitted. Returned nested settings must be independent across calls and must not mutate caller inputs.
- Use `node packages/cli/index.mjs settings.json --profile NAME` for selection. Preserve other exit and output conventions. A missing or empty flag value, unknown flag, or extra arguments is `USAGE`.
