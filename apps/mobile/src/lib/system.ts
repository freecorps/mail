// The app's system glue (the local module `modules/mail-system`), iOS only but for `setCover`. Android needs none of
// the rest: its push task runs until its promise settles, and expo-quick-actions reads its launch shortcut from the
// activity's intent. (The module's Android side also holds the home-screen widgets: src/widgets/store.android.ts.)
import { requireOptionalNativeModule } from "expo";

type MailSystem = {
  beginBackgroundTask(name: string): Promise<number>;
  endBackgroundTask(id: number): Promise<void>;
  takeShortcut(): Promise<string | null>;
  showLock(options: LockScreen): Promise<void>;
  hideLock(): Promise<void>;
  setCover(on: boolean): Promise<void>;
  addListener(event: "onLockUnlock" | "onLockSignOut", listener: () => void): { remove(): void };
};
/** The lock screen's words (iOS draws it natively, in a window above every sheet). */
export type LockScreen = { title: string; unlock: string; signOut: string; signOutConfirm: string; cancel: string; message: string | null; tint: string };
const system = requireOptionalNativeModule<MailSystem>("MailSystem");
const native = process.env.EXPO_OS === "ios" ? system : null;

/** Keeps iOS from suspending the app while `work` runs (a notification action): UIApplication.beginBackgroundTask. */
export async function withBackgroundTime<T>(name: string, work: () => Promise<T>): Promise<T> {
  const id = native ? await native.beginBackgroundTask(name).catch(() => null) : null;
  try {
    return await work();
  } finally {
    if (id !== null) void native?.endBackgroundTask(id).catch(() => {});
  }
}

/** iOS: the id of the quick action that launched (or last woke) the app, once; null when there is none. */
export function takeLaunchShortcut(): Promise<string | null> {
  return native ? native.takeShortcut().catch(() => null) : Promise.resolve(null);
}

/** iOS: shows the lock screen, or changes its words. */
export function showLock(options: LockScreen): void {
  native?.showLock(options).catch((e: unknown) => console.warn("[lock]", e));
}
export function hideLock(): void {
  void native?.hideLock().catch(() => {});
}
export function onLock(event: "onLockUnlock" | "onLockSignOut", listener: () => void): () => void {
  const sub = native?.addListener(event, listener);
  return () => sub?.remove();
}

/**
 * Hides the inbox in the app switcher (both platforms) for as long as it is on: iOS shows a cover from the moment the
 * app stops being active; Android leaves the thumbnail empty.
 */
export function setCover(on: boolean): void {
  system?.setCover(on).catch((e: unknown) => console.warn("[lock]", e));
}
