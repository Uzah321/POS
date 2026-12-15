import { useState } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { AreaChart, Area, BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer } from 'recharts';
import { Loader2 } from 'lucide-react';
import { reportsApi } from '../../api';
import { useCurrencyStore } from '../../stores/currencyStore';
import { actualNow, shopDateKey } from '../../lib/clock';

type Group = 'hour' | 'day' | 'week' | 'month';

/** One day, week or month: from `date` to `end` (yyyy-mm-dd, the shop's days), revenue less refunds; or one `hour` (0-23) of `date`. */
interface Point { date: string; end: string; hour?: number; revenue: number; transactions: number }
interface Trend { group: Group; points: Point[] }
interface Range { from: string; to: string }

const GROUPS: { value: Group; label: string }[] = [
  { value: 'hour', label: 'Hours' },
  { value: 'day', label: 'Days' },
  { value: 'week', label: 'Weeks' },
  { value: 'month', label: 'Months' },
];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const DAY_KEY = /^\d{4}-\d{2}-\d{2}$/;

// yyyy-mm-dd sums done in UTC, so no device time zone moves a day.
const toUtc = (key: string) => { const [y, m, d] = key.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d)); };
const keyOf = (d: Date) => d.toISOString().slice(0, 10);
const addDays = (key: string, n: number) => { const d = toUtc(key); d.setUTCDate(d.getUTCDate() + n); return keyOf(d); };

/** What each grouping opens on: today by the hour, the last 30 days, 12 weeks (from a Monday) or 12 months (from the 1st). */
function defaultRange(group: Group): Range {
  const to = shopDateKey(actualNow());
  const today = toUtc(to);
  if (group === 'hour') return { from: to, to };
  if (group === 'day') return { from: addDays(to, -29), to };
  if (group === 'week') return { from: addDays(to, -((today.getUTCDay() + 6) % 7) - 77), to };
  return { from: keyOf(new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - 11, 1))), to };
}

// The view this device last chose; today by the hour until then.
const GROUP_KEY = 'core.sales-trend-view';
function savedGroup(): Group {
  try {
    return GROUPS.find((g) => g.value === localStorage.getItem(GROUP_KEY))?.value ?? 'hour';
  } catch {
    return 'hour';
  }
}

const hourLabel = (h: number) => `${String(h % 24).padStart(2, '0')}:00`;

/** The hours worth showing: 6am to 9pm, and any outside that with something sold or refunded. */
function tradingHours(points: Point[]): Point[] {
  const busy = points.filter((p) => p.transactions || p.revenue).map((p) => p.hour ?? 0);
  const first = Math.min(6, ...busy);
  const last = Math.max(20, ...busy);
  return points.filter((p) => (p.hour ?? 0) >= first && (p.hour ?? 0) <= last);
}

function dayLabel(d: Date): string {
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
}

/** Under the chart (short) and in its tooltip (long): "6 Dec", "30 Nov – 6 Dec", "Dec 26". */
function periodLabel(p: Point, group: Group, long: boolean): string {
  if (!DAY_KEY.test(p.date)) return p.date;
  const start = toUtc(p.date);
  const end = toUtc(DAY_KEY.test(p.end) ? p.end : p.date);
  if (group === 'month') {
    const whole = start.getUTCDate() === 1 && toUtc(addDays(keyOf(end), 1)).getUTCDate() === 1;
    if (!long) return `${MONTHS[start.getUTCMonth()]} ${String(start.getUTCFullYear()).slice(2)}`;
    return whole ? `${MONTHS[start.getUTCMonth()]} ${start.getUTCFullYear()}` : `${dayLabel(start)} – ${dayLabel(end)} ${end.getUTCFullYear()}`;
  }
  if (group === 'week') return long ? `${dayLabel(start)} – ${dayLabel(end)} ${end.getUTCFullYear()}` : dayLabel(start);
  return long ? `${WEEKDAYS[start.getUTCDay()]} ${dayLabel(start)} ${start.getUTCFullYear()}` : dayLabel(start);
}

function short(n: number): string {
  const a = Math.abs(n);
  if (a >= 1e6) return `${+(n / 1e6).toFixed(1)}M`;
  if (a >= 1e4) return `${Math.round(n / 1e3)}k`;
  if (a >= 1e3) return `${+(n / 1e3).toFixed(1)}k`;
  return `${Math.round(n)}`;
}

