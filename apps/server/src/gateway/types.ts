import type { SessionActivity } from "@vmbridge/contracts";

/** A T3 wire object. VM Bridge reads a few known fields and forwards the rest untouched. */
export type Wire = Record<string, unknown>;

/** A shell row (project or thread): always has an ID. */
export type Row = Wire & { id: string };

export interface Shell extends Wire {
  projects?: Row[];
  threads?: Row[];
  archivedThreads?: Row[];
  snapshotSequence?: number;
}

export interface ShellItem extends Wire {
  kind: string;
  snapshot?: Shell;
  project?: Row;
  projectId?: string;
  thread?: Row;
  threadId?: string;
  location?: string;
  sequence?: number;
}

export interface ProviderEntry extends Wire {
  instanceId: string;
  driver: string;
  enabled?: boolean;
}

export interface ServerConfig extends Wire {
  environment?: Wire & { orchestrationProtocolVersion?: number; serverVersion?: string };
  providers?: ProviderEntry[];
  settings?: Wire;
}

export interface Projection extends Wire {
  thread?: Row;
  updatedAt?: string;
  turnItems?: (Wire & { ordinal?: number })[];
  visibleTurnItems?: (Wire & { position?: number })[];
  runs?: (Wire & { ordinal?: number })[];
  subagents?: (Wire & { remoteChild?: LinkedTask; completedAt?: string | null })[];
}

/** Where a task given to an agent on a linked machine runs, as T3 records it on the thread that gave it. */
export interface LinkedTask {
  environmentId: string;
  threadId: string;
  /** Absent on tasks from before T3 kept it. */
  runId?: string;
}

export interface ScheduledTasks extends Wire {
  tasks: (Wire & { id: string; enabled?: boolean; blockedByPolicy?: string; nextRunAt?: string | null })[];
  timeZone?: string;
}

export const str = (value: unknown) => (typeof value === "string" ? value : undefined);

export const threadsOf = (shell: Shell | undefined) => [...(shell?.threads ?? []), ...(shell?.archivedThreads ?? [])];

const busy = new Set(["preparing", "queued", "starting", "running", "waiting", "pending"]);

/** A running turn, queued work, or a pending approval. */
export const isWorking = (thread: Wire) =>
  Boolean(thread.activeRunId || thread.pendingRuntimeRequest) || busy.has(String(thread.status)) || busy.has(String(thread.activityRunStatus));

/** What a thread still waits for after its turn ended: agents, commands and monitors. */
export const pendingTasks = (thread: Wire) =>
  (Array.isArray(thread.pendingBackgroundTasks) ? thread.pendingBackgroundTasks : []) as { taskId?: string; kind?: string; childThreadId?: string; awaited?: boolean }[];

/** Whether a thread has given its answer, as T3 decides it for a delegated task: a dev server left running does not count. */
export const isSettled = (thread: Wire) =>
  !isWorking(thread) && !pendingTasks(thread).some((task) => task.awaited || task.kind === "subagent" || task.kind === "background_task");

const time = (value: unknown) => {
  const at = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(at) ? at : null;
};

/** What a thread is doing, decided in the order T3's sidebar decides its status. */
export function threadActivity(thread: Wire): SessionActivity {
  const request = thread.pendingRuntimeRequest as { kind?: unknown; createdAt?: unknown } | null | undefined;
  // T3 answers a sign-in refresh itself.
  if (request && request.kind !== "auth_refresh") return { state: request.kind === "user_input" ? "input" : "approval", since: time(request.createdAt) };
  const run = String(thread.activityRunStatus ?? thread.status);
  const started = time(thread.activityRunStartedAt) ?? time(thread.latestRunStartedAt);
  if (run === "running" || run === "waiting") return { state: thread.blockedOnThreadWait === true ? "waiting" : "working", since: started };
  if (run === "preparing" || run === "starting" || run === "queued") return { state: "starting", since: started };
  if (pendingTasks(thread).length > 0) return { state: "waiting", since: null };
  const finished = time(thread.latestRunCompletedAt);
  if (thread.status === "failed") return { state: "failed", since: finished };
  if (thread.status === "completed") return { state: "done", since: finished };
  return { state: "idle", since: null };
}

