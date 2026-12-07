/**
 * The actual time, and the shop's time zone, for every time a till prints or
 * shows.
 *
 * A receipt carries the time the server recorded the sale, and the server
 * keeps internet time. A device whose own clock is out (a PC that never sets
 * its clock — one here ran 2 minutes slow) or that's set to another time zone
 * would show one time on its screen and print another. So the till asks the
 * server (GET /api/time) how far out its own clock is, then:
 *  - prints and shows times in the shop's time zone (the server's
 *    BUSINESS_TIMEZONE, Harare by default), whatever the device is set to;
 *  - shows the actual time on its clocks, and prints it on a receipt made
 *    while the server can't be reached;
 *  - warns while the device's clock or time zone is wrong (ClockBanner), so
 *    the device gets fixed and its own clock agrees too.
 *
 * Dates are always day/month/year and times 24-hour, built from their parts:
 * receipts used to print a locale string and read it back, which on a
 * day-first device turned 6 December into 12 June and lost the time from
 * the 13th on.
 */
import { useEffect, useState } from 'react';
import { create } from 'zustand';

const ZONE_KEY = 'core.shop-timezone';
// The same server the API calls go to (lib/axios).
const TIME_URL = `${(import.meta.env.VITE_API_URL || '').trim().replace(/\/+$/, '') || '/api'}/time`;
const SYNC_EVERY_MS = 10 * 60 * 1000;
/** Readings taken each time; fewer when one comes back quickly. */
const SAMPLES = 3;
const QUICK_REPLY_MS = 200;
/** A reply slower than this can't time the clock closely enough. */
const MAX_ROUND_TRIP_MS = 4000;
/** A device clock within this of the actual time is taken as right. */
const CLOSE_ENOUGH_MS = 2000;
/** A device clock this far out is shown as wrong. */
const WARN_AFTER_MS = 60 * 1000;

function validZone(zone: unknown): zone is string {
  if (typeof zone !== 'string' || !zone) return false;
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

function savedZone(): string | null {
  try {
    const zone = localStorage.getItem(ZONE_KEY);
    return validZone(zone) ? zone : null;
  } catch {
    return null;
  }
}

interface ClockState {
  /** The actual time less this device's clock, in ms (0 until measured). */
  offsetMs: number;
  measured: boolean;
  /** The shop's time zone, as the server last gave it; null: use the device's. */
  timeZone: string | null;
}

export const useClockStore = create<ClockState>()(() => ({ offsetMs: 0, measured: false, timeZone: savedZone() }));

/** The actual time now, by this device's clock put right. */
export function actualNow(): Date {
  return new Date(Date.now() + useClockStore.getState().offsetMs);
}

let measuring: Promise<void> | null = null;
let lastMeasured = 0;

/** Asks the server for the time and the shop's time zone. Never throws. */
export function syncClock(): Promise<void> {
  if (!measuring) measuring = measure().finally(() => { measuring = null; });
  return measuring;
}

interface Sample { offsetMs: number; roundTripMs: number; zone: unknown }

async function sample(): Promise<Sample | null> {
  const sent = Date.now();
  const res = await fetch(TIME_URL, { cache: 'no-store' });
  const back = Date.now();
  if (!res.ok) return null;
  const body = await res.json();
  if (typeof body?.now_ms !== 'number') return null;
  // Taken as read halfway through the round trip, so out by at most half of it.
  return { offsetMs: body.now_ms - (sent + back) / 2, roundTripMs: back - sent, zone: body.timezone };
}

async function measure(): Promise<void> {
  try {
    // The quickest of a few replies is the closest reading (one can wait
    // behind the page's other requests); each is used as soon as it's the best.
    let best: Sample | null = null;
    for (let i = 0; i < SAMPLES; i++) {
      const s = await sample();
      if (!s) break;
      if (best && s.roundTripMs >= best.roundTripMs) continue;
      best = s;
      const patch: Partial<ClockState> = {};
      if (validZone(s.zone)) {
        patch.timeZone = s.zone;
        try { localStorage.setItem(ZONE_KEY, s.zone); } catch { /* private mode */ }
      }
      if (s.roundTripMs <= MAX_ROUND_TRIP_MS) {
        // Within a couple of seconds is the device's clock being right, give or
        // take the reading: leave it be, so the till shows exactly what it does.
        patch.offsetMs = Math.abs(s.offsetMs) < CLOSE_ENOUGH_MS ? 0 : Math.round(s.offsetMs);
        patch.measured = true;
        lastMeasured = Date.now();
      }
      useClockStore.setState(patch);
      if (s.roundTripMs < QUICK_REPLY_MS) break;
    }
  } catch {
    // Server not answering: keep what was last measured.
  }
}

// One timer for the whole page, however many clocks are showing.
let users = 0;
let timer: ReturnType<typeof setInterval> | null = null;
const syncNow = () => void syncClock();
// Back from the device's own date & time settings: see whether it's put right.
const syncWhenShown = () => {
  if (document.visibilityState === 'visible' && Date.now() - lastMeasured > 5000) void syncClock();
};

function useClockSync() {
  useEffect(() => {
    users += 1;
    if (users === 1) {
      void syncClock();
      timer = setInterval(syncNow, SYNC_EVERY_MS);
      window.addEventListener('online', syncNow);
      document.addEventListener('visibilitychange', syncWhenShown);
    }
    return () => {
      users -= 1;
      if (users === 0) {
        if (timer) clearInterval(timer);
        timer = null;
        window.removeEventListener('online', syncNow);
        document.removeEventListener('visibilitychange', syncWhenShown);
      }
    };
  }, []);
}

/** The actual time, ticking every second (or not, with tick false), for an on-screen clock. */
export function useActualTime(tick = true): Date {
  useClockSync();
  const offsetMs = useClockStore((s) => s.offsetMs);
  useClockStore((s) => s.timeZone); // shown in it: show again when it arrives
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!tick) return;
    // On each whole second, so the seconds change when the device's own do.
    let t: ReturnType<typeof setTimeout>;
    const untilNextSecond = () => 1005 - ((Date.now() + useClockStore.getState().offsetMs) % 1000);
    const next = () => { setNow(Date.now()); t = setTimeout(next, untilNextSecond()); };
    t = setTimeout(next, untilNextSecond());
    return () => clearTimeout(t);
  }, [tick]);
  return new Date(now + offsetMs);
}

