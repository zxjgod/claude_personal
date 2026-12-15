import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parseReleaseNotes, releaseForVersion, validateCurrentRelease } from "../release-notes.js";
import { APP_VERSION } from "../version.js";

const CHANGELOG = [
  "# Historical document header",
  "",
  "## v9.9.9",
  "Future release, not installed.",
  "",
  `## v${APP_VERSION}`,
  "",
  "### Usage impact",
  "",
  "- **Input behavior** now accepts a bare `@`.",
  "",
  "### Examples",
  "",
  "```text",
  "/help",
  "/resume",
  "```",
  "",
  "---",
  "",
  "## v1.2.0 - 2026-07-11",
  "old-feature-only",
].join("\n");

describe("versioned release notes", () => {
  it("selects the exact installed version even when the first entry is newer", () => {
    const entry = releaseForVersion(CHANGELOG, APP_VERSION);
    expect(entry?.markdown).toContain("Input behavior");
    expect(entry?.markdown).not.toContain("Future release");
    expect(entry?.markdown).not.toContain("Historical document header");
    expect(entry?.markdown).not.toContain("old-feature-only");
    expect(entry?.markdown.endsWith("---")).toBe(false);
  });

  it("ignores apparent release headings inside fenced code", () => {
    const input = `## v${APP_VERSION}\n### 使用影响\nA real impact.\n\n\`\`\`text\n## v${APP_VERSION}\n\`\`\`\n\n## 2026-08-02\nlegacy`;
    expect(parseReleaseNotes(input).map((entry) => entry.version)).toEqual([APP_VERSION, null]);
    expect(validateCurrentRelease(input, APP_VERSION).usageImpact).toContain("A real impact");
  });

  it("matches prereleases exactly without substituting a stable version", () => {
    const input = "## v2.0.0\nStable\n\n## 2.0.0-beta.1\n### Usage impact\nPreview behavior.";
    expect(releaseForVersion(input, "2.0.0-beta.1")?.usageImpact).toBe("Preview behavior.");
    expect(releaseForVersion(input, "2.0.0-beta.2")).toBeNull();
    expect(
      releaseForVersion(
        "## v2.0.0-beta.1+local\n### Usage impact\nLocal behavior.",
        "2.0.0-beta.1+local",
      )?.usageImpact,
    ).toBe("Local behavior.");
  });

  it("fails validation when the installed version is missing", () => {
    expect(() => validateCurrentRelease("## v0.1.0\nOld notes.", APP_VERSION)).toThrow(
      "Missing release notes",
    );
  });

  it("fails validation when an impact section is missing or empty", () => {
    expect(() => validateCurrentRelease(`## v${APP_VERSION}\nChanges only.`, APP_VERSION)).toThrow(
      "non-empty",
    );
    expect(() =>
      validateCurrentRelease(
        `## v${APP_VERSION}\n### 使用影响\n\n### Examples\nExample only.`,
        APP_VERSION,
      ),
    ).toThrow("non-empty");
  });

  it("rejects duplicate entries for the installed version", () => {
    expect(() =>
      validateCurrentRelease(`${CHANGELOG}\n\n## v${APP_VERSION}\nDuplicate`, APP_VERSION),
    ).toThrow("Duplicate release notes");
  });

  it("validates the real bundled current version and its impact notes", () => {
    const body = readFileSync(resolve("docs/CHANGELOG.md"), "utf-8");
    const entry = validateCurrentRelease(body, APP_VERSION);
    expect(entry.usageImpact).toContain("/resume");
  });
});
