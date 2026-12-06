import * as fs from "node:fs";
import * as path from "node:path";
import { sanitizeTerminalText } from "../tui/terminal-width.js";

/** A parsed disk entry ready for a source-specific registrar. */
export interface DiskEntry {
  root: string;
  dirent: fs.Dirent;
  name: string;
  file: string;
  raw: string;
}

interface DiskLayout {
  recursive?: boolean;
  accepts: (entry: fs.Dirent) => boolean;
  nameOf: (entry: fs.Dirent) => string | undefined;
  fileOf: (root: string, entry: fs.Dirent) => string;
}

export interface DiskLoaderOptions<T> extends DiskLayout {
  roots: string[];
  parse: (entry: DiskEntry) => T | undefined;
  register: (value: T) => void;
  loadedName?: (value: T, entry: DiskEntry) => string;
}

const isSafeName = (name: string) => /^[a-zA-Z0-9_-]+$/.test(name);

export const skillDiskLayout: DiskLayout = {
  accepts: (entry) => entry.isDirectory() && isSafeName(entry.name),
  nameOf: (entry) => entry.name,
  fileOf: (root, entry) => path.join(root, entry.name, "SKILL.md"),
};

export const markdownDiskLayout: DiskLayout = {
  recursive: true,
  accepts: (entry) => entry.isFile() && entry.name.endsWith(".md"),
  nameOf: (entry) => {
    const name = entry.name.slice(0, -".md".length);
    return isSafeName(name) ? name : undefined;
  },
  fileOf: (root, entry) => path.join(root, entry.name),
};

export function* diskExtensionFiles(
  roots: string[],
  layout: DiskLayout,
): Generator<Omit<DiskEntry, "raw">> {
  for (const root of roots) {
    let entries: fs.Dirent[];
    try {
      entries = fs
        .readdirSync(root, { withFileTypes: true })
        .sort((a, b) => a.name.localeCompare(b.name, "en"));
    } catch {
      continue;
    }
    for (const dirent of entries) {
      if (layout.recursive && dirent.isDirectory()) {
        yield* diskExtensionFiles([path.join(root, dirent.name)], layout);
        continue;
      }
      if (!layout.accepts(dirent)) continue;
      const name = layout.nameOf(dirent);
      if (name) yield { root, dirent, name, file: path.resolve(layout.fileOf(root, dirent)) };
    }
  }
}

/**
 * Shared scan/read/register skeleton for disk-backed commands, skills, and
 * agents. Roots are visited in precedence order: later roots override earlier
 * registrations in the source-specific registry.
 */
export function loadDiskEntries<T>(options: DiskLoaderOptions<T>): string[] {
  const loaded: string[] = [];
  const names = new Set<string>();

  for (const candidate of diskExtensionFiles(options.roots, options)) {
    const { file, name } = candidate;
    let raw: string;
    try {
      raw = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }

    const entry: DiskEntry = { ...candidate, raw };
    let value: T | undefined;
    try {
      value = options.parse(entry);
    } catch (error) {
      // file is a disk path and parse errors (zod) can embed frontmatter —
      // both project-untrusted; sanitize before printing.
      console.warn(
        `Skipped invalid extension ${sanitizeTerminalText(file)}: ${sanitizeTerminalText(String(error))}`,
      );
      continue;
    }
    if (value === undefined) continue;
    const registeredName = options.loadedName?.(value, entry) ?? name;
    const registryKey = registeredName.toLowerCase();
    if (names.has(registryKey))
      console.warn(
        `Duplicate extension name ${sanitizeTerminalText(registeredName)} at ${sanitizeTerminalText(file)}; overriding with deterministic directory precedence`,
      );
    names.add(registryKey);
    options.register(value);
    loaded.push(registeredName);
  }

  return loaded;
}