export const settled = (thread: Wire) => thread.settledAt != null || thread.settledOverride === "settled";

/** Whether the user is done with a thread: settled or archived, with nothing running or waiting on them. */
export const putAway = (thread: Wire) => (settled(thread) || thread.archivedAt != null) && ["failed", "done", "idle"].includes(threadActivity(thread).state);

/** Nothing runs in the thread itself, but a task it started does, or it waits for another thread. */
export const inBackground = (thread: Wire) => threadActivity(thread).state === "waiting";

/** A wait this long after the agent's turn ended may never end, and no longer keeps its VM awake. */
const longestWaitMs = 6 * 60 * 60_000;

const endedLately = (thread: Wire, now: number) => {
  const ended = time(thread.latestRunCompletedAt);
  return ended !== null && now - ended < longestWaitMs;
};

/** A watched pull request's checks run, or T3 has not read them yet. After them only a person moves it on, which can take days. */
const checksRun = (thread: Wire) =>
  ((Array.isArray(thread.pullRequests) ? thread.pullRequests : []) as { source?: string; watch?: { checksPending?: boolean } }[]).some(
    ({ source, watch }) => watch && source !== "stack-dismissed" && watch.checksPending !== false,
  );

/**
 * A `/loop` or timer inside Claude, which T3 lists as a command nobody awaits. It exists only in Claude's process, so a
 * sleep would end it for good. Its turns can be a day apart, so it counts for as long as it is there.
 */
const loops = (thread: Wire) =>
  thread.archivedAt == null && !settled(thread) && pendingTasks(thread).some(({ taskId }) => taskId?.startsWith("claude-session-cron:"));

/**
 * An agent ended its turn to wait for a background job, which stopping T3 would end. T3 also marks a watched pull request
 * as awaited, but reads it again after a stop. Subagents have threads of their own, and those on linked machines are
 * followed by `LinkedTasks`.
 */
export const awaitsJob = (shell: Shell, now: number) =>
  threadsOf(shell).some(
    (thread) =>
      endedLately(thread, now) &&
      pendingTasks(thread).some(
        ({ taskId, kind, awaited }) => kind === "background_task" || (awaited && kind !== "subagent" && !taskId?.startsWith("pull-request-watch:")),
      ),
  );

/**
 * An agent ended its turn, and what it waits for goes on only while its VM is awake: a background job, a loop, or the
 * checks of a pull request, which T3 on the VM reads. T3 keeps a computer awake for the same, but not for loops (its
 * `KeepAwake.ts`). News on a pull request after its checks wakes the VM (see `PullRequestWatches`).
 */
export const awaitsResult = (shell: Shell, now: number) =>
  awaitsJob(shell, now) || threadsOf(shell).some((thread) => loops(thread) || (endedLately(thread, now) && checksRun(thread)));

/** When T3 goes on with a thread that hit its agent's usage limit, or null when it will not by itself. */
export function resumesAt(thread: Wire): number | null {
  const recovery = thread.limitRecovery as { runId?: string; resetAt?: string; autoResume?: boolean } | null | undefined;
  const at = time(recovery?.resetAt);
  if (!recovery?.autoResume || at === null || thread.status !== "failed" || recovery.runId !== thread.latestRunId) return null;
  if (thread.archivedAt != null || settled(thread)) return null;
  return Math.max(at, time(thread.snoozedUntil) ?? 0);
}

/** Threads apart from agents' subagents, which go with the thread that started them. */
export const mainThreads = (rows: Row[] | undefined) => (rows ?? []).filter((row) => (row.lineage as Wire | undefined)?.relationshipToParent !== "subagent");

/**
 * Working threads keep a VM awake. Open UIs do not. Nor does a background compaction, which T3 does not report. T3 holds
 * them in memory, finished ones too, so a sleep that stops T3 loses them. The thread then compacts as it does with the
 * setting off, or T3 prepares another.
 */
export const hasLiveWork = (shell: Shell) => threadsOf(shell).some((thread) => {
  const state = (thread.handoff as Wire | undefined)?.state;
  return isWorking(thread) || state === "pending" || state === "departing";
});
