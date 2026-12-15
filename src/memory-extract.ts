// ============================================================
// Memory extraction + store (M19.3)
// ============================================================
// Pulls durable, cross-session "memories" (facts / preferences / what changed)
// out of a session and persists them to a structured, append-only store at
//   <workspace>/.claude/memories.jsonl
//
// Two extraction paths:
//   - extractMemoriesHeuristic(): offline, rule-based, zero token cost. Always
//     available; this is what /memory extract runs.
//   - extractMemoriesWithModel(): optional single side-call to the model for a
//     higher-quality pass. Only used when explicitly invoked.
//
// The store is intentionally separate from CLAUDE.md: auto-extracted notes
// don't churn the hand-curated project memory file. /memory lists both.
// ============================================================

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { FileChange } from "./change-tracker.js";
import { memoryProjectId, memoryProjectRoot } from "./project-memory.js";
import { userConfigRoot } from "./settings.js";
import {
  isSyntheticUserMessage,
  type Message,
  type ModelCaller,
  type ModelConfig,
} from "./types.js";
import { atomicWriteFile, withFileLock } from "./utils/file-lock.js";

export type MemorySource = "heuristic" | "model" | "manual";

export interface ExtractedMemory {
  id: string;
  /** ISO 8601 capture time. */
  ts: string;
  source: MemorySource;
  text: string;
  tags?: string[];
}

/** Input fields a caller supplies; id/ts default if omitted. */
export interface MemoryInput {
  source: MemorySource;
  text: string;
  tags?: string[];
  id?: string;
  ts?: string;
}

// Durable-intent prefixes: lines that read like a standing instruction or fact
// worth remembering across sessions. English verbs use a word boundary; Chinese
// prefixes can't rely on \b (CJK chars are non-word chars to JS regex), so they
// get their own anchored alternation instead.
const INTENT_RE_EN =
  /^(remember|always|never|prefer|from now on|note that|keep in mind|make sure)\b/i;
const INTENT_RE_ZH = /^(请记住|记住|以后|今后|始终|永远|不要|别忘了|别|必须|偏好|注意)/;

// Bounds on model-extracted memories: the extractor reads attacker-influenced
// transcripts, so its output must not be able to flood the store.
const MAX_EXTRACTED_MEMORIES = 50;
const MAX_MEMORY_TEXT_CHARS = 2000;

/** True when a user line reads like a durable intent worth remembering. */
function isIntentLine(line: string): boolean {
  return INTENT_RE_EN.test(line) || INTENT_RE_ZH.test(line);
}

/** Extract the plain text of a user message (concatenated text blocks). */
function userText(message: Message): string {
  if (message.role !== "user") return "";
  return message.content
    .filter((b): b is { type: "text"; text: string } => b.type === "text")
    .map((b) => b.text)
    .join("\n");
}

/** Normalize a memory's text for dedupe (lowercase, collapse whitespace). */
function normalize(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/g, " ");
}

/**
 * Rule-based, offline extraction. Scans user messages for durable-intent lines
 * and summarizes files changed this session. Returns memories WITHOUT writing
 * them — the caller decides whether to persist.
 */
export function extractMemoriesHeuristic(
  messages: Message[],
  changes: FileChange[] = [],
): ExtractedMemory[] {
  const out: ExtractedMemory[] = [];
  const seen = new Set<string>();
  const stampBase = new Date().toISOString();

  const push = (text: string, tags?: string[]) => {
    const key = normalize(text);
    if (!key || seen.has(key)) return;
    seen.add(key);
    out.push({
      id: crypto.randomUUID(),
      ts: stampBase,
      source: "heuristic",
      text: text.trim(),
      tags,
    });
  };

  // Durable-intent lines from user prompts.
  for (const message of messages) {
    const text = userText(message);
    if (!text) continue;
    for (const rawLine of text.split("\n")) {
      const line = rawLine.trim();
      if (isIntentLine(line)) push(line, ["preference"]);
    }
  }

  // A single summary of files touched this session.
  if (changes.length > 0) {
    const files = changes
      .slice(0, 10)
      .map((c) => `${c.kind === "created" ? "+" : "~"}${c.path}`)
      .join(", ");
    const more = changes.length > 10 ? ` (+${changes.length - 10} more)` : "";
    push(`Files changed this session: ${files}${more}`, ["changes"]);
  }

  return out;
}

/**
 * Optional model-assisted extraction. Makes a single side-call asking the model
 * to surface durable facts/preferences as a JSON array of strings. Falls back
 * to [] on any error or unparseable response — never throws.
 */
