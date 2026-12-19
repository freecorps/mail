// The switch is local to a single device and account. SecureStore allows only alphanumerics, dots, dashes and underscores.
export const lockKey = (id: string) => "mail.lock." + Array.from(id, (c) => c.codePointAt(0)!.toString(16)).join("-");

export function lockState(initiallyEnabled: boolean) {
  let enabled = initiallyEnabled;
  let locked = enabled;
  let epoch = 0;
  return {
    snapshot: () => ({enabled,locked}),
    begin: () => epoch,
    background() {
      epoch++;
      locked = enabled;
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
