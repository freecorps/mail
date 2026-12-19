// The forwards this device scheduled, by email id (AsyncStorage): "Editar" reopens one as a forward of the same original
// message, which the server does not record. Kept 400 days at most (a send is at most 366 days ahead), 200 entries.
import AsyncStorage from "@react-native-async-storage/async-storage";
import type { ScheduledForward } from "./schedule";

const KEY = "ember-mail:scheduled-forwards";
let generation = 0;
export function clearScheduledForwards() {
  generation++;
  return AsyncStorage.removeItem(KEY);
}
const MAX = 200;
const TTL = 400 * 86_400_000;

type Map_ = Record<string, ScheduledForward>;

async function read(): Promise<Map_> {
  try {
    const v = JSON.parse((await AsyncStorage.getItem(KEY)) ?? "{}") as unknown;
    return v && typeof v === "object" ? (v as Map_) : {};
  } catch {
    return {};
  }
}

/** The entries to keep: not expired, the newest MAX. */
export function pruneForwards(all: Map_, now: number): Map_ {
  const live = Object.entries(all).filter(([, f]) => typeof f?.at === "number" && now - f.at < TTL);
  return Object.fromEntries(live.sort((a, b) => b[1].at - a[1].at).slice(0, MAX));
}

export async function rememberScheduledForward(emailId: string, f: ScheduledForward): Promise<void> {
  const epoch = generation;
  const all = pruneForwards({ ...(await read()), [emailId]: f }, Date.now());
  if (epoch === generation) await AsyncStorage.setItem(KEY, JSON.stringify(all)).catch(() => {});
}

/** Opening an editor may be abandoned. Keep the record until normal pruning. */
export async function scheduledForward(emailId: string): Promise<ScheduledForward | null> {
  const epoch = generation;
  const all = await read();
  const f = epoch === generation ? all[emailId] ?? null : null;
  return f;
}