const THEMES = {
  blue: {
    fill: [['5%', '#7c3aed', 0.45], ['55%', '#2563eb', 0.18], ['95%', '#06b6d4', 0]],
    line: ['#7c3aed', '#06b6d4'],
    bar: '#2563eb',
    ring: 'focus:ring-blue-500',
  },
  orange: {
    fill: [['5%', '#f97316', 0.5], ['60%', '#f59e0b', 0.15], ['95%', '#ef4444', 0]],
    line: ['#ef4444', '#f97316'],
    bar: '#ea580c',
    ring: 'focus:ring-orange-500',
  },
} as const;

interface Props {
  /** An admin's chosen branch; a branch's own staff get theirs from the server. */
  branchId?: number;
  theme: keyof typeof THEMES;
  height: number;
  className?: string;
  /** The dashboard's own last 30 days, shown by day when the server can't be reached. */
  fallback?: { date: string; revenue: number; transactions?: number }[];
}

/**
 * The dashboards' Sales Trend: one day's revenue by the hour (today to begin
 * with), or by day, week or month over any range. Until dates are picked it
 * follows the shop's day, so a dashboard left open overnight moves on to the
 * new one by itself.
 */
export default function SalesTrendChart({ branchId, theme, height, className = '', fallback = [] }: Props) {
  const { format: formatCurrency, activeCurrency } = useCurrencyStore();
  const symbol = activeCurrency?.symbol ?? '$';
  const rate = Number(activeCurrency?.exchange_rate) || 1;
  const [group, setGroup] = useState<Group>(savedGroup);
  const [picked, setPicked] = useState<Range | null>(null);
  const range = picked ?? defaultRange(group);
  const today = shopDateKey(actualNow());

  const { data, isFetching, isError } = useQuery({
    queryKey: ['sales-trend', range.from, range.to, group, branchId ?? 'all'],
    queryFn: () => reportsApi.salesTrend({ ...range, group, ...(branchId ? { branch_id: branchId } : {}) })
      .then((r): Trend => ({ group: r.data?.data?.group ?? group, points: r.data?.data?.points ?? [] })),
    placeholderData: keepPreviousData,
    staleTime: 0,
    refetchInterval: 30000,
    refetchOnWindowFocus: true,
  });

  const offline = isError && !data;
  const points: Point[] = offline
    ? fallback.map((f) => ({ date: f.date, end: f.date, revenue: Number(f.revenue) || 0, transactions: Number(f.transactions) || 0 }))
    : (data?.points ?? []);
  // What the points are, which is still the last view while the next one loads.
  const shownGroup: Group = offline ? 'day' : (data?.group ?? group);
  const byDate = new Map(points.map((p) => [p.date, p]));
  const total = points.reduce((s, p) => s + p.revenue, 0);
  const count = points.reduce((s, p) => s + p.transactions, 0);
  const t = THEMES[theme];
  const gradient = `salesTrend-${theme}`;

  const pickGroup = (g: Group) => {
    setGroup(g);
    setPicked(null);
    try { localStorage.setItem(GROUP_KEY, g); } catch { /* private mode */ }
  };
  const setFrom = (from: string) => { if (DAY_KEY.test(from)) setPicked({ from, to: from > range.to ? from : range.to }); };
  const setTo = (to: string) => { if (DAY_KEY.test(to)) setPicked({ from: to < range.from ? to : range.from, to }); };
  // Back on today: follow the day again rather than stay on this date.
  const setDay = (day: string) => { if (DAY_KEY.test(day)) setPicked(day === today ? null : { from: day, to: day }); };
  const dateInput = `border border-gray-200 rounded-lg px-2 py-1 text-xs text-gray-700 focus:outline-none focus:ring-2 ${t.ring}`;

  return (
    <div className={`bg-white rounded-lg p-5 shadow-sm border border-gray-100 ${className}`}>
      <div className="flex flex-wrap items-start justify-between gap-3 mb-5">
        <div>
          <h2 className="font-semibold text-gray-900 text-base flex items-center gap-2">
            Sales Trend {isFetching && <Loader2 size={14} className="animate-spin text-gray-400" />}
          </h2>
          <p className="text-xs text-gray-400 mt-0.5">
            {offline ? 'Last 30 days, from this device — the server isn’t answering' : `${formatCurrency(total)} · ${count} sale${count === 1 ? '' : 's'}`}
            {shownGroup === 'hour' && points.length > 0 && ` · ${points[0].date === today ? 'today' : periodLabel(points[0], 'day', true)}, by the hour`}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded-lg bg-gray-100 p-0.5" role="group" aria-label="Show sales by">
            {GROUPS.map((g) => (
              <button key={g.value} type="button" onClick={() => pickGroup(g.value)} aria-pressed={group === g.value}
                className={`px-2.5 py-1 text-xs font-semibold rounded-md transition-colors ${group === g.value ? 'bg-white shadow-sm text-gray-900' : 'text-gray-500 hover:text-gray-800'}`}>
                {g.label}
              </button>
            ))}
          </div>
          {group === 'hour' ? (
            <input type="date" aria-label="Day" value={range.from} max={today} onChange={(e) => setDay(e.target.value)} className={dateInput} />
          ) : (
          <div className="flex items-center gap-1">
            <input type="date" aria-label="From" value={range.from} max={today} onChange={(e) => setFrom(e.target.value)} className={dateInput} />
            <span className="text-xs text-gray-400">to</span>
            <input type="date" aria-label="To" value={range.to} max={today} onChange={(e) => setTo(e.target.value)} className={dateInput} />
          </div>
          )}
        </div>
      </div>
      {shownGroup === 'hour' ? (
      <div className="relative">
        {points.length > 0 && count === 0 && total === 0 && (
          <p className="absolute inset-0 flex items-center justify-center text-sm text-gray-400 pointer-events-none">
            {points[0].date === today ? 'No sales yet today' : 'No sales on this day'}
          </p>
        )}
        <ResponsiveContainer width="100%" height={height}>
          <BarChart data={tradingHours(points)}>
            <CartesianGrid vertical={false} stroke="#f1f5f9" />
            <XAxis dataKey="hour" tick={{ fontSize: 10, fill: '#94a3b8' }} minTickGap={8} tickLine={false} tickFormatter={(h) => hourLabel(Number(h))} />
            <YAxis tick={{ fontSize: 10, fill: '#94a3b8' }} width={48} tickFormatter={(v) => `${symbol}${short(Number(v) * rate)}`} />
            <Tooltip
              cursor={{ fill: '#f1f5f9' }}
              formatter={(v) => [formatCurrency(Number(v)), 'Revenue']}
              labelFormatter={(_, payload) => {
                const p = payload?.[0]?.payload as Point | undefined;
                return p ? `${hourLabel(p.hour ?? 0)} – ${hourLabel((p.hour ?? 0) + 1)} · ${p.transactions} sale${p.transactions === 1 ? '' : 's'}` : '';
              }}
              contentStyle={{ border: '1px solid #e2e8f0', fontSize: '12px' }} />
            <Bar dataKey="revenue" fill={t.bar} maxBarSize={24} radius={[4, 4, 0, 0]} />
          </BarChart>
        </ResponsiveContainer>
      </div>
      ) : (
      <ResponsiveContainer width="100%" height={height}>
        <AreaChart data={points}>
          <defs>
            <linearGradient id={`${gradient}-fill`} x1="0" y1="0" x2="0" y2="1">
              {t.fill.map(([offset, color, opacity]) => <stop key={offset} offset={offset} stopColor={color} stopOpacity={opacity} />)}
            </linearGradient>
            <linearGradient id={`${gradient}-line`} x1="0" y1="0" x2="1" y2="0">
              <stop offset="0%" stopColor={t.line[0]} />
              <stop offset="100%" stopColor={t.line[1]} />
            </linearGradient>
          </defs>
          <CartesianGrid strokeDasharray="3 3" stroke="#f1f5f9" />
          <XAxis dataKey="date" tick={{ fontSize: 10, fill: '#94a3b8' }} minTickGap={12}
            tickFormatter={(v) => { const p = byDate.get(String(v)); return p ? periodLabel(p, shownGroup, false) : String(v); }} />
          <YAxis tick={{ fontSize: 10, fill: '#94a3b8' }} width={48} tickFormatter={(v) => `${symbol}${short(Number(v) * rate)}`} />
          <Tooltip
            formatter={(v) => [formatCurrency(Number(v)), 'Revenue']}
            labelFormatter={(_, payload) => {
              const p = payload?.[0]?.payload as Point | undefined;
              return p ? `${periodLabel(p, shownGroup, true)} · ${p.transactions} sale${p.transactions === 1 ? '' : 's'}` : '';
            }}
            contentStyle={{ border: '1px solid #e2e8f0', fontSize: '12px' }} />
          <Area type="monotone" dataKey="revenue" stroke={`url(#${gradient}-line)`} fill={`url(#${gradient}-fill)`} strokeWidth={3}
            dot={points.length <= 16 ? { r: 3, strokeWidth: 0, fill: t.line[1] } : false} />
        </AreaChart>
      </ResponsiveContainer>
      )}
    </div>
  );
}
