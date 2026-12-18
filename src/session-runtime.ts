import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { restoreGoal, sessionGoal } from "./goal-runtime.js";
import { restoreLoop, saveLoop } from "./loop-runtime.js";
import {
  bindTaskIdAllocator,
  clearTasks,
  listTasks,
  reconcileTaskDependencies,
  restoreStructuredTasks,
  type StructuredTask,
} from "./structured-tasks.js";
import {
  bindTeamTurnStorage,
  listAgents,
  readTeamMember,
  restoreTeam,
  type TeamAgent,
} from "./team.js";
import { listScheduledJobs, restoreSessionJobs } from "./tools/extended/cron-shared.js";
import {
  bindSessionInputStorage,
  enqueueScheduledInput,
  type PendingScheduledInput,
  pendingSessionInputs,
  SCHEDULE_INPUT_RETENTION_MS,
  scheduledInputKey,
} from "./tools/extended/schedule-scope.js";
import { listWakeupJobs, restoreWakeups } from "./tools/extended/schedule-wakeup.js";
import {
  bindJobIdAllocator,
  type Job,
  listJobs,
  ownsBackgroundJob,
  restoreJobs,
  trimSettledJobs,
} from "./tools/job-store.js";
import type { Message } from "./types.js";
import { atomicWriteFile, withFileLock } from "./utils/file-lock.js";
import { processIsAlive } from "./utils/owned-process.js";
import { ccrPath } from "./workspace-config.js";

type StoredTask = Omit<StructuredTask, "createdAt" | "updatedAt"> & {
  createdAt: string;
  updatedAt: string;
};
const taskBaselines = new Map<string, StoredTask[]>();
type StoredJob = Omit<Job, "settled" | "resolveSettled" | "kill">;
const jobBaselines = new Map<string, Map<string, Job["status"]>>();
const queueBaselines = new Map<string, Set<string>>();
type StoredTeamMember = Omit<TeamAgent, "scope">;
interface TeamMemberRevision {
  instance: string | number;
  fingerprint: string;
}
const teamBaselines = new Map<string, Map<string, TeamMemberRevision>>();

function runtimePath(root: string, sessionId: string): string {
  return path.resolve(root, ".claude", "session-runtime", `${sessionId}.json`);
}

function serialize(value: unknown): string {
  return JSON.stringify(value, (_key, entry) =>
    typeof entry === "bigint" ? String(entry) : entry,
  );
}