export async function extractMemoriesWithModel(
  messages: Message[],
  callModel: ModelCaller,
  modelConfig: ModelConfig,
): Promise<ExtractedMemory[]> {
  const lines = messages
    .map((m) => {
      if (m.role === "user") return `USER: ${userText(m)}`;
      // Block-aware (Top10 follow-up C12): tool-call-only assistant turns
      // carry null content — the old `?? ""` emitted empty "ASSISTANT: "
      // noise lines into the prompt.
      if (m.role === "assistant") {
        const text = typeof m.content === "string" ? m.content.trim() : "";
        return text ? `ASSISTANT: ${text}` : "";
      }
      return "";
    })
    .filter(Boolean);
  const full = lines.join("\n");
  // Head + TAIL window (Top10 follow-up C12): the old `.slice(0, 12000)`
  // kept only the conversation's HEAD — discarding exactly the recent
  // decisions and stated preferences that are most worth remembering, so
  // extraction quality degraded the longer the session ran.
  const transcript =
    full.length <= 12_000
      ? full
      : `${full.slice(0, 2_000)}\n…[middle elided]…\n${full.slice(-10_000)}`;

  const prompt: Message[] = [
    {
      role: "user",
      content: [
        {
          type: "text",
          text:
            "From the conversation below, extract durable facts and preferences worth " +
            "remembering in future sessions (project conventions, the user's stated " +
            "preferences, key decisions). Respond with ONLY a JSON array of short " +
            "strings, no prose. If nothing is worth remembering, respond with [].\n\n" +
            transcript,
        },
      ],
    },
  ];

  let text = "";
  try {
    for await (const event of callModel(prompt, [], "", modelConfig)) {
      if (event.type === "text_delta") text += event.delta;
    }
  } catch {
    return [];
  }

  const match = text.match(/\[[\s\S]*\]/);
  if (!match) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(match[0]);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];

  const ts = new Date().toISOString();
  return parsed
    .filter(
      (x): x is string =>
        typeof x === "string" && x.trim().length > 0 && x.trim().length <= MAX_MEMORY_TEXT_CHARS,
    )
    .slice(0, MAX_EXTRACTED_MEMORIES)
    .map((s) => ({
      id: crypto.randomUUID(),
      ts,
      source: "model" as const,
      text: s.trim(),
    }));
}

/**
 * Append-only structured memory store backed by .claude/memories.jsonl.
 * One JSON object per line. Dedupes by normalized text against what's already
 * on disk so repeated /memory extract runs don't pile up duplicates.
 */
export class MemoryStore {
  private filePath: string;
  /**
   * In-process dedupe cache of normalized texts already on disk or appended
   * by this instance (Top10 follow-up C12): append() used to re-read and
   * re-parse the WHOLE file on every call. Lazily built; external writers
   * during this instance's life are not seen — same best-effort guarantee as
   * before, at O(1) per repeated append.
   */
  private dedupeCache: Set<string> | null = null;

  constructor(workspaceRoot: string, scope: "project" | "user" | "local" = "project") {
    this.filePath =
      scope === "user"
        ? path.join(userConfigRoot(), "memories.jsonl")
        : scope === "local"
          ? path.join(workspaceRoot, ".claude", "memory-local", "memories.jsonl")
          : path.join(memoryProjectRoot(workspaceRoot), ".claude", "memories.jsonl");
  }

  get path(): string {
    return this.filePath;
  }

  /** All stored memories, oldest first. Tolerates malformed lines. */
  list(): ExtractedMemory[] {
    let raw: string;
    try {
      raw = fs.readFileSync(this.filePath, "utf-8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const out: ExtractedMemory[] = [];
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed);
        // Validate the fields consumers dereference (id in index rebuild,
        // tags in recall): a hand-edited line missing them used to crash
        // every subsequent append permanently.
        if (
          parsed &&
          typeof parsed.text === "string" &&
          typeof parsed.id === "string" &&
          (parsed.tags === undefined ||
            (Array.isArray(parsed.tags) &&
              parsed.tags.every((t: unknown) => typeof t === "string")))
        ) {
          out.push(parsed as ExtractedMemory);
        }
      } catch {
        // Skip a corrupt/partial line.
      }
    }
    return out;
  }

  /**
   * Append memories not already present (by normalized text). Returns the
   * memories actually written (after dedupe).
   */
  append(memories: MemoryInput[]): ExtractedMemory[] {
    if (memories.length === 0) return [];
    return withFileLock(this.filePath, () => this.appendLocked(memories));
  }
  private appendLocked(memories: MemoryInput[]): ExtractedMemory[] {
    // Another process may have written since this instance's last append.
    this.dedupeCache = null;

    if (!this.dedupeCache) {
      this.dedupeCache = new Set(this.list().map((m) => normalize(m.text)));
    }
    const existing = this.dedupeCache;
    const toWrite: ExtractedMemory[] = [];
    for (const m of memories) {
      const key = normalize(m.text);
      if (!key || existing.has(key)) continue;
      existing.add(key);
      toWrite.push({
        id: m.id ?? crypto.randomUUID(),
        ts: m.ts ?? new Date().toISOString(),
        source: m.source,
        text: m.text.trim(),
        tags: m.tags,
      });
    }
    if (toWrite.length === 0) return [];

    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const lines = toWrite.map((m) => JSON.stringify(m)).join("\n");
    fs.appendFileSync(this.filePath, `${lines}\n`, "utf-8");
    const directory = path.join(path.dirname(this.filePath), "memory");
    fs.mkdirSync(directory, { recursive: true });
    for (const entry of toWrite)
      fs.writeFileSync(
        path.join(directory, `${entry.id.replace(/[^a-zA-Z0-9_-]/g, "_")}.md`),
        `# ${entry.text.slice(0, 100)}\n\n${entry.text}\n\nTags: ${(entry.tags ?? []).join(", ")}\n`,
      );
    const index = this.list()
      .slice(-150)
      .map(
        (entry) =>
          `- [${entry.text.slice(0, 160)}](${entry.id.replace(/[^a-zA-Z0-9_-]/g, "_")}.md)`,
      );
    atomicWriteFile(path.join(directory, "MEMORY.md"), `# Project memory\n\n${index.join("\n")}\n`);
    return toWrite;
  }
}

