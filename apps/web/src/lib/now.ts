import { useSyncExternalStore } from "react";

// One timer per cadence, shared by all mounted consumers. Hidden tabs catch up on return.
function clock(ms: number) {
  let value = Date.now();
  let timer: ReturnType<typeof setInterval> | undefined;
  const listeners = new Set<() => void>();
  const tick = () => {
    value = Date.now();
    for (const listener of listeners) listener();
  };
  function visibility() {
    clearInterval(timer);
    if (!document.hidden) {
      tick();
      timer = setInterval(tick, ms);
    }
  }
  return {
    snapshot: () => value,
    subscribe: (listener: () => void) => {
      if (typeof document === "undefined") return () => {};
      listeners.add(listener);
      if (listeners.size === 1) {
        document.addEventListener("visibilitychange", visibility);
        visibility();
      }
      return () => {
        listeners.delete(listener);
        if (!listeners.size) {
          document.removeEventListener("visibilitychange", visibility);
          clearInterval(timer);
        }
      };
    },
  };
}

const clocks = new Map<number, ReturnType<typeof clock>>();
export function useNow(everyMs = 60_000): number {
  let store = clocks.get(everyMs);
  if (!store) clocks.set(everyMs, (store = clock(everyMs)));
  return useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
}
