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

/** Kept with each VM, as VM Bridge can restart while it sleeps. */
interface Kept {
  /**
   * Until when T3 surely read its pull requests, while the VM is away. Not the VM's `lastSleptAt`: a sleep can take
   * minutes after T3 stopped, and a failed wake ends in a sleep of its own.
   */
  readAt?: number;
  /** The wakes for each thing waited for, and what it was then, so that one T3 has no use for does not wake the VM again. */
  wakes: Record<string, { news: string; count: number }>;
}

/**
 * What agents wait for while their VM sleeps, which only T3 on that VM looks at: news on a pull request, such as a merge,
 * a review or checks that ended, and the reset of a usage limit. VM Bridge looks in its place and wakes the VM. T3 there
 * then decides what the agent hears.
 */
export class WaitingAgents {
  constructor(
    private readonly hub: Hub,
    private readonly look: Look,
  ) {
    hub.on("awake", (vmId) => this.keep(vmId, { readAt: undefined }));
    hub.on("offline", (vmId) => this.keep(vmId, { readAt: this.kept(vmId).readAt ?? Date.now() - unreadMs }));
  }

  private kept(vmId: string): Kept {
    return this.hub.store.snapshot<Kept>(vmId, "agent_wakes") ?? { wakes: {} };
  }

  private keep(vmId: string, changes: Partial<Kept>) {
    if (this.hub.store.vm(vmId)) this.hub.store.saveSnapshot(vmId, "agent_wakes", { ...this.kept(vmId), ...changes });
  }

  /** Wakes each VM that is away and has what one of its agents waits for. */
  async watch(now = Date.now()) {
    const { store, fleet } = this.hub;
    // Threads and VMs can watch the same pull request. One that cannot be read must not hold up news on the others.
    const looks = new Map<string, ReturnType<Look>>();
    const look: Look = (repository, number) => {
      const key = `${repository}#${number}`;
      const looking = looks.get(key) ?? this.look(repository, number).catch(() => null);
      looks.set(key, looking);
      return looking;
    };
    await Promise.all(store.vms().map((vm) => (fleet.mayWake(vm) ? this.check(vm, now, look) : undefined)));
  }

  private async check(vm: VmRow, now: number, look: Look) {
    const kept = this.kept(vm.id).readAt;
    // A VM that slept before VM Bridge kept this has none. Kept before any wake, as a failed one moves `lastSleptAt`.
    const readAt = kept ?? (vm.lastSleptAt ?? vm.createdAt) - unreadMs;
    if (kept === undefined) this.keep(vm.id, { readAt });
    for (const thread of this.hub.vmThreads(vm.id)) {
      const at = resumesAt(thread);
      if (at !== null && now >= at - lookEveryMs && this.wake(vm.id, thread.id, `${thread.latestRunId} ${at}`, "an agent's usage limit resets")) return;
    }
    const nameOf = ({ repository, number }: Watched) => `${repository}#${number}`;
    const found = new Map<string, PullRequestNews | null>();
    for (const pull of watched(this.hub.vmThreads(vm.id))) found.set(nameOf(pull), await look(pull.repository, pull.number));
    // Read again, as someone may have settled a thread while GitHub was asked.
    for (const pull of watched(this.hub.vmThreads(vm.id))) {
      const name = nameOf(pull);
      const news = found.get(name);
      if (news && isNews(pull, news, readAt) && this.wake(vm.id, name, JSON.stringify(news), `news on pull request ${name}`)) return;
    }
  }

  /** Answers false when it woke for the same before. */
  private wake(vmId: string, what: string, news: string, reason: string) {
    const { store, fleet, traffic } = this.hub;
    const last = this.kept(vmId).wakes[what];
    const count = last?.news === news ? last.count : 0;
    if (count >= maxWakes) return false;
    // Someone may have woken it, or deleted it, while GitHub was asked.
    const vm = store.vm(vmId);
    if (!vm || !fleet.mayWake(vm)) return true;
    const note = (count: number) => this.keep(vmId, { wakes: { ...this.kept(vmId).wakes, [what]: { news, count } } });
    note(count + 1);
    traffic.record({ kind: "system", operation: `Waking VM: ${reason}`, vmId });
    void fleet.ensure(vmId).then(
      () => note(maxWakes),
      () => {},
    );
    return true;
  }
}
