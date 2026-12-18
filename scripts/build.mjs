// ============================================================
// Build — esbuild bundle (single dist/, code-split chunks)
// ============================================================
// History: this used to be a per-file transpile (bundle:false) because two
// bundling risks were feared (see the old header in git history):
//   1. Ink/React ESM conditional imports — RESOLVED: the only unresolvable
//      one is ink's optional `react-devtools-core` (not installed; ink lazy-
//      imports it), kept external. CJS deps' `require()` calls are covered
//      by the per-chunk createRequire banner below.
//   2. lsp.ts createRequire(import.meta.url) resolving tsserver — RESOLVED:
//      require.resolve walks up to the package root's node_modules from any
//      chunk depth. version.ts / release-notes.ts already probe both
//      ../package.json and ../../package.json; cli-env.ts / settings-target.ts
//      walk up to the first dir containing package.json, so the chunks/
//      subdirectory (one extra level) is safe for every path-sensitive module.
//
// What bundling buys (measured, docs/20261005-个人复刻-需求台账.md round 4):
//   - Interactive/REPL startup ~2.7s → ~2.0s (~27%) on Windows.
//   - 582 dist files → ~90 (4 entries + shared chunks under dist/chunks/);
//     every dynamic import (cli-main, TUI run, openai/anthropic SDKs,
//     markdown/highlight) becomes an on-demand chunk, preserving the
//     lazy-loading architecture.
//   - `--version` stays ~110ms (the slim entry's static graph is tiny).
//
// Entries beyond cli.ts exist for consumers with deep imports:
//   sdk.ts        → scripts/evaluate.mjs, TS SDK users (dist/sdk.js)
//   index.ts      → package.json "main" (dist/index.js)
//   llm-adapter.ts → scripts/provider-smoke.mjs (dist/llm-adapter.js)
// Type-checking stays separate: `npm run typecheck` (tsc --noEmit) and CI.
// ============================================================

import { execFileSync } from "node:child_process";
import { copyFileSync, readFileSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { tsImport } from "tsx/esm/api";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outdir = resolve(root, "dist");

// Validate before replacing dist, so an incomplete release keeps the previous build usable.
const { validateCurrentRelease } = await tsImport("../src/release-notes.ts", import.meta.url);
const { version } = JSON.parse(readFileSync(resolve(root, "package.json"), "utf-8"));
validateCurrentRelease(readFileSync(resolve(root, "docs/CHANGELOG.md"), "utf-8"), version);

// Fresh dist each build so stale files (renamed chunks/modules) never linger.
rmSync(outdir, { recursive: true, force: true });

const t0 = Date.now();
await build({
  entryPoints: [
    resolve(root, "src/cli.ts"),
    resolve(root, "src/sdk.ts"),
    resolve(root, "src/index.ts"),
    resolve(root, "src/llm-adapter.ts"),
  ],
  bundle: true,
  splitting: true,
  format: "esm",
  platform: "node",
  target: "node20",
  outdir,
  // Keep the dist top level clean: only the 4 named entries live there, all
  // shared chunks go under dist/chunks/. Path-sensitive modules must not
  // assume chunk depth — see the header note about the package.json walk-up.
  chunkNames: "chunks/[name]-[hash]",
  sourcemap: true,
  jsx: "automatic",
  logLevel: "info",
  banner: {
    // CJS deps (dotenv, proper-lockfile…) call require("fs") etc. In ESM
    // output esbuild's __require shim throws unless a real require exists
    // in scope — provide one per chunk.
    js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);",
  },
  external: [
    // Resolve the platform-specific native binary from the installed dependency.
    "@napi-rs/canvas",
    // Locates its rg binary relative to its own package dir — bundling the
    // shim breaks the path. Loaded via dynamic import in tools/core/grep.ts.
    "@vscode/ripgrep",
    // ink's optional devtools hook (not installed; ink only imports it
    // conditionally). Keep it out of the bundle so the lazy path stays lazy.
    "react-devtools-core",
  ],
});

copyFileSync(resolve(root, "src/pdf-worker.mjs"), resolve(outdir, "pdf-worker.mjs"));
copyFileSync(resolve(root, "src/background-shell.mjs"), resolve(outdir, "background-shell.mjs"));

// TypeScript declarations for the published entries (review fix "发布包无
// .d.ts"): esbuild bundles the runtime; tsc emits ONLY the declaration files
// alongside it (rootDir=src keeps dist/index.d.ts next to dist/index.js).
// Sourced from the local typescript install — no npx resolution surprises.
execFileSync(
  process.execPath,
  [
    resolve(root, "node_modules/typescript/bin/tsc"),
    "--project",
    "tsconfig.build.json",
    "--emitDeclarationOnly",
    "--outDir",
    outdir,
  ],
  { stdio: "inherit", cwd: root },
);

console.log(`build: bundled 4 entries → dist/ in ${Date.now() - t0}ms`);