/** null is a missing snapshot. undefined indicates an invalid snapshot. */
function readRuntime(file: string): Record<string, unknown> | null | undefined {
  try {
    const value = JSON.parse(fs.readFileSync(file, "utf8"));
    return value?.version === 1 ? value : undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

function storedTasks(value: unknown): StoredTask[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((entry) => entry && typeof entry.id === "string" && typeof entry.subject === "string")
    .map((entry) => ({ ...entry, blocks: Array.isArray(entry.blocks) ? entry.blocks : [] }));
}

function snapshotTasks(sessionId: string): StoredTask[] {
  return JSON.parse(serialize(listTasks(sessionId)));
}

function rememberTasks(file: string, tasks: StoredTask[]): void {
  if (tasks.length > 0) taskBaselines.set(file, tasks);
  else taskBaselines.delete(file);
}

function snapshotTeam(sessionId: string): StoredTeamMember[] {
  return listAgents(sessionId).map(({ scope: _scope, ...agent }) => agent);
}

function teamMemberInstance(member: StoredTeamMember): string | number {
  return (typeof member.instanceId === "string" ? member.instanceId : member.createdAt) ?? 0;
}

function teamRevisions(members: StoredTeamMember[]): Map<string, TeamMemberRevision> {
  return new Map(members.map((member) => [member.id, teamRevision(member)]));
}

function teamRevision(member: StoredTeamMember): TeamMemberRevision {
  return {
    instance: teamMemberInstance(member),
    fingerprint: createHash("sha256").update(serialize(member)).digest("hex"),
  };
}

function rememberTeam(file: string, revisions: Map<string, TeamMemberRevision>): void {
  if (revisions.size) teamBaselines.set(file, revisions);
  else teamBaselines.delete(file);
}

function storedTeam(disk: unknown): Map<string, StoredTeamMember> {
  const stored: StoredTeamMember[] = Array.isArray(disk)
    ? disk.filter(
        (entry) =>
          entry &&
          typeof entry.id === "string" &&
          typeof entry.role === "string" &&
          Array.isArray(entry.messages),
      )
    : [];
  return new Map(stored.map((member) => [member.id, member]));
}

interface TeamTurnOwner {
  pid: number;
  token: string;
  stopRequested?: boolean;
}

function teamTurnOwners(value: unknown): Map<string, TeamTurnOwner> {
  const owners = new Map<string, TeamTurnOwner>();
  if (Array.isArray(value)) {
    for (const entry of value) {
      if (!Array.isArray(entry) || typeof entry[0] !== "string") continue;
      const owner = entry[1];
      if (Number.isSafeInteger(owner?.pid) && owner.pid > 0 && typeof owner.token === "string")
        owners.set(entry[0], owner);
    }
  }
  return owners;
}

function teamOwnerElsewhere(owner: { pid: number } | undefined): boolean {
  return !!owner && owner.pid !== process.pid && processIsAlive(owner.pid);
}

function mergeTeam(
  file: string,
  disk: Record<string, unknown> | null | undefined,
  local: StoredTeamMember[],
  revisions: Map<string, TeamMemberRevision>,
) {
  const merged = storedTeam(disk?.team);
  const owners = teamTurnOwners(disk?.teamTurnOwners);
  // A live turn owns its checkpoint, including during ordinary saves by its parent.
  const held = new Set(
    [...owners].filter(([, owner]) => processIsAlive(owner.pid)).map(([id]) => id),
  );
  const before = teamBaselines.get(file);
  for (const [id, prior] of before ?? []) {
    const member = merged.get(id);
    if (
      !revisions.has(id) &&
      member &&
      teamMemberInstance(member) === prior.instance &&
      !held.has(id)
    )
      merged.delete(id);
  }
  for (const member of local) {
    const prior = before?.get(member.id);
    const current = revisions.get(member.id);
    if (!current) throw new Error(`Team revision missing for ${member.id}`);
    if (prior?.fingerprint === current.fingerprint || held.has(member.id)) continue;
    const persisted = merged.get(member.id);
    // An edit to an old member can't replace a newer instance or undo deletion.
    if (persisted && teamMemberInstance(persisted) !== (prior ?? current).instance) continue;
    if (!persisted && prior?.instance === current.instance) continue;
    merged.set(member.id, member);
  }
  const observed = new Map(revisions);
  for (const id of held) {
    const prior = before?.get(id);
    if (prior) observed.set(id, prior);
    else observed.delete(id);
  }
  return { members: [...merged.values()], observed };
}

function bindPersistentTeamTurns(file: string, sessionId: string): void {
  bindTeamTurnStorage(sessionId, {
    heldElsewhere: (id) =>
      teamOwnerElsewhere(teamTurnOwners(readRuntime(file)?.teamTurnOwners).get(id)),
    inspect: (agent) => {
      const disk = readRuntime(file);
      const persisted = storedTeam(disk?.team).get(agent.id);
      if (!persisted || teamMemberInstance(persisted) !== teamMemberInstance(agent)) return;
      const member = readTeamMember(persisted);
      if (!member) return;
      const owner = teamTurnOwners(disk?.teamTurnOwners).get(agent.id);
      if (persisted.status === "running" && owner && processIsAlive(owner.pid)) {
        member.status = "running";
        member.error = owner.stopRequested
          ? "Stop requested. Waiting for the owning process."
          : undefined;
      }
      return member;
    },
    requestStop: (agent) =>
      withFileLock(file, () => {
        const disk = readRuntime(file);
        if (disk === undefined) throw new Error("Invalid session runtime; refusing Team stop");
        const owners = teamTurnOwners(disk?.teamTurnOwners);
        const owner = owners.get(agent.id);
        if (!owner || !teamOwnerElsewhere(owner)) return false;
        const persisted = storedTeam(disk?.team).get(agent.id);
        if (!persisted || teamMemberInstance(persisted) !== teamMemberInstance(agent))
          throw new Error(
            `Agent "${agent.id}" changed in another process. Resume before stopping it.`,
          );
        if (!owner.stopRequested) {
          owners.set(agent.id, { ...owner, stopRequested: true });
          atomicWriteFile(file, serialize({ ...disk, teamTurnOwners: [...owners] }));
        }
        return true;
      }),
    begin: (agent, input) =>
      withFileLock(file, () => {
        const disk = readRuntime(file);
        if (disk === undefined) throw new Error("Invalid session runtime; refusing Team turn");
        const members = storedTeam(disk?.team);
        const owners = teamTurnOwners(disk?.teamTurnOwners);
        const owner = owners.get(agent.id);
        if (owner && processIsAlive(owner.pid))
          throw new Error(`Agent "${agent.id}" is busy (running).`);

        const prior = teamBaselines.get(file)?.get(agent.id);
        const persisted = members.get(agent.id);
        const instance = teamMemberInstance(agent);
        if (
          persisted
            ? teamMemberInstance(persisted) !== (prior?.instance ?? instance)
            : prior?.instance === instance
        )
          throw new Error(
            `Agent "${agent.id}" changed in another process. Resume the session before sending a message.`,
          );
        const { scope: _scope, ...local } = agent;
        const member =
          persisted && teamMemberInstance(persisted) === instance
            ? readTeamMember(persisted)
            : local;
        if (!member) throw new Error(`Invalid stored team member: ${agent.id}`);
        const running: StoredTeamMember = {
          ...member,
          messages: [...member.messages, input],
          status: "running",
          updatedAt: Date.now(),
        };
        const token = randomUUID();
        owners.set(agent.id, { pid: process.pid, token });
        members.set(agent.id, running);
        atomicWriteFile(
          file,
          serialize({
            ...disk,
            version: 1,
            team: [...members.values()],
            teamTurnOwners: [...owners],
          }),
        );
        const baseline = teamBaselines.get(file) ?? new Map<string, TeamMemberRevision>();
        baseline.set(agent.id, teamRevision(running));
        rememberTeam(file, baseline);

        const saveTurn = (messages: Message[] | undefined, releaseOwner: boolean) =>
          withFileLock(file, () => {
            const latest = readRuntime(file);
            if (!latest) throw new Error("Team turn snapshot is unavailable");
            const latestOwners = teamTurnOwners(latest.teamTurnOwners);
            if (latestOwners.get(agent.id)?.token !== token)
              throw new Error("Team turn ownership changed");
            const latestMembers = storedTeam(latest.team);
            const current = latestMembers.get(agent.id);
            if (messages && (!current || teamMemberInstance(current) !== instance))
              throw new Error("Team member changed before saving tool progress");
            let revision: TeamMemberRevision | undefined;
            if (current && teamMemberInstance(current) === instance) {
              const { scope: _scope, ...finished } = agent;
              if (listAgents(sessionId).includes(agent)) {
                if (messages)
                  latestMembers.set(agent.id, {
                    ...finished,
                    messages,
                    status: "running",
                    updatedAt: Date.now(),
                  });
                else {
                  latestMembers.set(agent.id, finished);
                  revision = teamRevision(finished);
                }
              } else if (!messages) latestMembers.delete(agent.id);
            }
            if (releaseOwner) latestOwners.delete(agent.id);
            atomicWriteFile(
              file,
              serialize({
                ...latest,
                team: [...latestMembers.values()],
                teamTurnOwners: [...latestOwners],
              }),
            );
            if (revision) {
              const known = teamBaselines.get(file) ?? baseline;
              known.set(agent.id, revision);
              rememberTeam(file, known);
            }
          });
        return {
          member,
          checkpoint: (messages) => saveTurn(messages, false),
          checkpointTerminal: () => saveTurn(undefined, false),
          watchStop: (stop) => {
            let seen: string | undefined;
            const check = () => {
              let owner: TeamTurnOwner | undefined;
              try {
                const stat = fs.statSync(file, { bigint: true });
                const stamp = `${stat.ino}:${stat.mtimeNs}:${stat.size}`;
                if (stamp === seen) return;
                const latest = readRuntime(file);
                if (!latest) return;
                owner = teamTurnOwners(latest.teamTurnOwners).get(agent.id);
                seen = stamp;
              } catch {
                // Retry a transient read failure on the next poll.
                return;
              }
              if (owner?.token === token && owner.stopRequested) stop();
            };
            const timer = setInterval(check, 200);
            timer.unref();
            check();
            return () => clearInterval(timer);
          },
          finish: () => saveTurn(undefined, true),
        };
      }),
  });
}

function reserveRuntimeId(
  file: string,
  collection: "tasks" | "backgroundJobs",
  minimum: number,
): number {
  const [floorKey, prefix] =
    collection === "tasks" ? ["taskIdFloor", ""] : ["backgroundJobIdFloor", "job-"];
  return withFileLock(file, () => {
    const disk = readRuntime(file);
    const floor = Number(disk?.[floorKey]);
    let lastId = Number.isSafeInteger(floor) ? Math.max(floor, minimum) : minimum;
    const entries = disk?.[collection];
    if (Array.isArray(entries)) {
      for (const entry of entries) {
        if (typeof entry?.id !== "string" || !entry.id.startsWith(prefix)) continue;
        const sequence = Number(entry.id.slice(prefix.length));
        if (Number.isSafeInteger(sequence)) lastId = Math.max(lastId, sequence);
      }
    }
    if (lastId >= Number.MAX_SAFE_INTEGER) throw new Error(`No ${collection} identifiers remain`);
    const id = lastId + 1;
    atomicWriteFile(file, serialize({ ...disk, version: 1, [floorKey]: id }));
    return id;
  });
}

function bindRuntimeIds(file: string, sessionId: string): void {
  bindTaskIdAllocator(sessionId, (minimum) => reserveRuntimeId(file, "tasks", minimum));
  bindJobIdAllocator(sessionId, (minimum) => reserveRuntimeId(file, "backgroundJobs", minimum));
}

function mergeTasks(disk: StoredTask[], local: StoredTask[], baseline: StoredTask[]): StoredTask[] {
  const merged = new Map(disk.map((task) => [task.id, task]));
  const before = new Map(baseline.map((task) => [task.id, task]));
  const localIds = new Set(local.map((task) => task.id));
  for (const id of before.keys()) if (!localIds.has(id)) merged.delete(id);
  for (const task of local) {
    const prior = before.get(task.id);
    if (!prior) {
      merged.set(task.id, task);
      continue;
    }
    const persisted = merged.get(task.id);
    // A stale writer cannot recreate a task another process deleted.
    if (!persisted || serialize(prior) === serialize(task)) continue;
    const fields = Object.keys({ ...prior, ...task }) as Array<keyof StoredTask>;
    const changes = Object.fromEntries(
      fields
        .filter((key) => serialize(prior[key]) !== serialize(task[key]))
        .map((key) => [key, task[key]]),
    );
    if (changes.blocks) {
      const removed = new Set(prior.blocks.filter((id) => !task.blocks.includes(id)));
      const added = task.blocks.filter((id) => !prior.blocks.includes(id));
      changes.blocks = [
        ...new Set([...persisted.blocks.filter((id) => !removed.has(id)), ...added]),
      ];
    }
    merged.set(task.id, { ...persisted, ...changes });
  }
  return reconcileTaskDependencies([...merged.values()]);
}

function storedJobs(value: unknown): StoredJob[] {
  if (!Array.isArray(value)) return [];
  return value.filter((job) => job && typeof job.id === "string");
}

function mergeBackgroundJobs(file: string, disk: unknown, sessionId: string) {
  const merged = new Map(storedJobs(disk).map((job) => [job.id, job]));
  const baseline = jobBaselines.get(file);
  const local = new Map(listJobs(sessionId).map((job) => [job.id, job]));
  const observed = new Map<string, Job["status"]>();
  for (const [id, status] of baseline ?? []) {
    // /clear and retention remove observed records, including interrupted
    // projections. Preserve a record if the owner has since settled it.
    if (!local.has(id) && merged.get(id)?.status === status) merged.delete(id);
  }
  for (const job of local.values()) {
    const priorStatus = baseline?.get(job.id);
    if (!ownsBackgroundJob(job)) {
      if (priorStatus) observed.set(job.id, priorStatus);
      continue;
    }
    observed.set(job.id, job.status);
    if (priorStatus && priorStatus !== "running" && !merged.has(job.id)) continue;
    const { settled: _settled, resolveSettled: _resolve, kill: _kill, ...record } = job;
    merged.set(job.id, {
      ...record,
      stdout: record.stdout.slice(-1000000),
      stderr: record.stderr.slice(-1000000),
    });
  }
  trimSettledJobs(merged);
  return { jobs: [...merged.values()], observed };
}

function rememberJobStatuses(file: string, observed: Map<string, Job["status"]>): void {
  if (observed.size > 0) jobBaselines.set(file, observed);
  else jobBaselines.delete(file);
}
function readScheduleQueue(disk: Record<string, unknown> | null | undefined, sessionId: string) {
  const cutoff = Date.now() - SCHEDULE_INPUT_RETENTION_MS;
  const retired = new Map<string, number>();
  if (Array.isArray(disk?.retiredScheduledInputs)) {
    for (const entry of disk.retiredScheduledInputs)
      if (
        Array.isArray(entry) &&
        typeof entry[0] === "string" &&
        typeof entry[1] === "number" &&
        entry[1] >= cutoff
      )
        retired.set(entry[0], entry[1]);
  }
  const queued = new Map<string, PendingScheduledInput>();
  if (Array.isArray(disk?.queuedInputs)) {
    for (const entry of disk.queuedInputs) {
      if (
        !entry ||
        entry.sessionId !== sessionId ||
        !["cron", "wakeup"].includes(entry.registry) ||
        !["cron", "wakeup"].includes(entry.source) ||
        typeof entry.jobId !== "string" ||
        typeof entry.prompt !== "string" ||
        typeof entry.label !== "string" ||
        (entry.workspaceRoot !== undefined && typeof entry.workspaceRoot !== "string") ||
        (entry.dueKey !== undefined && typeof entry.dueKey !== "string")
      )
        continue;
      const queuedAt = entry.queuedAt ?? disk.savedAt;
      if (typeof queuedAt !== "number" || queuedAt < cutoff) continue;
      const key = scheduledInputKey(entry);
      if (!retired.has(key)) queued.set(key, { ...entry, queuedAt });
    }
  }
  const claims = new Map<string, { pid: number; token: string }>();
  if (Array.isArray(disk?.scheduledInputClaims)) {
    for (const entry of disk.scheduledInputClaims) {
      if (!Array.isArray(entry) || !queued.has(entry[0])) continue;
      const claim = entry[1];
      if (Number.isSafeInteger(claim?.pid) && claim.pid > 0 && typeof claim.token === "string")
        claims.set(entry[0], claim);
    }
  }
  return { queued, retired, claims };
}

type ScheduleQueue = ReturnType<typeof readScheduleQueue>;

function scheduleQueueSnapshot(queue: ScheduleQueue) {
  return {
    queuedInputs: [...queue.queued.values()],
    retiredScheduledInputs: [...queue.retired],
    scheduledInputClaims: [...queue.claims],
  };
}

function retireScheduledInput(queue: ScheduleQueue, key: string): void {
  queue.queued.delete(key);
  queue.claims.delete(key);
  queue.retired.set(key, Date.now());
}

function rememberQueue(file: string, queue: Iterable<string>): void {
  const keys = new Set(queue);
  if (keys.size) queueBaselines.set(file, keys);
  else queueBaselines.delete(file);
}

function mergeScheduleQueue(
  file: string,
  disk: Record<string, unknown> | null | undefined,
  sessionId: string,
  acceptedInput: string | undefined,
) {
  const queue = readScheduleQueue(disk, sessionId);
  const local = new Map(
    pendingSessionInputs(sessionId).map((item) => [scheduledInputKey(item), item]),
  );
  if (acceptedInput) retireScheduledInput(queue, acceptedInput);
  for (const key of queueBaselines.get(file) ?? []) {
    if (!local.has(key) && !queue.claims.has(key) && queue.queued.has(key))
      retireScheduledInput(queue, key);
  }
  const cutoff = Date.now() - SCHEDULE_INPUT_RETENTION_MS;
  for (const [key, item] of local) {
    if (!queue.retired.has(key) && (item.queuedAt ?? 0) >= cutoff && !queue.queued.has(key))
      queue.queued.set(key, item);
  }
  return { snapshot: scheduleQueueSnapshot(queue), localKeys: local.keys() };
}

function wasScheduledInputAccepted(root: string, sessionId: string, key: string): boolean {
  try {
    const data = JSON.parse(
      fs.readFileSync(ccrPath(root, "sessions", `${sessionId}.json`), "utf8"),
    );
    return (
      Array.isArray(data?.acceptedScheduledInputs) &&
      data.acceptedScheduledInputs.some(
        (entry: unknown) => Array.isArray(entry) && entry[0] === key,
      )
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function claimScheduledInput(
  file: string,
  root: string,
  sessionId: string,
  item: PendingScheduledInput,
) {
  if ((item.queuedAt ?? 0) < Date.now() - SCHEDULE_INPUT_RETENTION_MS) return "retired" as const;
  return withFileLock(file, () => {
    const disk = readRuntime(file);
    if (disk === undefined)
      throw new Error("Invalid session runtime; refusing scheduled input claim");
    const queue = readScheduleQueue(disk, sessionId);
    const key = scheduledInputKey(item);
    if (queue.retired.has(key)) return "retired" as const;
    const previous = queue.claims.get(key);
    if (previous && processIsAlive(previous.pid)) return "busy" as const;
    if (previous && wasScheduledInputAccepted(root, sessionId, key)) {
      retireScheduledInput(queue, key);
      atomicWriteFile(file, serialize({ ...disk, ...scheduleQueueSnapshot(queue) }));
      return "retired" as const;
    }
    const token = randomUUID();
    if (!queue.queued.has(key)) queue.queued.set(key, item);
    queue.claims.set(key, { pid: process.pid, token });
    atomicWriteFile(file, serialize({ ...disk, version: 1, ...scheduleQueueSnapshot(queue) }));
    return {
      key,
      release: () => {
        withFileLock(file, () => {
          const current = readRuntime(file);
          if (!current) return;
          const latest = readScheduleQueue(current, sessionId);
          if (latest.claims.get(key)?.token !== token) return;
          latest.claims.delete(key);
          atomicWriteFile(file, serialize({ ...current, ...scheduleQueueSnapshot(latest) }));
          enqueueScheduledInput(item);
        });
      },
    };
  });
}

function bindPersistentScheduleQueue(file: string, root: string, sessionId: string): void {
  bindSessionInputStorage(sessionId, {
    claim: (item) => claimScheduledInput(file, root, sessionId, item),
    saveQueue: () => {
      withFileLock(file, () => {
        const disk = readRuntime(file);
        if (disk === undefined)
          throw new Error("Invalid session runtime; refusing scheduled queue save");
        const { snapshot, localKeys } = mergeScheduleQueue(file, disk, sessionId, undefined);
        atomicWriteFile(file, serialize({ ...disk, version: 1, ...snapshot }));
        rememberQueue(file, localKeys);
      });
    },
  });
}

/** Patch only jobs after shutdown: inactive sessions' goals/queues keep their
 * saved state and timestamp. Missing/deleted snapshots must not be recreated. */
export function saveBackgroundJobRuntime(root: string, sessionId: string): void {
  if (!/^[a-zA-Z0-9_-]+$/.test(sessionId)) return;
  const file = runtimePath(root, sessionId);
  withFileLock(file, () => {
    const value = readRuntime(file);
    if (value === null) return;
    if (!value) throw new Error("Invalid session runtime; refusing background-only update");
    const background = mergeBackgroundJobs(file, value.backgroundJobs, sessionId);
    value.backgroundJobs = background.jobs;
    atomicWriteFile(file, serialize(value));
    rememberJobStatuses(file, background.observed);
  });
}
export function saveSessionRuntime(root: string, sessionId: string, acceptedInput?: string): void {
  if (!/^[a-zA-Z0-9_-]+$/.test(sessionId)) return;
  saveLoop({ workspaceRoot: root, sessionId });
  const file = runtimePath(root, sessionId);
  bindRuntimeIds(file, sessionId);
  bindPersistentScheduleQueue(file, root, sessionId);
  bindPersistentTeamTurns(file, sessionId);
  const tasks = snapshotTasks(sessionId);
  const team = snapshotTeam(sessionId);
  const memberRevisions = teamRevisions(team);
  const value = {
    version: 1,
    savedAt: Date.now(),
    goal: sessionGoal(sessionId),
    jobs: listScheduledJobs().filter((job) => !job.durable && job.sessionId === sessionId),
    wakeups: listWakeupJobs()
      .filter((job) => job.sessionId === sessionId)
      .map((job) => ({
        ...job,
        fireAtMs: Date.now() + Number(job.fireAt - process.hrtime.bigint()) / 1000000,
      })),
  };
  withFileLock(file, () => {
    const disk = readRuntime(file);
    const merged = mergeTasks(storedTasks(disk?.tasks), tasks, taskBaselines.get(file) ?? []);
    const mergedTeam = mergeTeam(file, disk, team, memberRevisions);
    const background = mergeBackgroundJobs(file, disk?.backgroundJobs, sessionId);
    const { snapshot, localKeys } = mergeScheduleQueue(file, disk, sessionId, acceptedInput);
    atomicWriteFile(
      file,
      serialize({
        ...value,
        ...snapshot,
        taskIdFloor: disk?.taskIdFloor,
        tasks: merged,
        team: mergedTeam.members,
        teamTurnOwners: disk?.teamTurnOwners,
        backgroundJobIdFloor: disk?.backgroundJobIdFloor,
        backgroundJobs: background.jobs,
      }),
    );
    rememberTasks(file, tasks);
    rememberTeam(file, mergedTeam.observed);
    rememberJobStatuses(file, background.observed);
    rememberQueue(file, localKeys);
  });
}

export function deleteSessionRuntime(root: string, sessionId: string): void {
  if (!/^[a-zA-Z0-9_-]+$/.test(sessionId)) return;
  const file = runtimePath(root, sessionId);
  withFileLock(file, () => fs.rmSync(file, { force: true }));
  taskBaselines.delete(file);
  jobBaselines.delete(file);
  queueBaselines.delete(file);
  teamBaselines.delete(file);
  clearTasks(sessionId);
  bindJobIdAllocator(sessionId);
  bindSessionInputStorage(sessionId);
  bindTeamTurnStorage(sessionId);
}

export function restoreSessionRuntime(root: string, sessionId: string, persistent = true): void {
  if (!/^[a-zA-Z0-9_-]+$/.test(sessionId)) return;
  const file = runtimePath(root, sessionId);
  if (persistent) {
    bindRuntimeIds(file, sessionId);
    bindPersistentScheduleQueue(file, root, sessionId);
    bindPersistentTeamTurns(file, sessionId);
  } else {
    bindSessionInputStorage(sessionId);
    bindTeamTurnStorage(sessionId);
  }
  restoreLoop({ workspaceRoot: root, sessionId });
  restoreGoal(sessionId, undefined);
  try {
    const value = JSON.parse(fs.readFileSync(file, "utf8"));
    if (value.version !== 1) return;
    restoreGoal(sessionId, value.goal);
    if (Array.isArray(value.jobs)) restoreSessionJobs(root, sessionId, value.jobs);
    const { queued } = readScheduleQueue(value, sessionId);
    for (const input of queued.values()) enqueueScheduledInput(input);
    rememberQueue(file, queued.keys());
    if (Array.isArray(value.tasks)) restoreStructuredTasks(sessionId, value.tasks);
    rememberTasks(file, snapshotTasks(sessionId));
    if (Array.isArray(value.wakeups)) restoreWakeups(root, sessionId, value.wakeups);
    if (Array.isArray(value.team)) restoreTeam(sessionId, value.team);
    rememberTeam(file, teamRevisions(snapshotTeam(sessionId)));
    if (Array.isArray(value.backgroundJobs)) {
      restoreJobs(sessionId, value.backgroundJobs);
      rememberJobStatuses(
        file,
        new Map(storedJobs(value.backgroundJobs).map(({ id, status }) => [id, status])),
      );
    }
  } catch {
    /* no snapshot */
  }
}
