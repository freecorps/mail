import * as time from "@freecorps/mail-core/when";
import { MAX_AHEAD_MS, type WallClock } from "@freecorps/mail-core/when";
export { MAX_AHEAD_DAYS, MAX_AHEAD_MS, type WallClock } from "@freecorps/mail-core/when";
import { translate, type Locale } from "@/i18n/strings";

const MIN = 60_000;
const DAY = 86_400_000;

/** The member's time zone (the browser's). */
export const localZone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

export function wallClock(at: number, zone: string): WallClock {
  const w = time.wallClock(at, zone);
  return { ...w, weekday: w.weekday % 7 };
}

export function zonedTime(year: number, month: number, day: number, hour: number, minute: number, zone: string): number {
  return time.fromWallClock({ year, month, day, hour, minute }, zone);
}

export function dayAt(at: number, days: number, hour: number, minute: number, zone: string) {
  return time.dayAt(at, zone, days, hour, minute);
}

export type SnoozePreset = "tonight" | "tomorrow" | "nextWeek";
export type SendPreset = "tomorrowMorning" | "tomorrowAfternoon" | "monday";
export interface Preset<K extends string> {
  id: K;
  at: number;
}

export function snoozePresets(now: number, zone: string = localZone()): Preset<SnoozePreset>[] {
  return time.snoozePresets(now, zone).map(({ key, at }) => ({ id: key, at }));
}

export function sendPresets(now: number, zone: string = localZone()): Preset<SendPreset>[] {
  return time.sendPresets(now, zone).map(({ key, at }) => ({ id: key, at }));
}

/**
 * A picked time, for a sentence: "hoje às 19:00", "amanhã às 08:00", "seg., 16 de nov. às 08:00", with the year when it
 * is not this year's. In the member's zone.
 */
export function formatAt(at: number, now: number, locale: Locale, zone: string = localZone()): string {
  const time = new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit", timeZone: zone }).format(at);
  const a = wallClock(at, zone);
  const n = wallClock(now, zone);
  const days = Math.round((Date.UTC(a.year, a.month - 1, a.day) - Date.UTC(n.year, n.month - 1, n.day)) / DAY);
  const day =
    days === 0
      ? translate(locale, "when.today")
      : days === 1
        ? translate(locale, "when.tomorrow")
        : new Intl.DateTimeFormat(locale, {
            weekday: "short",
            day: "numeric",
            month: "short",
            ...(a.year !== n.year ? { year: "numeric" } : {}),
            timeZone: zone,
          }).format(at);
  return translate(locale, "when.at", { day, time });
}

/** A short form for a list row: the time today, else "amanhã", a weekday within the week, else a short date. */
export function formatAtShort(at: number, now: number, locale: Locale, zone: string = localZone()): string {
  const a = wallClock(at, zone);
  const n = wallClock(now, zone);
  const days = Math.round((Date.UTC(a.year, a.month - 1, a.day) - Date.UTC(n.year, n.month - 1, n.day)) / DAY);
  if (days === 0) return new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit", timeZone: zone }).format(at);
  if (days === 1) return translate(locale, "when.tomorrow");
  if (days > 1 && days < 7) return new Intl.DateTimeFormat(locale, { weekday: "short", timeZone: zone }).format(at).replace(/\.$/, "");
  return new Intl.DateTimeFormat(locale, {
    day: "numeric",
    month: "short",
    ...(a.year !== n.year ? { year: "numeric" } : {}),
    timeZone: zone,
  })
    .format(at)
    .replace(/\.$/, "");
}

/** `<input type="date">` and `type="time"` values for `at` in `zone`. */
export function inputValues(at: number, zone: string = localZone()): { date: string; time: string } {
  const w = wallClock(at, zone);
  const p = (n: number) => String(n).padStart(2, "0");
  return { date: `${w.year}-${p(w.month)}-${p(w.day)}`, time: `${p(w.hour)}:${p(w.minute)}` };
}

export type PickCheck = { ok: true; at: number } | { ok: false; error: "invalid" | "past" | "tooFar"; at: number | null };

/**
 * The picker's date and time (input values) as an instant in `zone`, checked: at least a minute ahead, at most
 * MAX_AHEAD_DAYS (the server's limit, less a minute so a slow send still fits).
 */
export function checkPick(date: string, time: string, now: number, zone: string = localZone()): PickCheck {
  const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  // `HH:MM`, or `HH:MM:SS(.sss)` (Safari's time input with a step): seconds are dropped (the server takes minutes).
  const t = /^(\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?$/.exec(time);
  if (!d || !t) return { ok: false, error: "invalid", at: null };
  const at = zonedTime(Number(d[1]), Number(d[2]), Number(d[3]), Number(t[1]), Number(t[2]), zone);
  if (!Number.isFinite(at)) return { ok: false, error: "invalid", at: null };
  if (at < now + MIN) return { ok: false, error: "past", at };
  if (at > now + MAX_AHEAD_MS - MIN) return { ok: false, error: "tooFar", at };
  return { ok: true, at };
}

/** Where the picker starts: tomorrow at 08:00. */
export const defaultPick = (now: number, zone: string = localZone()): number => dayAt(now, 1, 8, 0, zone);

/** The zone's name in the UI language ("Horário de Brasília", "Brasilia Time"); its city when Intl has no name. */
export function zoneName(zone: string, locale: string, at: number = Date.now()): string {
  try {
    const part = new Intl.DateTimeFormat(locale, { timeZone: zone, timeZoneName: "longGeneric" })
      .formatToParts(at)
      .find((p) => p.type === "timeZoneName")?.value;
    if (part && !/^GMT|^UTC/.test(part)) return part;
  } catch {
    // An old engine without `longGeneric`: the city below.
  }
  return (zone.split("/").pop() ?? zone).replace(/_/g, " ");
}
