// The switch is local to a single device and account. SecureStore allows only alphanumerics, dots, dashes and underscores.
export const lockKey = (id: string) => "mail.lock." + Array.from(id, (c) => c.codePointAt(0)!.toString(16)).join("-");

/**
 * How long the app's own camera, file picker or PIN screen may keep the inbox open. Android pauses the app under them, which React
 * Native reports as "background" (on iOS they open inside the app).
 */
export const PICKER_GRACE_MS = 2 * 60_000;
let pickers = 0;
export async function withPicker<T>(run: () => Promise<T>): Promise<T> {
  pickers++;
  try { return await run(); }
  finally { pickers--; }
}

export function lockState(initiallyEnabled: boolean) {
  let enabled = initiallyEnabled;
  let locked = enabled;
  let epoch = 0;
  let leftAt: number | null = null;
  return {
    snapshot: () => ({enabled,locked}),
    begin: () => epoch,
    background() {
      epoch++;
      locked = enabled;
    },
    /** The app left the screen. For a picker of ours on Android, the lock waits for the return. */
    left(now: number, os = process.env.EXPO_OS) {
      if (os === "android" && pickers > 0) leftAt = now;
      else this.background();
    },
    /** Back on screen: locks if the picker took longer than the grace. */
    returned(now: number) {
      // A clock set back in the meantime counts as too long.
      if (leftAt !== null && (now < leftAt || now - leftAt > PICKER_GRACE_MS)) this.background();
      leftAt = null;
    },
    // A result that arrives after backgrounding must not release a new lock.
    authenticated(at: number, next = enabled) {
      if (at !== epoch) return false;
      enabled = next;
      locked = false;
      return true;
    },
  };
}
