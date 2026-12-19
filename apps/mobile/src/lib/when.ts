import { MAX_AHEAD_MS, wallClock, fromWallClock, snoozePresets, sendPresets, type PresetKey } from "@freecorps/mail-core/when";
export { MAX_AHEAD_MS, wallClock, fromWallClock, snoozePresets, sendPresets, type WallClock, type Preset, type PresetKey } from "@freecorps/mail-core/when";
import { translate, type Locale, type StringKey } from "../i18n/strings";
import { clockOf, formatWhen } from "./format";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

export const presetLabel = (k: PresetKey): StringKey => `when.preset.${k}`;

/** Whether `t` is a time the server takes: in the future (a minute out at least) and at most 366 days ahead. */
export function validLater(t: number, now: number): boolean {
  return Number.isFinite(t) && t > now + MIN && t <= now + MAX_AHEAD_MS;
}

/** The first time the "Escolher…" picker shows: the next full hour, an hour from now at least. */
export function defaultCustom(now: number): number {
  return Math.ceil((now + HOUR) / HOUR) * HOUR;
}

/**
 * A later time as a menu or a banner says it: "hoje, 18:00", "amanhã, 08:00", "seg., 08:00" within a week, else
 * "12 de dez., 08:00" (with the year when it is not this one).
 */
export function formatLater(t: number, now: number, locale: Locale, device24h = false, timeZone?: string): string {
  const zone = timeZone ? { timeZone } : {};
  const time = new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit", ...clockOf(locale, device24h), ...zone }).format(t);
  const a = wallClock(now, timeZone);
  const b = wallClock(t, timeZone);
  const days = Math.round((Date.UTC(b.year, b.month - 1, b.day) - Date.UTC(a.year, a.month - 1, a.day)) / DAY);
  let day: string;
  if (days === 0) day = translate(locale, "when.today");
  else if (days === 1) day = translate(locale, "when.tomorrow");
  else if (days > 1 && days < 7) day = new Intl.DateTimeFormat(locale, { weekday: "short", ...zone }).format(t);
  else day = new Intl.DateTimeFormat(locale, { day: "numeric", month: "short", ...(b.year !== a.year ? { year: "numeric" } : {}), ...zone }).format(t);
  return `${day}, ${time}`;
}

/** How long ago, short (a timeline entry): "agora", "5 min", "2 h", then the list's date ("ontem", "seg.", "12 de nov."). */
export function formatAgo(t: number, now: number, locale: Locale, device24h = false): string {
  const d = Math.max(0, now - t);
  if (d < MIN) return translate(locale, "when.now");
  if (d < HOUR) return translate(locale, "when.minutes", { count: Math.floor(d / MIN) });
  if (d < DAY) return translate(locale, "when.hours", { count: Math.floor(d / HOUR) });
  return formatWhen(t, now, locale, device24h);
}

/**
 * Android's Material dialogs: the date dialog gives the picked day as UTC midnight, the time dialog the picked hour
 * and minute on the device's clock. Together: that day at that time, in the device's time zone.
 */
export function combineDateTime(dayUtcMidnight: number, time: number, timeZone?: string): number {
  const d = new Date(dayUtcMidnight);
  const t = wallClock(time, timeZone);
  return fromWallClock({ year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(), hour: t.hour, minute: t.minute }, timeZone);
}

/** A choice of a "later" menu: a preset with its time, ready to show. */
export interface LaterChoice {
  key: PresetKey;
  label: string;
  /** "amanhã, 08:00". */
  detail: string;
  at: number;
}

export function laterChoices(kind: "snooze" | "send", o: { now: number; timeZone?: string | undefined; locale: Locale; clock24: boolean }): LaterChoice[] {
  const list = kind === "snooze" ? snoozePresets(o.now, o.timeZone) : sendPresets(o.now, o.timeZone);
  return list.map((p) => ({ key: p.key, at: p.at, label: translate(o.locale, presetLabel(p.key)), detail: formatLater(p.at, o.now, o.locale, o.clock24, o.timeZone) }));
}
