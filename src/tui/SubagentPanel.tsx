import { Box, Text, useInput } from "ink";
import { useEffect, useRef, useState } from "react";
import type { SubagentUsage } from "../types.js";
import { t } from "./i18n.js";
import { wrapVisualLines } from "./live-window.js";
import { nextOffset } from "./SessionPicker.js";
import { formatDuration, formatUsd } from "./session-stats.js";
import { formatTokens } from "./spinner-core.js";
import type { Overlay, TuiStore } from "./store.js";
import {
  inlineSubagentGroups,
  inlineSubagentLimit,
  recentSubagentSuccess,
  rowsByDelegation,
  SUBAGENT_HINT_MS,
  type SubagentRow,
} from "./subagent-state.js";
import { padAligned, sanitizeTerminalText, truncateVisual, visualWidth } from "./terminal-width.js";
import { palette } from "./theme.js";
import { useStoreField, useStoreSelector } from "./useStoreSelector.js";
import { useTerminalSize } from "./useTerminalSize.js";

function useAgentClock(rows: readonly SubagentRow[]): number {
  const [now, setNow] = useState(Date.now);
  const ticking = rows.some(
    (row) => row.endedAt === undefined || (!row.dismissed && now - row.endedAt < SUBAGENT_HINT_MS),
  );
  useEffect(() => {
    if (!ticking) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [ticking]);
  return now;
}

function rowStatus(row: SubagentRow): string {
  if (row.endedAt === undefined && row.stopping) return "stopping";
  if (row.endedAt === undefined && row.approvals > 0) return "approval";
  return row.status;
}

function singleLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function usageLines(usage?: SubagentUsage): string[] {
  if (!usage) return [];
  const lines = [t("ui.subagents.usageCalls", { n: usage.calls })];
  if (usage.calls > usage.unreported) {
    lines.push(
      t("ui.subagents.usageTokens", { input: usage.input, output: usage.output }),
      t("ui.subagents.usageCache", { read: usage.cacheRead, write: usage.cacheWrite }),
    );
  }
  if (usage.unreported) lines.push(t("ui.subagents.usageMissing", { n: usage.unreported }));
  if (usage.calls > usage.unreported)
    lines.push(
      t("ui.subagents.usageFresh", {
        n: Math.max(0, usage.input - usage.cacheRead - usage.cacheWrite),
        summaries: usage.summaries ?? 0,
      }),
    );
  if (usage.costUsd !== undefined)
    lines.push(t("ui.subagents.usageCost", { cost: formatUsd(usage.costUsd) }));
  if (usage.remainingCalls !== undefined || usage.remainingTokens !== undefined)
    lines.push(
      t("ui.subagents.sharedRemaining", {
        calls: usage.remainingCalls ?? "∞",
        tokens: usage.remainingTokens ?? "∞",
      }),
    );
  for (const read of usage.repeatedReads ?? [])
    lines.push(
      t("ui.subagents.repeatedRead", {
        file: singleLine(sanitizeTerminalText(read.path)),
        n: read.count,
      }),
    );
  return lines;
}

function statusColor(status: string): string {
  if (status === "completed") return palette.success;
  if (status === "failed") return palette.error;
  if (status === "approval" || status === "stopping" || status === "stopped")
    return palette.warning;
  return palette.secondary;
}

function elapsedTime(row: SubagentRow, now: number): string {
  return formatDuration(Math.max(0, (row.endedAt ?? now) - row.startedAt));
}

function fitColumn(value: string, width: number): string {
  const clipped = truncateVisual(value, width);
  return padAligned(clipped, visualWidth(clipped), width);
}

function StatusRow({
  row,
  depth,
  now,
  width,
  selected,
}: {
  row: SubagentRow;
  depth: number;
  now: number;
  width: number;
  selected?: boolean;
}) {
  const status = rowStatus(row);
  const icon =
    status === "completed" ? "✓" : status === "failed" ? "×" : status === "stopped" ? "■" : "●";
  const indent = depth ? `${"  ".repeat(Math.min(depth - 1, 5))}↳ ` : "";
  const prefix = `${selected ? "› " : "  "}${indent}${icon} `;
  const suffix = ` · ${t(`ui.subagents.${status}`)} · ${elapsedTime(row, now)}`;
  const name = truncateVisual(
    singleLine(row.name),
    Math.max(1, width - visualWidth(prefix + suffix)),
  );
  const task = singleLine(row.todo ?? row.task);
  const summary = prefix + name;
  const description = task ? `${suffix} · ${task}` : suffix;
  return (
    <Text wrap="truncate-end">
      <Text color={selected ? palette.promptAccent : statusColor(status)}>{prefix}</Text>
      <Text color={selected ? palette.promptAccent : palette.text} bold={selected}>
        {name}
      </Text>
      <Text color={palette.secondary}>
        {truncateVisual(description, width - visualWidth(summary))}
      </Text>
    </Text>
  );
}

/** Session overview below the prompt footer, shared by both layouts. */
export function SubagentActivity({ store }: { store: TuiStore }) {
  const rows = useStoreField(store, "subagents");
  const visible = useStoreSelector(store, (s) => !s.showHelp && !s.overlay && !s.reviewing);
  return visible && rows.length > 0 ? <SubagentOverview rows={rows} /> : null;
}

function SubagentOverview({ rows }: { rows: readonly SubagentRow[] }) {
  const now = useAgentClock(rows);
  const { columns, rows: height } = useTerminalSize();
  const groups = inlineSubagentGroups(rows, now);
  const finished = recentSubagentSuccess(rows, now);
  if (!groups.length && !finished) return null;
  const limit = inlineSubagentLimit(height);
  const remaining = Math.max(0, groups.length - limit);
  const width = Math.max(0, columns - 5);
  const entries = groups.slice(0, limit).map(({ row, descendants }) => {
    const status = rowStatus(row);
    const marker = status === "failed" ? "×" : status === "stopped" ? "■" : "○";
    const role = singleLine(row.role || row.name);
    const label = `${marker} ${role}${descendants ? ` (+${descendants})` : ""}`;
    const time = elapsedTime(row, now);
    const usage =
      row.tokens === undefined
        ? ""
        : ` · ${t("ui.subagents.tokens", { n: formatTokens(row.tokens) })}`;
    const task = singleLine(row.todo ?? row.task);
    const detail =
      status === "running" ? task : [t(`ui.subagents.${status}`), task].filter(Boolean).join(" · ");
    return { id: row.id, label, time, usage, detail, status };
  });
  const labelWidth = Math.min(
    30,
    Math.floor(width / 2),
    Math.max(0, ...entries.map((e) => visualWidth(e.label))),
  );
  const timeWidth = Math.max(0, ...entries.map((e) => visualWidth(e.time)));
  const usageWidth = Math.max(0, ...entries.map((e) => visualWidth(e.time + e.usage)));
  const metricsBudget = width - labelWidth - 16;
  const showUsage = usageWidth <= metricsBudget;
  const metricsWidth = showUsage ? usageWidth : timeWidth <= metricsBudget ? timeWidth : 0;
  const detailWidth = Math.max(0, width - labelWidth - 2 - (metricsWidth ? metricsWidth + 2 : 0));
  return (
    <Box flexDirection="column" paddingX={2}>
      {groups.length > 0 && (
        <Text wrap="truncate-end" color={palette.text}>
          <Text bold>● main</Text>
          <Text color={palette.secondary}>{`  ·  ${t("ui.subagents.detailsHint")}`}</Text>
        </Text>
      )}
      {entries.map(({ id, label, time, usage, detail, status }) => {
        const metrics = showUsage ? time + usage : time;
        return (
          <Text key={id} wrap="truncate-end">
            <Text color={statusColor(status)}>{fitColumn(label, labelWidth)}</Text>
            <Text color={palette.text}>{`  ${fitColumn(detail, detailWidth)}`}</Text>
            {metricsWidth > 0 && (
              <Text color={palette.secondary}>
                {`  ${padAligned(metrics, visualWidth(metrics), metricsWidth, "right")}`}
              </Text>
            )}
          </Text>
        );
      })}
      {(remaining > 0 || !groups.length) && (
        <Text color={palette.secondary}>
          {truncateVisual(
            remaining
              ? t("ui.subagents.activityHint", { n: remaining })
              : t("ui.subagents.completedHint"),
            width,
          )}
        </Text>
      )}
    </Box>
  );
}

export function SubagentPanel({
  store,
  overlay,
}: {
  store: TuiStore;
  overlay: Extract<Overlay, { kind: "subagentPanel" }>;
}) {
  const rows = useStoreField(store, "subagents");
  const ordered = rowsByDelegation(rows);
  const now = useAgentClock(rows);
  const { columns, rows: height } = useTerminalSize();
  const width = Math.max(1, columns - 7);
  const windowSize = Math.max(1, Math.min(8, height - 10));
  const [focus, setFocus] = useState<{ id?: string; detail?: string; offset: number }>({
    offset: 0,
  });
  const cursor = useRef(focus);
  const setCursor = (value: typeof focus) => {
    cursor.current = value;
    setFocus(value);
  };
  const selection = Math.max(
    0,
    ordered.findIndex(({ row }) => row.id === focus.id),
  );
  const selected = ordered[selection]?.row;
  const detail = rows.find((row) => row.id === focus.detail);
  const body = detail
    ? [
        `${t("ui.subagents.agentId")} ${singleLine(sanitizeTerminalText(detail.id))}${detail.jobId ? ` · ${detail.jobId}` : ""}`,
        ...usageLines(detail.usage),
        ...(detail.role !== detail.name ? [singleLine(detail.role)] : []),
        ...detail.task.split(/\r?\n/),
        ...(detail.report ? ["", t("ui.subagents.report"), ...detail.report.split(/\r?\n/)] : []),
        ...(detail.reason && detail.reason !== "end_turn" ? ["", singleLine(detail.reason)] : []),
      ].flatMap((line) => wrapVisualLines(line.replaceAll("\t", "  "), width))
    : [];
  const detailRows = Math.max(1, height - 11);
  const start = nextOffset(selection, focus.offset, windowSize);
  useInput((input, key) => {
    if (store.getSnapshot().overlay?.kind !== "subagentPanel") return;
    const current = cursor.current;
    const rowIndex = Math.max(
      0,
      ordered.findIndex(({ row }) => row.id === current.id),
    );
    const row = ordered[rowIndex]?.row;
    if (key.escape) {
      if (current.detail) setCursor({ id: row?.id, offset: nextOffset(rowIndex, 0, windowSize) });
      else overlay.resolve();
      return;
    }
    if (!key.ctrl && !key.meta && input === "x") {
      const id = current.detail ?? row?.id;
      if (id) store.stopOrDismissSubagent(id);
      return;
    }
    if (current.detail) {
      const delta = key.upArrow
        ? -1
        : key.downArrow
          ? 1
          : key.pageUp
            ? -detailRows
            : key.pageDown
              ? detailRows
              : 0;
      if (delta)
        setCursor({
          ...current,
          offset: Math.max(0, Math.min(current.offset + delta, body.length - detailRows)),
        });
    } else if (key.return && row) {
      setCursor({ id: row.id, detail: row.id, offset: 0 });
    } else if (ordered.length) {
      const delta = key.upArrow
        ? -1
        : key.downArrow
          ? 1
          : key.pageUp
            ? -windowSize
            : key.pageDown
              ? windowSize
              : 0;
      if (delta) {
        const index = Math.max(0, Math.min(rowIndex + delta, ordered.length - 1));
        setCursor({
          id: ordered[index]?.row.id,
          offset: nextOffset(index, current.offset, windowSize),
        });
      }
    }
  });
  const offset = Math.min(focus.offset, Math.max(0, body.length - detailRows));
  return (
    <Box
      flexDirection="column"
      borderStyle="single"
      borderColor={palette.promptAccent}
      paddingX={1}
    >
      <Text bold color={palette.promptAccent}>
        {t("ui.subagents.title")}
      </Text>
      {detail ? (
        <>
          <StatusRow row={detail} depth={0} now={now} width={width} />
          {body.slice(offset, offset + detailRows).map((line, index) => (
            <Text key={offset + index}>{line}</Text>
          ))}
          {body.length > detailRows && (
            <Text
              dimColor
            >{`${offset + 1}–${Math.min(offset + detailRows, body.length)} / ${body.length}`}</Text>
          )}
        </>
      ) : (
        <>
          {ordered.length === 0 && <Text dimColor>{t("ui.subagents.empty")}</Text>}
          {ordered.slice(start, start + windowSize).map(({ row, depth }) => (
            <StatusRow
              key={row.id}
              row={row}
              depth={depth}
              now={now}
              width={width}
              selected={row.id === selected?.id}
            />
          ))}
          {ordered.length > windowSize && (
            <Text
              dimColor
            >{`${start + 1}–${Math.min(start + windowSize, ordered.length)} / ${ordered.length}`}</Text>
          )}
        </>
      )}
      <Text dimColor>
        {truncateVisual(t(detail ? "ui.subagents.detailKeys" : "ui.subagents.listKeys"), width)}
      </Text>
    </Box>
  );
}
