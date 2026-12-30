// "Hoje", the empty reading pane: what needs you today across every mailbox. Counts from `inbox:views`, the threads
// assigned to you and the ones waiting on the contact for more than a day from `inbox:view`. The pure parts are tested.
import { useQuerySnapshot } from "@freecorps/ember-react";
import { api, type Thread, type View, type ViewCount } from "@/lib/api";
import { useDevData } from "@/dev/data";
import { FIXTURES } from "@/dev/fixtures";
import type { LoadStatus } from "./threads";

import { TODAY_ROWS, WAITING_SCAN, staleWaiting, overdueBeyondScan } from "@freecorps/mail-core/today";
export { STALE_MS, TODAY_ROWS, WAITING_SCAN, staleWaiting, overdueBeyondScan } from "@freecorps/mail-core/today";

export interface TodaySection {
  status: LoadStatus;
  rows: Thread[];
  /** How many match in all (at least `rows.length`); `more` when the server stopped counting. */
  total: number;
  more: boolean;
}

type ViewPageLike = { page: Thread[]; isDone: boolean };
type Snap<T> = { status: string; value?: T };

const statusOf = (s: { status: string }): LoadStatus => (s.status === "success" ? "ready" : (s.status as LoadStatus));

export function useToday(now: number) {
  let counts = useQuerySnapshot(api.inbox.views, {}) as Snap<Record<View, ViewCount>>;
  let assigned = useQuerySnapshot(api.inbox.view, { view: "assigned", limit: TODAY_ROWS + 1 }) as Snap<ViewPageLike>;
  let waiting = useQuerySnapshot(api.inbox.view, { view: "waiting", limit: WAITING_SCAN }) as Snap<ViewPageLike>;
  const dev = useDevData();
  if (import.meta.env.DEV && dev) {
    const fx = FIXTURES[dev];
    const v = fx.view(now);
    counts = { status: "success", value: fx.counts };
    assigned = { status: "success", value: v.assigned };
    waiting = { status: "success", value: v.waiting };
  }
  const stale = staleWaiting(waiting.value?.page ?? [], now);
  const mine: TodaySection = {
    status: statusOf(assigned),
    rows: (assigned.value?.page ?? []).slice(0, TODAY_ROWS),
    total: counts.value?.assigned.threads ?? assigned.value?.page.length ?? 0,
    more: counts.value?.assigned.capped ?? false,
  };
  const overdue: TodaySection = {
    status: statusOf(waiting),
    rows: stale.slice(0, TODAY_ROWS),
    total: stale.length,
    more: overdueBeyondScan(waiting.value?.page ?? [], waiting.value?.isDone ?? true, now),
  };
  return {
    counts: { status: statusOf(counts), value: (counts.value ?? null) as Record<View, ViewCount> | null },
    mine,
    overdue,
  };
}
