// ============================================================
// TUI palette — one source of truth for role/element colors (M37)
// ============================================================
// Purple highlights and rose-purple warnings are shared by the TUI and CLI.
// The orange brand accent and semantic success/error colors remain distinct.
//
// /theme (2026-09-08): `palette` is a LIVE object — applyTheme mutates it in
// place, and components reading `palette.x` at RENDER time pick up the switch
// on the next repaint (the command's log output triggers the store emit).
// Never snapshot palette values at module scope (`const X = palette.y` at
// file top freezes the dark value forever).
// ============================================================

import chalk from "chalk";
import { FAST_FORWARD, PAUSE } from "./figures.js";

export type ThemeName = "dark" | "light";

interface PaletteShape {
  text: string;
  userText: string;
  userBackground: string;
  secondary: string;
  muted: string;
  inlineCode: string;
  diffAddedBg: string;
  diffRemovedBg: string;
  syntax: Record<string, string>;
  /** Claude orange — spinner glyph/verb, primary accent (official `claude`). */
  accent: string;
  /** Lighter orange for the shimmer sweep (official `claudeShimmer`). */
  accentBright: string;
  /** Slash-command names in the palette / autocomplete. */
  command: string;
  commandSelected: string;
  /** Added lines / positive diffs. */
  success: string;
  /** Mutating tool labels in the command output. */
  toolMutating: string;
  /** Errors / removed lines. */
  error: string;
  /** Rose-purple for warnings and risk hints. */
  warning: string;
  /** Input box rounded top border + `❯` chrome (official promptBorder). */
  promptBorder: string;
  /** `!` shell-mode border + prompt (official bashBorder pink). */
  bashBorder: string;
  /** Permission dialogs and their divider. */
  permission: string;
  /** Soft lavender title, divider and selection in asking dialogs. */
  promptAccent: string;
  /** Startup banner colors stay explicit instead of relying on terminal dim. */
  bannerText: string;
  bannerMuted: string;
  bannerWelcome: string;
  /** Dim chrome replacement where dimColor can't be threaded (official subtle). */
  subtle: string;
  /** Permission mode colors. */
  modeColors: Record<string, string>;
}

const DARK: PaletteShape = {
  text: "#d4d4d4",
  userText: "#ffffff",
  userBackground: "#383838",
  secondary: "#999999",
  muted: "#707070",
  inlineCode: "#b1b9f9",
  diffAddedBg: "#002800",
  diffRemovedBg: "#380000",
  syntax: {
    keyword: "#ff0087",
    built_in: "#94c6a1",
    type: "#bfabe3",
    literal: "#ae81ff",
    number: "#ae81ff",
    string: "#d5adc8",
    symbol: "#d5adc8",
    regexp: "#d5adc8",
    variable: "#f8f8f2",
    attribute: "#94c6a1",
    tag: "#ff0087",
    name: "#94c6a1",
    title: "#94c6a1",
    section: "#94c6a1",
    function: "#94c6a1",
    comment: "#91909d",
    doctag: "#91909d",
    meta: "#999999",
  },
  accent: "#d77757",
  accentBright: "#f59575",
  command: "#a9a0d2",
  commandSelected: "#b1b9f9",
  /** Claude Code dark success green rgb(78,186,101). */
  success: "#4EBA65",
  toolMutating: "#CCA3C2",
  error: "#f7768e",
  warning: "#d5a0bc",
  promptBorder: "#999999",
  bashBorder: "#ff0087",
  permission: "#b1b9f9",
  promptAccent: "#b1b9f9",
  bannerText: "#cccccc",
  bannerMuted: "#999999",
  bannerWelcome: "#f2f2f2",
  subtle: "#afafaf",
  modeColors: {
    default: "#afafaf",
    acceptEdits: "#c59acb",
    bypassPermissions: "#f7768e",
    plan: "#aaa1d6",
  },
};

