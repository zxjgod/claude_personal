// ============================================================
// Skill Registry — pillar 7 (M13.3 / M14.2 / M37)
// ============================================================
// A "skill" is a named, reusable prompt template the model invokes via the
// Skill tool. It is NOT code — it is a Command(type:'prompt') whose body is
// injected into the conversation when called. Three kernel design points
// (kernel §Skill):
//
//   1. Discovery is cheap, loading is expensive. Only name + (truncated)
//      description + whenToUse participate in matching; they're budgeted to
//      ~1% of the context window. The full body loads only at the moment of
//      invocation, via getPromptForCommand().
//   2. Three sources, one registry: builtin (compiled in), disk (user/project
//      <name>/SKILL.md), MCP (remote). Only user-scope disk templates may run
//      literal shell expansion; project templates are prompt-only.
//   3. Dispatched through one Skill tool, not special-cased in the model layer.
//      The user's `/<name>` is just sugar that expands to the same prompt
//      Command (see handleSlashCommand).
//
// Back-compat: the old `Skill { name, description, prompt }` shape still
// registers and resolves — `prompt` becomes a trivial getPromptForCommand.
// ============================================================

import { modelContextWindow } from "./model-metadata.js";
import { rankSkills } from "./prefetch.js";
import type { ModelConfig } from "./types.js";

/** Where a skill came from. Governs trust (shell expansion) on its body. */
export type SkillSource = "builtin" | "disk" | "mcp";

/** How a skill's body runs once invoked. */
export type SkillContext = "inline" | "fork";

/** Context passed to a skill body when it is expanded (kernel: getPromptForCommand). */
export interface SkillPromptContext {
  /** Raw argument string the caller passed (e.g. /name <args> or tool args). */
  args?: string;
  /** Workspace root, for ${WORKSPACE} and trusted shell cwd. */
  workspaceRoot?: string;
}

/**
 * The fields that participate in discovery/matching. Cheap — these are all the
 * model sees until a skill is actually invoked.
 */
export interface SkillInfo {
  disableModelInvocation?: boolean;
  userInvocable?: boolean;
  /** Unique kebab-case skill name, e.g. "deep-research". */
  name: string;
  /** One-line description shown in /skills and the Skill tool prompt. */
  description: string;
  argumentHint?: string;
  /** Optional grouping label for the catalog (e.g. "Research", "Review"). */
  group?: string;
  /**
   * When the model should reach for this skill (kernel §7). Phrased as the
   * triggering situation. Optional; participates in matching when present.
   */
  whenToUse?: string;
  /** Where the skill came from — governs trust. Defaults to "builtin". */
  source?: SkillSource;
  /** File defining a disk skill, used to identify conflicting extensions. */
  sourcePath?: string;
}

/**
 * A fully registered skill. The body (`getPromptForCommand`) is lazy: it is
 * only called at invocation, so an expensive template / shell expansion never
 * runs during discovery.
 */
export interface SkillDefinition extends SkillInfo {
  model?: string;
  effort?: string;
  hooks?: unknown;
  disallowedTools?: string[];
  /** Standard allowed-tools grants permission; legacy allowedTools narrows fork tools. */
  toolPermissionGrant?: boolean;
  /**
   * Lazily produce the prompt body to inject. Called once, at invocation.
   * Async so disk/MCP/shell-backed bodies can do I/O here (never at discovery).
   */
  getPromptForCommand(ctx: SkillPromptContext): Promise<string>;
  /** inline = inject into this conversation; fork = run in a sub-agent. */
  context?: SkillContext;
  /** Sub-agent type to run when context==="fork" (falls back to general-purpose). */
  agent?: string;
  /**
   * Restrict the fork sub-agent to these core tools by name. ONLY honored when
   * context==="fork" (forkSkill.ts narrows the resolved tool set); an INLINE
   * skill runs in this conversation with the session's full tool set and this
   * field is ignored — it is not a permission mechanism for inline skills.
   */
  allowedTools?: string[];
  /**
   * Disk scope the skill was loaded from (loadSkillsDir). "user" templates
   * (~/.claude/skills) are fully trusted; "project"/plugin templates sit in a
   * cloned repo and are NOT. Drives the model-invocation shell gate below.
   */
  diskScope?: "user" | "project";
  /**
   * True when the raw template body contains a `!`shell`` directive
   * (computed at load, before expansion). Review fix ("skill 非白名单
   * command 形态触发执行无闸门" / "fork 模式无 shell 扫描"): the
   * install-is-trust policy lets project templates CARRY shell, but the
   * MODEL invoking such a skill is a different trigger — a prompt-injection
   * could walk the model into skill=<planted> and execute repo shell with
   * zero gate. SkillTool requires explicit user approval for a project-scope
   * skill with shell directives (the user's own `/<name>` slash invocation
   * stays ungated — that IS the explicit approval).
   */
  hasShellDirectives?: boolean;
}

