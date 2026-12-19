// In-memory delay only. Each signed-in session owns its queue and each job can be taken exactly once.
type Timer = ReturnType<typeof setTimeout>;
export type TimerOptions = {
  setTimeout?: (fn: () => void, ms: number) => Timer;
  clearTimeout?: (t: Timer) => void;
};
type Job<T> = { entry: T; timer: Timer; run: () => void; undo?: () => void };

export function createSendQueue<T extends { id: string }>(prefix: string, opts: TimerOptions = {}) {
  const jobs = new Map<string, Job<T>>();
  const listeners = new Set<() => void>();
  let list: T[] = [];
  let seq = 0;

  function emit() {
    list = [...jobs.values()].map((job) => job.entry);
    listeners.forEach((listener) => listener());
  }

  function take(id: string) {
    const job = jobs.get(id);
    if (job) {
      (opts.clearTimeout ?? clearTimeout)(job.timer);
      jobs.delete(id);
      emit();
    }
    return job;
  }

  function sendNow(id: string) {
    const job = take(id);
    job?.run();
    return !!job;
  }

  return {
    schedule(build: (id: string) => T, delayMs: number, run: () => void, undo?: () => void): string | null {
      if (delayMs <= 0) {
        run();
        return null;
      }
      const id = prefix + ++seq;
      const entry = build(id);
      const timer = (opts.setTimeout ?? setTimeout)(() => sendNow(id), delayMs);
      jobs.set(id, { entry, timer, run, ...(undo ? { undo } : {}) });
      emit();
      return id;
    },
    cancel: (id: string) => {
      const job = take(id);
      job?.undo?.();
      return !!job;
    },
    sendNow,
    // Sign-out must not run a send or restore another account's draft.
    cancelAll: () => {
      for (const job of jobs.values()) (opts.clearTimeout ?? clearTimeout)(job.timer);
      jobs.clear();
      emit();
    },
    flushAll: () => {
      for (const id of [...jobs.keys()]) sendNow(id);
    },
    get: () => list,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}
