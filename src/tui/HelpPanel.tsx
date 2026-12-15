// ============================================================
// HelpPanel — keyboard shortcuts + permission mode reference overlay
// ============================================================
// Triggered by pressing "?" in the main App. Shows the global shortcuts and
// the permission-mode cycle, and dismisses on Esc or Enter.
//
// Two invariants this panel must keep, because it is the list users trust:
//   1. Every row maps to a live handler. Documented-but-unimplemented keys
//      ("← agents", mouse-wheel scroll) must not reappear here.
//   2. The mode list comes from PERMISSION_MODE_CYCLE — the same constant the
//      Shift+Tab handler in store.ts cycles — so the panel can never again
//      disagree with the key it documents (it previously listed the stale
//      default→acceptEdits→bypassPermissions→plan order while the shortcut row
//      directly beneath it printed the correct one).
//
// All copy is in i18n.ts (en + zh-CN). Key-column labels stay literal: they
// are key names, not prose.
// ============================================================

import { Box, Text, useInput } from "ink";
import { useRef, useState } from "react";
import { t } from "./i18n.js";
import { customShortcutHelp, shortcutHelp } from "./keybindings/help.js";
import { wrapVisualLines } from "./live-window.js";
import { PERMISSION_MODE_CYCLE } from "./store.js";
import { padAligned, visualWidth } from "./terminal-width.js";
import { palette } from "./theme.js";
import { useTerminalSize } from "./useTerminalSize.js";

/** Mode display name (the identifier users pass to /mode) → its description. */
const MODE_DESC_KEYS: Record<string, string> = {
  default: "ui.help.mode.default",
  acceptEdits: "ui.help.mode.acceptEdits",
  plan: "ui.help.mode.plan",
  bypassPermissions: "ui.help.mode.bypassPermissions",
};

export interface HelpLine {
  label: string;
  description: string;
  color: string;
  heading?: boolean;
}

/** Explicit display rows keep columns aligned and make every wrapped line scrollable. */
export function helpLines(
  contentWidth: number,
  currentMode: string,
  overrides: Array<[string, string]> = [],
): HelpLine[] {
  const shortcuts = shortcutHelp();
  const keyCol = Math.max(...[...shortcuts, ...overrides].map(([key]) => visualWidth(key))) + 3;
  const labelWidth = Math.min(keyCol, Math.max(8, Math.floor(contentWidth * 0.45)));
  const descriptionWidth = Math.max(1, contentWidth - labelWidth - 2);
  const lines: HelpLine[] = [];
  const heading = (key: string) => {
    for (const description of wrapVisualLines(t(key), contentWidth)) {
      lines.push({ label: "", description, color: palette.promptAccent, heading: true });
    }
  };
  const row = (label: string, description: string, color: string) => {
    const labels = wrapVisualLines(label, labelWidth);
    const descriptions = wrapVisualLines(description, descriptionWidth);
    for (let i = 0; i < Math.max(labels.length, descriptions.length); i++) {
      const left = labels[i] ?? "";
      lines.push({
        label: padAligned(left, visualWidth(left), labelWidth) + "  ",
        description: descriptions[i] ?? "",
        color,
      });
    }
  };
  const spacer = () => lines.push({ label: "", description: "", color: palette.secondary });
  heading("ui.help.section.shortcuts");
  for (const [keys, description] of shortcuts) {
    row(`  ${keys}`, description, palette.promptAccent);
  }
  if (overrides.length > 0) {
    spacer();
    heading("ui.help.section.custom");
    for (const [keys, description] of overrides)
      row(`  ${keys}`, description, palette.promptAccent);
  }
  spacer();
  heading("ui.help.section.modes");
  for (const mode of PERMISSION_MODE_CYCLE) {
    row(
      `  ${mode === currentMode ? "❯ " : "  "}${mode}`,
      t(MODE_DESC_KEYS[mode] ?? mode),
      mode === currentMode ? palette.promptAccent : palette.secondary,
    );
  }
  return lines;
}

export function HelpPanel({
  currentMode,
  onClose,
  maxHeight,
}: {
  currentMode: string;
  onClose: () => void;
  maxHeight?: number;
}) {
  const { columns, rows } = useTerminalSize();
  const width = Math.max(16, Math.min(columns - 2, 140));
  const [overrides] = useState(customShortcutHelp);
  const lines = helpLines(width - 4, currentMode, overrides);
  const visibleRows = Math.min(lines.length, Math.max(1, (maxHeight ?? rows - 4) - 6));
  const maxOffset = Math.max(0, lines.length - visibleRows);
  const [offset, setOffset] = useState(0);
  const offsetRef = useRef(0);
  const start = Math.min(offset, maxOffset);
  const scrollable = maxOffset > 0;
  useInput((input, key) => {
    if (key.escape || key.return) return onClose();
    let next = Math.min(offsetRef.current, maxOffset);
    if (key.upArrow) next--;
    else if (key.downArrow) next++;
    else if (key.pageUp || (key.ctrl && input === "b")) next -= visibleRows;
    else if (key.pageDown || (key.ctrl && input === "f")) next += visibleRows;
    else if (key.home) next = 0;
    else if (key.end) next = maxOffset;
    else return;
    next = Math.max(0, Math.min(next, maxOffset));
    offsetRef.current = next;
    setOffset(next);
  });

  return (
    <Box justifyContent="center">
      <Box
        flexDirection="column"
        borderStyle="round"
        borderColor={palette.promptAccent}
        paddingX={1}
        width={width}
      >
        <Box justifyContent="center" marginBottom={1}>
          <Text bold color={palette.promptAccent}>
            {t("ui.help.title")}
            {scrollable ? ` ${start + 1}-${start + visibleRows}/${lines.length}` : ""}
          </Text>
        </Box>

        <Box flexDirection="column" height={visibleRows} flexShrink={0}>
          {lines.slice(start, start + visibleRows).map((line, i) => (
            <Text key={start + i}>
              <Text color={line.color} bold={line.heading}>
                {line.label}
              </Text>
              <Text
                color={line.heading ? palette.promptAccent : palette.secondary}
                bold={line.heading}
              >
                {line.description || (line.label ? "" : " ")}
              </Text>
            </Text>
          ))}
        </Box>

        <Box justifyContent="center" marginTop={1}>
          <Text color={palette.secondary}>
            {scrollable ? "↑↓ · " : ""}
            {t("ui.help.close")}
          </Text>
        </Box>
      </Box>
    </Box>
  );
}