/**
 * Legacy registration shape: a skill with a static inline `prompt` string.
 * Still accepted by registerSkill and resolved like any other skill.
 */
export interface Skill extends SkillInfo {
  /** The instruction text injected when this skill is invoked. */
  prompt: string;
}

const SKILLS = new Map<string, SkillDefinition>();

/** Normalize a legacy `Skill` (static prompt) into a SkillDefinition. */
function fromLegacy(skill: Skill): SkillDefinition {
  const { prompt, ...info } = skill;
  return {
    ...info,
    source: info.source ?? "builtin",
    getPromptForCommand: async () => prompt,
  };
}

/** Built-in skills seeded at first import. */
const BUILTIN_SKILLS: Skill[] = [
  {
    name: "deep-research",
    description: "Fan out web searches, verify claims, synthesize a cited report",
    group: "Research",
    whenToUse: "When a question needs evidence from multiple sources, cross-checked and cited.",
    prompt:
      "Run a deep-research harness: fan out web searches across sources, fetch and read them, adversarially verify the key claims, and synthesize a cited report.",
  },
  {
    name: "code-review",
    userInvocable: false,
    description: "Review the current diff for bugs and cleanups at a given effort",
    group: "Review",
    whenToUse: "When you have pending changes and want a correctness + cleanup pass before commit.",
    prompt:
      "Review the current git diff for correctness bugs and reuse/simplification/efficiency cleanups. Report findings with file:line references.",
  },
  {
    name: "security-review",
    description: "Security review of the pending changes on this branch",
    group: "Review",
    whenToUse: "When changes touch auth, input handling, paths, secrets, or external I/O.",
    prompt:
      "Perform a security review of the pending changes on the current branch. Flag injection, auth, path-traversal, and secret-handling issues with file:line evidence.",
  },
  {
    name: "verify",
    description: "Run the app and observe behavior to confirm a change works",
    group: "Testing",
    whenToUse:
      "When a change is done and you want to confirm it works by running it, not guessing.",
    prompt:
      "Verify that a code change does what it should by building/running the app and observing its behavior. Report pass/fail with evidence.",
  },
];

let seeded = false;
function ensureSeeded(): void {
  if (seeded) return;
  for (const s of BUILTIN_SKILLS) SKILLS.set(s.name.toLowerCase(), fromLegacy(s));
  seeded = true;
}

/**
 * Register or override a skill. Accepts either the rich SkillDefinition or the
 * legacy `{ ..., prompt }` shape (normalized to a trivial lazy body).
 */
export function registerSkill(skill: SkillDefinition | Skill): void {
  ensureSeeded();
  const def: SkillDefinition =
    "prompt" in skill && typeof (skill as Skill).prompt === "string"
      ? fromLegacy(skill as Skill)
      : { source: "builtin", ...(skill as SkillDefinition) };
  SKILLS.set(def.name.toLowerCase(), def);
}

/** Look up a skill by name. */
export function getSkill(name: string): SkillDefinition | undefined {
  ensureSeeded();
  return SKILLS.get(name.toLowerCase());
}

/** List registered skills as catalog entries (discovery fields only). */
export function listSkills(): SkillInfo[] {
  ensureSeeded();
  return [...SKILLS.values()].map(
    ({
      name,
      description,
      argumentHint,
      group,
      whenToUse,
      source,
      sourcePath,
      disableModelInvocation,
      userInvocable,
    }) => ({
      name,
      description,
      ...(argumentHint ? { argumentHint } : {}),
      group,
      whenToUse,
      source,
      ...(sourcePath ? { sourcePath } : {}),
      disableModelInvocation,
      userInvocable,
    }),
  );
}

