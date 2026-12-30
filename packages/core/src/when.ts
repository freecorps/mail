import { TONIGHT } from "./index";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** How far ahead the server takes a snooze or a scheduled send. */
export const MAX_AHEAD_DAYS = 366;
export const MAX_AHEAD_MS = MAX_AHEAD_DAYS * DAY;

export interface WallClock {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  /** 1 = Monday … 7 = Sunday (ISO). */
  weekday: number;
}

const WEEKDAYS: Record<string, number> = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };
const formatters = new Map<string, Intl.DateTimeFormat>();

/** The wall clock at `ms` in `timeZone` (an IANA name; undefined: the device's). */
export function wallClock(ms: number, timeZone?: string): WallClock {
  if (timeZone) {
    try {
      let f = formatters.get(timeZone);
      if (!f) {
        f = new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", weekday: "short" });
        formatters.set(timeZone, f);
      }
      const p = Object.fromEntries(f.formatToParts(ms).map((x) => [x.type, x.value]));
      return { year: +p.year!, month: +p.month!, day: +p.day!, hour: +p.hour! % 24, minute: +p.minute!, weekday: WEEKDAYS[p.weekday!] ?? 1 };
    } catch {
      /* the device's zone below */
    }
  }
  const d = new Date(ms);
  return { year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate(), hour: d.getHours(), minute: d.getMinutes(), weekday: ((d.getDay() + 6) % 7) + 1 };
}

/** The instant a wall-clock time in `timeZone` names (a time skipped by a DST jump lands just after it). */
export function fromWallClock(w: Pick<WallClock, "year" | "month" | "day" | "hour" | "minute">, timeZone?: string): number {
  if (!timeZone) return new Date(w.year, w.month - 1, w.day, w.hour, w.minute, 0, 0).getTime();
  const guess = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute);
  const offset = (ms: number) => {
    const x = wallClock(ms, timeZone);
    return Date.UTC(x.year, x.month - 1, x.day, x.hour, x.minute) - Math.floor(ms / MIN) * MIN;
  };
  const first = guess - offset(guess - DAY);
  const second = guess - offset(guess + DAY);
  // Either matches the wall time asked for; neither does inside a spring-forward gap: then the later one (after it).
  const same = (ms: number) => {
    const x = wallClock(ms, timeZone);
    return x.year === w.year && x.month === w.month && x.day === w.day && x.hour === w.hour && x.minute === w.minute;
  };
  if (same(first)) return first;
  if (same(second)) return second;
  return Math.max(first, second);
}

/** The same wall time `days` later (calendar days in the zone, so a DST change keeps 08:00 at 08:00). */
export function dayAt(now: number, timeZone: string | undefined, days: number, hour: number, minute = 0): number {
  const w = wallClock(now, timeZone);
  const noon = fromWallClock({ ...w, hour: 12, minute: 0 }, timeZone) + days * DAY;
  const d = wallClock(noon, timeZone);
  return fromWallClock({ year: d.year, month: d.month, day: d.day, hour, minute }, timeZone);
}

export type PresetKey = "tonight" | "tomorrow" | "nextWeek" | "tomorrowMorning" | "tomorrowAfternoon" | "monday";
export interface Preset<K extends PresetKey = PresetKey> {
  key: K;
  at: number;
}

/**
 * Snooze ("Adiar"): Hoje à noite (19:00, while it is still more than an hour away), Amanhã (08:00), Próxima semana
 * (Monday 08:00; not when that is tomorrow). In the device's time zone.
 */
export function snoozePresets(now: number, timeZone?: string) {
  const out: Preset<"tonight" | "tomorrow" | "nextWeek">[] = [];
  const tonight = dayAt(now, timeZone, 0, TONIGHT);
  if (tonight - now > HOUR) out.push({ key: "tonight", at: tonight });
  const tomorrow = dayAt(now, timeZone, 1, 8);
  out.push({ key: "tomorrow", at: tomorrow });
  const w = wallClock(now, timeZone);
  const toMonday = (8 - w.weekday) % 7 || 7;
  if (toMonday > 1) out.push({ key: "nextWeek", at: dayAt(now, timeZone, toMonday, 8) });
  return out;
}

/** "Enviar mais tarde": Amanhã de manhã (08:00), Amanhã à tarde (13:00), Segunda de manhã (08:00; not when that is tomorrow). */
export function sendPresets(now: number, timeZone?: string) {
  const w = wallClock(now, timeZone);
  const toMonday = (8 - w.weekday) % 7 || 7;
  const out: Preset<"tomorrowMorning" | "tomorrowAfternoon" | "monday">[] = [
    { key: "tomorrowMorning", at: dayAt(now, timeZone, 1, 8) },
    { key: "tomorrowAfternoon", at: dayAt(now, timeZone, 1, 13) },
  ];
  if (toMonday > 1) out.push({ key: "monday", at: dayAt(now, timeZone, toMonday, 8) });
  return out;
}
