import type { PullRequestNews } from "../github.ts";
import type { VmRow } from "../store.ts";
import type { Hub } from "./hub.ts";
import { resumesAt, settled, type Row } from "./types.ts";

/** How often to look, and so how long before a usage limit resets its VM may wake. */
export const lookEveryMs = 2 * 60_000;
/** T3 reads a pull request every 2 minutes, so it may have missed what came this shortly before it stopped. */
const unreadMs = 3 * 60_000;
/** Wakes for the same reason. More than one, as a wake can fail. */
const maxWakes = 3;

interface Watched {
  repository: string;
  number: number;
  watch: { checksPending?: boolean; failedChecks?: string[]; conflicting?: boolean };
}

/** The pull requests on GitHub that T3 watches for these threads. T3 ends a watch when its thread is settled or archived. */
const watched = (threads: Row[]) =>
  threads.flatMap((thread) => {
    if (thread.archivedAt != null || settled(thread) || !Array.isArray(thread.pullRequests)) return [];
    return (thread.pullRequests as (Partial<Watched> & { host?: string; source?: string })[]).flatMap(({ host, repository, number, source, watch }) =>
      host === "github.com" && repository && number && watch && source !== "stack-dismissed" ? [{ repository, number, watch }] : [],
    );
  });

/** Whether T3 has yet to see something of a pull request: it was updated since T3 last read it, or differs from what T3 noted. */
function isNews({ watch }: Watched, found: PullRequestNews, readAt: number) {
  const ended = found.checks === "passing" || found.checks === "failing";
  return (
    !found.open ||
    Math.max(found.updatedAt, found.leftQueueAt ?? 0) > readAt ||
    // GitHub does not count these two as updates.
    (ended && (watch.checksPending !== false || (found.checks === "failing") !== Boolean(watch.failedChecks?.length))) ||
    (found.conflicting && !watch.conflicting)
  );
}

type Look = (repository: string, number: number) => Promise<PullRequestNews | null>;

/**
 * What agents wait for while their VM sleeps, which only T3 on that VM looks at: news on a pull request, such as a merge,
 * a review or checks that ended, and the reset of a usage limit. VM Bridge looks in its place and wakes the VM. T3 there
 * then decides what the agent hears.
 */
export class WaitingAgents {
  /** The wakes for each thing waited for, and what it was then, so that one T3 has no use for does not wake a VM again. */
  private readonly wakes = new Map<string, { news: string; count: number }>();
  /**
   * Until when T3 on each VM that is away surely read its pull requests. Not the VM's `lastSleptAt`: a sleep can take
   * minutes after T3 stopped, and a failed wake counts as a new one.
   */
  private readonly readAt = new Map<string, number>();

  constructor(
    private readonly hub: Hub,
    private readonly look: Look,
  ) {
    hub.on("awake", (vmId) => this.readAt.delete(vmId));
    hub.on("offline", (vmId) => {
      if (!this.readAt.has(vmId)) this.readAt.set(vmId, Date.now() - unreadMs);
      if (!hub.store.vm(vmId)) this.readAt.delete(vmId);
    });
  }

  /** Wakes each VM that is away and has what one of its agents waits for. */
  async watch(now = Date.now()) {
    const { store, fleet } = this.hub;
    // Threads and VMs can watch the same pull request.
    const looks = new Map<string, ReturnType<Look>>();
    const look: Look = (repository, number) => {
      const key = `${repository}#${number}`;
      const looking = looks.get(key) ?? this.look(repository, number);
      looks.set(key, looking);
      return looking;
    };
    await Promise.all(store.vms().map((vm) => (fleet.mayWake(vm) ? this.check(vm, now, look) : undefined)));
  }

  private async check(vm: VmRow, now: number, look: Look) {
    const threads = this.hub.vmThreads(vm.id);
    for (const thread of threads) {
      const at = resumesAt(thread);
      if (at !== null && now >= at - lookEveryMs && this.wake(vm.id, thread.id, `${thread.latestRunId} ${at}`, "an agent's usage limit resets")) return;
    }
    // Without one, VM Bridge started after it slept. Kept, as a failed wake moves `lastSleptAt`.
    const readAt = this.readAt.get(vm.id) ?? (vm.lastSleptAt ?? vm.createdAt) - unreadMs;
    this.readAt.set(vm.id, readAt);
    for (const pull of watched(threads)) {
      const name = `${pull.repository}#${pull.number}`;
      const found = await look(pull.repository, pull.number);
      if (found && isNews(pull, found, readAt) && this.wake(vm.id, name, JSON.stringify(found), `news on pull request ${name}`)) return;
    }
  }

  /** Answers false when it woke for the same before. */
  private wake(vmId: string, what: string, news: string, reason: string) {
    const { store, fleet, traffic } = this.hub;
    const key = JSON.stringify([vmId, what]);
    const last = this.wakes.get(key);
    const count = last?.news === news ? last.count : 0;
    if (count >= maxWakes) return false;
    // Someone may have woken it, or deleted it, while GitHub was asked.
    const vm = store.vm(vmId);
    if (!vm || !fleet.mayWake(vm)) return true;
    this.wakes.set(key, { news, count: count + 1 });
    traffic.record({ kind: "system", operation: `Waking VM: ${reason}`, vmId });
    void fleet.ensure(vmId).then(
      () => this.wakes.set(key, { news, count: maxWakes }),
      () => {},
    );
    return true;
  }
}