/** A user-only skill remains in the menu. A model-only skill stays out of it. */
export function listUserSkills(): SkillInfo[] {
  return listSkills().filter((skill) => skill.userInvocable !== false);
}

export function listModelSkills(): SkillInfo[] {
  return listSkills().filter((skill) => !skill.disableModelInvocation);
}

/**
 * Resolve a skill's body at invocation (kernel: loading is expensive, done
 * once, here). Returns the prompt text plus a trailing Arguments line when
 * args are present (preserves the M14 SkillTool output contract).
 */
export async function resolveSkillPrompt(
  skill: SkillDefinition,
  ctx: SkillPromptContext = {},
): Promise<string> {
  const body = await skill.getPromptForCommand(ctx);
  const argsLine = ctx.args?.trim() ? `\n\nArguments: ${ctx.args}` : "";
  return body + argsLine;
}

// ============================================================
// Discovery budget (kernel §Skill point 1: ~1% of the context window)
// ============================================================
// The skill catalog the model sees is capped so a large skill library can't
// crowd out the conversation. We budget in characters (≈ chars/4 tokens) at a
// default 1% of a 200k-token window. Skills are listed in registry order until
// the budget is spent; the rest are summarized as an overflow count.

/** Default context window (tokens) the 1% discovery budget is taken from. */
export const DEFAULT_SKILL_DISCOVERY_WINDOW = 200_000;
/** Fraction of the context window the skill catalog may occupy. */
export const SKILL_DISCOVERY_FRACTION = 0.01;

export function skillDiscoveryWindow(config?: ModelConfig): number {
  const configured = config?.options?.contextWindow;
  return typeof configured === "number" && Number.isFinite(configured) && configured > 0
    ? configured
    : (modelContextWindow(config?.model) ?? DEFAULT_SKILL_DISCOVERY_WINDOW);
}

/** One catalog line: name + truncated description (+ whenToUse when it fits). */
function catalogLine(s: SkillInfo): string {
  const short = (text: string) =>
    (text.length > 100 ? `${text.slice(0, 97)}...` : text).replace(/\s+/g, " ");
  const desc = short(s.description);
  const when = s.whenToUse ? ` — use when: ${short(s.whenToUse)}` : "";
  return `- ${s.name}: ${desc}${when}`;
}

/**
 * Render the skill catalog within the discovery budget. Returns the lines that
 * fit (cheap fields only — never a body) plus how many skills were omitted.
 * Budget is in characters: window tokens × fraction × ~4 chars/token.
 */
export function renderSkillCatalog(
  windowTokens: number = DEFAULT_SKILL_DISCOVERY_WINDOW,
  query = "",
): {
  text: string;
  shown: number;
  omitted: number;
} {
  const all = listModelSkills();
  const budgetChars = Math.floor(windowTokens * SKILL_DISCOVERY_FRACTION * 4);
  // Keep stable ordering when everything fits. When it does not, reuse the
  // keyword prefetch ranking inside the same budget, including in headless.
  let ordered = all;
  if (query && all.reduce((sum, s) => sum + catalogLine(s).length + 1, 0) > budgetChars) {
    const preferred = new Set(rankSkills(query, all).map((entry) => entry.skill));
    ordered = [...preferred, ...all.filter((skill) => !preferred.has(skill))];
  }
  const lines: string[] = [];
  let used = 0;
  let shown = 0;
  for (const s of ordered) {
    const line = catalogLine(s);
    // +1 for the newline join. Always allow at least one line through.
    const cost = line.length + 1;
    if (shown > 0 && used + cost > budgetChars) break;
    lines.push(line);
    used += cost;
    shown++;
  }
  const omitted = all.length - shown;
  const text = omitted > 0 ? `${lines.join("\n")}\n- …and ${omitted} more` : lines.join("\n");
  return { text, shown, omitted };
}

/** Test/util: clear the registry (including built-ins). */
export function resetSkills(): void {
  SKILLS.clear();
  seeded = false;
}