const LIGHT: PaletteShape = {
  text: "#242424",
  userText: "#242424",
  userBackground: "#e5e5e5",
  secondary: "#595959",
  muted: "#707070",
  inlineCode: "#4b50a8",
  diffAddedBg: "#daf0da",
  diffRemovedBg: "#f9dddd",
  syntax: {
    keyword: "#af005f",
    built_in: "#326947",
    type: "#624882",
    literal: "#7040a0",
    number: "#7040a0",
    string: "#78476f",
    symbol: "#78476f",
    regexp: "#78476f",
    variable: "#242424",
    attribute: "#326947",
    tag: "#af005f",
    name: "#326947",
    title: "#326947",
    section: "#326947",
    function: "#326947",
    comment: "#666473",
    doctag: "#666473",
    meta: "#595959",
  },
  accent: "#d77757", // brand orange reads on both
  accentBright: "#d76d47", // shimmer darkened for light backgrounds
  command: "#62548e",
  commandSelected: "#4b50a8",
  success: "#2c7a39", // official light rgb(44,122,57)
  toolMutating: "#79456C",
  error: "#ab2b3f", // official rgb(171,43,63)
  warning: "#824569",
  promptBorder: "#6e6e6e",
  bashBorder: "#d0006f",
  permission: "#4b50a8",
  promptAccent: "#4b50a8",
  bannerText: "#242424",
  bannerMuted: "#595959",
  bannerWelcome: "#242424",
  subtle: "#595959",
  modeColors: {
    default: "#595959",
    acceptEdits: "#785086",
    bypassPermissions: "#ab2b3f",
    plan: "#5b5189",
  },
};

/** Live palette — see the header note. Initialized dark (the default theme). */
export const palette: PaletteShape = { ...DARK, modeColors: { ...DARK.modeColors } };

/** Chalk formatters resolve the current theme on each use. */
export const terminalColors = {
  get highlight() {
    return chalk.level === 1 ? chalk.magentaBright : chalk.hex(palette.promptAccent);
  },
  get warning() {
    return chalk.level === 1 ? chalk.magenta : chalk.hex(palette.warning);
  },
};

let activeTheme: ThemeName = "dark";

/** Switch the live palette. Unknown names fall back to dark. */
export function applyTheme(name: string): ThemeName {
  const next: ThemeName = name === "light" ? "light" : "dark";
  const src = next === "light" ? LIGHT : DARK;
  palette.text = src.text;
  palette.userText = src.userText;
  palette.userBackground = src.userBackground;
  palette.secondary = src.secondary;
  palette.muted = src.muted;
  palette.inlineCode = src.inlineCode;
  palette.diffAddedBg = src.diffAddedBg;
  palette.diffRemovedBg = src.diffRemovedBg;
  palette.syntax = { ...src.syntax };
  palette.accent = src.accent;
  palette.accentBright = src.accentBright;
  palette.command = src.command;
  palette.commandSelected = src.commandSelected;
  palette.success = src.success;
  palette.toolMutating = src.toolMutating;
  palette.error = src.error;
  palette.warning = src.warning;
  palette.promptBorder = src.promptBorder;
  palette.bashBorder = src.bashBorder;
  palette.permission = src.permission;
  palette.promptAccent = src.promptAccent;
  palette.bannerText = src.bannerText;
  palette.bannerMuted = src.bannerMuted;
  palette.bannerWelcome = src.bannerWelcome;
  palette.subtle = src.subtle;
  palette.modeColors = { ...src.modeColors };
  activeTheme = next;
  return next;
}

export function currentTheme(): ThemeName {
  return activeTheme;
}

/** Official permission-mode footer symbols (acceptEdits/bypass share ⏵⏵) —
 *  glyphs live in figures.ts, the mode→glyph mapping here. */
export const MODE_SYMBOLS: Record<string, string> = {
  acceptEdits: FAST_FORWARD,
  bypassPermissions: FAST_FORWARD,
  plan: PAUSE,
};

/** Return the badge color for a permission mode. Falls back to subtle for unknown modes. */
export function modeColor(mode: string): string {
  return palette.modeColors[mode] ?? palette.subtle;
}

/** Short friendly badge labels for permission modes — enum names like
 *  "bypassPermissions" read as identifiers, not UI copy. */
const MODE_LABELS: Record<string, string> = {
  default: "default",
  acceptEdits: "accept edits",
  bypassPermissions: "bypass permissions",
  plan: "plan mode",
};

/** Friendly label for a permission mode. Falls back to the raw name. */
export function modeLabel(mode: string): string {
  return MODE_LABELS[mode] ?? mode;
}

/** The official footer mode indicator, e.g. "⏸ plan mode on". Default mode
 *  renders nothing in the official client — callers skip it (returns null). */
export function modeFooterText(mode: string): string | null {
  if (mode === "default") return null;
  return `${MODE_SYMBOLS[mode] ?? ""} ${modeLabel(mode)} on`.trim();
}

export type PaletteColor = (typeof palette)[keyof typeof palette];
