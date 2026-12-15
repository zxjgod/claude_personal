import { t } from "../i18n.js";
import { EXIT_DOUBLE_PRESS_MS } from "../store.js";
import { sanitizeTerminalText } from "../terminal-width.js";
import { chordToString, loadUserBindings, parseBindings } from "./index.js";

const SHORTCUTS: Array<[keys: string, descriptionKey: string, params?: Record<string, number>]> = [
  ["Shift+Tab / Alt+M", "modeCycle"],
  ["Esc / Ctrl+C", "interrupt"],
  ["Ctrl+D", "exit", { ms: EXIT_DOUBLE_PRESS_MS }],
  ["Esc Esc", "rewind"],
  ["Ctrl+O", "verbose"],
  ["Ctrl+R", "history"],
  ["Ctrl+S", "stash"],
  ["Ctrl+G", "editor"],
  ["Ctrl+T", "todos"],
  ["Ctrl+L", "clear"],
  ["Alt+P / Alt+T", "model"],
  ["Alt+A", "subagents"],
  ["!", "bash"],
  ["#", "memory"],
  ["Ctrl/Alt+V", "image"],
  ["?", "help"],
  ["/", "slash"],
  ["@path", "at"],
  ["↑ / ↓", "arrows"],
  ["Ctrl+← / Ctrl+→", "word"],
  ["Enter", "submit"],
  ["Ctrl+J / \\ + Enter", "newline"],
  ["Tab", "complete"],
  ["← / →", "cursor"],
  ["Home/End · Ctrl+A/E", "lineEnds"],
  ["PgUp", "pgup"],
  ["/ n N { }", "viewerKeys"],
  ["v", "viewerEditor"],
  ["PgUp/PgDn · Ctrl+B/F", "fsScroll"],
  ["Ctrl+End / G", "fsBottom"],
];

export function shortcutHelp(): Array<[string, string]> {
  return SHORTCUTS.map(([keys, key, params]) => [keys, t(`ui.help.shortcut.${key}`, params)]);
}

export function customShortcutHelp(): Array<[string, string]> {
  const bindings = loadUserBindings();
  if (!bindings?.length) return [];
  return parseBindings(bindings).map(({ chord, action, context }) => [
    chordToString(chord),
    `[${sanitizeTerminalText(context)}] ${action === null ? t("ui.help.unbound") : sanitizeTerminalText(action)}`,
  ]);
}
