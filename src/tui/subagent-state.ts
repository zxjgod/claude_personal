export type SubagentStatus = "starting" | "running" | "completed" | "failed" | "stopped";

export interface SubagentRow {
  id: string;
  parentId?: string;
  name: string;
  role: string;
  task: string;
  todo?: string;
  jobId?: string;
  status: SubagentStatus;
  startedAt: number;
  tokens?: number;
  usage?: import("../types.js").SubagentUsage;
  endedAt?: number;
  reason?: string;
  report?: string;
  stop?: () => void;
  stopping?: boolean;
  approvals: number;
  dismissed?: boolean;
}

export const SUBAGENT_HINT_MS = 30_000;
export function inlineSubagentLimit(height: number): number {
  return Math.max(1, Math.min(8, height - 14));
}

export function subagentRoleLabel(role: string): string {
  if (role === "general") return "general-purpose";
  if (role === "code-explorer") return "Explore";
  if (role === "plan") return "Plan";
  return role;
}

export function inlineSubagentRows(rows: readonly SubagentRow[], now: number): SubagentRow[] {
  return rows.filter(
    (row) =>
      !row.endedAt ||
      (row.status !== "completed" && !row.dismissed && now - row.endedAt < SUBAGENT_HINT_MS),
  );
}

export function rowsByDelegation(rows: readonly SubagentRow[]) {
  const ids = new Set(rows.map(({ id }) => id));
  const children = new Map<string | undefined, SubagentRow[]>();
  for (const row of rows) {
    const parent = row.parentId && ids.has(row.parentId) ? row.parentId : undefined;
    const group = children.get(parent) ?? [];
    group.push(row);
    children.set(parent, group);
  }
  const ordered: Array<{ row: SubagentRow; depth: number; descendants: number }> = [];
  const visit = (parent: string | undefined, depth: number) => {
    for (const row of children.get(parent) ?? []) {
      const entry = { row, depth, descendants: 0 };
      const index = ordered.push(entry) - 1;
      visit(row.id, depth + 1);
      entry.descendants = ordered.length - index - 1;
    }
  };
  visit(undefined, 0);
  return ordered;
}

export function inlineSubagentGroups(rows: readonly SubagentRow[], now: number) {
  return rowsByDelegation(inlineSubagentRows(rows, now)).filter(({ depth }) => depth === 0);
}

export function recentSubagentSuccess(rows: readonly SubagentRow[], now: number): boolean {
  return rows.some(
    (row) =>
      row.status === "completed" &&
      !row.dismissed &&
      !!row.endedAt &&
      now - row.endedAt < SUBAGENT_HINT_MS,
  );
}