/** A prefetch reads the current checkout and the shared user store together. */
export function listWorkspaceMemories(workspace: string): ExtractedMemory[] {
  return [...new MemoryStore(workspace).list(), ...new MemoryStore(workspace, "user").list()];
}

/** Unknown legacy turns break attribution, including their assistant replies. */
export function projectMemoryTurns(messages: readonly Message[]): Map<string, Message[]> {
  const groups = new Map<string, Message[]>();
  let turn: Message[] | undefined;
  for (const message of messages) {
    if (message.role === "user") {
      if (isSyntheticUserMessage(message)) continue;
      const id = message.memoryProjectId;
      turn = id ? (groups.get(id) ?? []) : undefined;
      if (id && turn) groups.set(id, turn);
    }
    if (message.role === "user" || message.role === "assistant") turn?.push(message);
  }
  return groups;
}

/**
 * Resolve write destinations only from projects visited in this process.
 * A transcript (including one recovered from disk) cannot supply a path.
 */
export async function autoExtractProjectMemories(options: {
  projects: ReadonlySet<string>;
  messages: Message[];
  callModel: ModelCaller;
  modelConfig: ModelConfig;
}): Promise<ExtractedMemory[]> {
  if (process.env.CCR_AUTO_MEMORY_EXTRACT === "0") return [];
  const groups = projectMemoryTurns(options.messages);
  const written: ExtractedMemory[] = [];
  for (const workspaceRoot of options.projects) {
    const id = memoryProjectId(workspaceRoot);
    const messages = groups.get(id);
    if (!messages || !fs.existsSync(workspaceRoot)) continue;
    groups.delete(id);
    written.push(
      ...(await autoExtractMemoriesOnExit({
        workspaceRoot,
        messages,
        useModel: process.env.CCR_AUTO_MEMORY_EXTRACT === "1",
        callModel: options.callModel,
        modelConfig: options.modelConfig,
      })),
    );
  }
  return written;
}

/**
 * Session-exit auto-extraction (F1): heuristically pull durable intents out of
 * the ending session and persist them. The model-assisted pass runs only when
 * the caller enables it (CCR_AUTO_MEMORY_EXTRACT=1) since it costs one model
 * call. Session-scoped bookkeeping (the files-changed summary) is deliberately
 * EXCLUDED here — it is not durable knowledge, and auto-running every session
 * would pile per-session noise into the retrieval store. Returns the memories
 * actually written (post-dedupe); never throws.
 */
export async function autoExtractMemoriesOnExit(options: {
  workspaceRoot: string;
  messages: Message[];
  changes?: FileChange[];
  useModel?: boolean;
  callModel?: ModelCaller;
  modelConfig?: ModelConfig;
}): Promise<ExtractedMemory[]> {
  try {
    const candidates = extractMemoriesHeuristic(options.messages, options.changes ?? []).filter(
      (m) => m.tags?.includes("preference"),
    );
    if (options.useModel && options.callModel && options.modelConfig) {
      candidates.push(
        ...(await extractMemoriesWithModel(
          options.messages,
          options.callModel,
          options.modelConfig,
        )),
      );
    }
    if (candidates.length === 0) return [];
    return new MemoryStore(options.workspaceRoot).append(candidates);
  } catch {
    return []; // auto-extraction is best-effort by contract
  }
}
