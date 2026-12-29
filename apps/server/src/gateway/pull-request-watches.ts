import type { PullRequestNews } from "../github.ts";
import type { Hub } from "./hub.ts";
import { settled, type Row } from "./types.ts";

/** T3 reads a pull request every 2 minutes, so it may have missed what came this shortly before its VM slept. */
const unreadMs = 3 * 60_000;
/** Wakes for the same news. More than one, as a wake can fail. */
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

/**
 * Pull requests agents wait on while their VM sleeps. T3 on the VM watches them, so nothing would tell an agent of a
 * merge, a review, a comment or checks that ended. VM Bridge asks GitHub in its place and wakes the VM for news: T3
 * there then decides what the agent hears.
 */
export class PullRequestWatches {
  /** The news each VM last woke for, so that news T3 has no use for does not wake it again. */
  private readonly wakes = new Map<string, { news: string; count: number }>();

  constructor(
    private readonly hub: Hub,
    private readonly look: (repository: string, number: number) => Promise<PullRequestNews | null>,
  ) {}

  /** Wakes each VM that is away and has news on a pull request one of its threads watches. */
  async watch() {
    const { store, fleet } = this.hub;
    const away = store.vms().filter((vm) => fleet.mayWake(vm));
    await Promise.all(away.map((vm) => this.check(vm.id, (vm.lastSleptAt ?? vm.createdAt) - unreadMs)));
  }

  private async check(vmId: string, readAt: number) {
    const { store, fleet, traffic } = this.hub;
    for (const pull of watched(this.hub.vmThreads(vmId))) {
      const found = await this.look(pull.repository, pull.number);
      if (!found || !isNews(pull, found, readAt)) continue;
      const key = JSON.stringify([vmId, pull.repository, pull.number]);
      const news = JSON.stringify(found);
      const last = this.wakes.get(key);
      const count = last?.news === news ? last.count : 0;
      if (count >= maxWakes) continue;
      // Someone may have woken it, or deleted it, while GitHub was asked.
      const vm = store.vm(vmId);
      if (!vm || !fleet.mayWake(vm)) return;
      this.wakes.set(key, { news, count: count + 1 });
      traffic.record({ kind: "system", operation: `Waking VM: news on pull request ${pull.repository}#${pull.number}`, vmId });
      void fleet.ensure(vmId).then(
        () => this.wakes.set(key, { news, count: maxWakes }),
        () => {},
      );
      return;
    }
  }
}