/** Options for toLocale…String() to show a time in the shop's time zone. */
export function inShopZone(options: Intl.DateTimeFormatOptions = {}): Intl.DateTimeFormatOptions {
  const zone = useClockStore.getState().timeZone;
  return zone ? { ...options, timeZone: zone } : options;
}

interface Parts { year: number; month: number; day: number; hour: number; minute: number; second: number }

const formatters = new Map<string, Intl.DateTimeFormat>();

function partsOf(at: Date, zone: string | null): Parts {
  const key = zone ?? '';
  let f = formatters.get(key);
  if (!f) {
    f = new Intl.DateTimeFormat('en-GB', {
      ...(zone ? { timeZone: zone } : {}),
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
    });
    formatters.set(key, f);
  }
  const p: Record<string, number> = {};
  for (const part of f.formatToParts(at)) if (part.type !== 'literal') p[part.type] = Number(part.value);
  // Some browsers say 24 for midnight with hour12 off.
  return { year: p.year, month: p.month, day: p.day, hour: p.hour % 24, minute: p.minute, second: p.second };
}

const two = (n: number) => String(n).padStart(2, '0');

/** dd/mm/yyyy, in the shop's time zone. */
export function formatShopDate(at: Date): string {
  const p = partsOf(at, useClockStore.getState().timeZone);
  return `${two(p.day)}/${two(p.month)}/${p.year}`;
}

/** yyyy-mm-dd, the shop's calendar day (today: shopDateKey(actualNow())). */
export function shopDateKey(at: Date): string {
  const p = partsOf(at, useClockStore.getState().timeZone);
  return `${p.year}-${two(p.month)}-${two(p.day)}`;
}

/** HH:mm:ss (or HH:mm), 24-hour, in the shop's time zone. */
export function formatShopTime(at: Date, seconds = true): string {
  const p = partsOf(at, useClockStore.getState().timeZone);
  return seconds ? `${two(p.hour)}:${two(p.minute)}:${two(p.second)}` : `${two(p.hour)}:${two(p.minute)}`;
}

/**
 * A time as the server sends it: ISO with its zone ("2026-12-06T14:45:10.000000Z"),
 * or bare ("2026-12-06 14:45:10", from a raw query), which is UTC because
 * the server keeps every time in UTC.
 */
export function parseServerTime(value: unknown): Date | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (typeof value !== 'string' || !value.trim()) return null;
  let text = value.trim();
  const iso = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2})?)(\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/i.exec(text);
  if (iso) {
    const [, day, time, fraction, zone] = iso;
    const offset = !zone ? 'Z' : zone.toUpperCase() === 'Z' ? 'Z' : zone.includes(':') ? zone : `${zone.slice(0, 3)}:${zone.slice(3)}`;
    text = `${day}T${time}${fraction ? fraction.slice(0, 4) : ''}${offset}`;
  }
  const at = new Date(text);
  return Number.isNaN(at.getTime()) ? null : at;
}

/** Minutes ahead of UTC that `zone` is at `at`. */
function zoneOffsetMinutes(zone: string, at: Date): number {
  const p = partsOf(at, zone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return Math.round((asUtc - Math.floor(at.getTime() / 1000) * 1000) / 60000);
}

function utcLabel(minutes: number): string {
  const sign = minutes < 0 ? '-' : '+';
  const m = Math.abs(minutes);
  return `UTC${sign}${two(Math.floor(m / 60))}:${two(m % 60)}`;
}

function howFar(ms: number): string {
  const minutes = Math.round(ms / 60000);
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? '' : 's'}`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) {
    const rest = minutes % 60;
    return `${hours} hour${hours === 1 ? '' : 's'}${rest ? ` ${rest} min` : ''}`;
  }
  return `${Math.round(hours / 24)} days`;
}

export interface ClockProblem {
  /** e.g. "Its clock is 2 minutes slow." */
  problems: string[];
  /** The shop's time zone, e.g. "Harare (UTC+02:00)", when the device is set to another. */
  shopZone: string | null;
}

/** What's wrong with this device's date & time settings, or null when they agree with the actual time. */
export function useClockProblem(): ClockProblem | null {
  useClockSync();
  const { offsetMs, measured, timeZone } = useClockStore();
  const problems: string[] = [];
  if (measured && Math.abs(offsetMs) >= WARN_AFTER_MS) {
    problems.push(`Its clock is ${howFar(Math.abs(offsetMs))} ${offsetMs > 0 ? 'slow' : 'fast'}.`);
  }
  let shopZone: string | null = null;
  if (timeZone) {
    const at = actualNow();
    const shop = zoneOffsetMinutes(timeZone, at);
    const device = -at.getTimezoneOffset();
    if (shop !== device) {
      shopZone = `${timeZone.split('/').pop()?.replace(/_/g, ' ')} (${utcLabel(shop)})`;
      problems.push(`It's set to the ${utcLabel(device)} time zone, not the shop's ${shopZone}.`);
    }
  }
  return problems.length ? { problems, shopZone } : null;
}
