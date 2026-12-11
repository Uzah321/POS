import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { warehousesApi } from '../api';
import { useAuthStore } from '../stores/authStore';
import { actualNow, shopDateKey } from './clock';

/**
 * The day, week or month a stock report covers (Stock Movement, Cleaning
 * Materials, Kitchen Ingredients, Production), in the shop's own days; picked
 * with <PeriodBar>.
 */
export type Period = 'day' | 'week' | 'month' | 'custom';

export const PERIODS: { value: Period; label: string }[] = [
  { value: 'day', label: 'Daily' },
  { value: 'week', label: 'Weekly' },
  { value: 'month', label: 'Monthly' },
  { value: 'custom', label: 'Custom' },
];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export const DAY_KEY = /^\d{4}-\d{2}-\d{2}$/;

// yyyy-mm-dd sums in UTC, so no device time zone moves a day.
const toUtc = (key: string) => { const [y, m, d] = key.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d)); };
const keyOf = (d: Date) => d.toISOString().slice(0, 10);
const addDays = (key: string, n: number) => { const d = toUtc(key); d.setUTCDate(d.getUTCDate() + n); return keyOf(d); };
const addMonths = (key: string, n: number) => { const d = toUtc(key); return keyOf(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + n, 1))); };
const monday = (key: string) => addDays(key, -((toUtc(key).getUTCDay() + 6) % 7));
const monthEnd = (key: string) => addDays(addMonths(key, 1), -1);
/** 2026-12-11 as "11 Dec 2026". */
export const longDay = (key: string) => { const d = toUtc(key); return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`; };

/** The days a period covers: the day, its Monday–Sunday week, or its month. */
function rangeOf(period: Period, anchor: string, custom: { from: string; to: string }): { from: string; to: string } {
  if (period === 'day') return { from: anchor, to: anchor };
  if (period === 'week') { const from = monday(anchor); return { from, to: addDays(from, 6) }; }
  if (period === 'month') { const from = `${anchor.slice(0, 7)}-01`; return { from, to: monthEnd(from) }; }
  return custom;
}

function rangeLabel(period: Period, from: string, to: string): string {
  if (period === 'day') return longDay(from);
  if (period === 'month') { const d = toUtc(from); return `${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`; }
  return from === to ? longDay(from) : `${longDay(from)} – ${longDay(to)}`;
}

/** 12, 2.5, 0.125 — up to 3 places (weighed stock), no trailing zeros. */
export const qtyText = (n: number) => (Math.round(n * 1000) / 1000).toLocaleString('en-US', { maximumFractionDigits: 3 });

export interface ReportPeriod {
  period: Period;
  from: string;
  to: string;
  /** "11 Dec 2026", "7 Dec 2026 – 13 Dec 2026", "Dec 2026" */
  label: string;
  today: string;
  /** Whether the range can be asked for (custom dates may be half-typed). */
  valid: boolean;
  anchor: string;
  setAnchor: (key: string) => void;
  custom: { from: string; to: string };
  setCustom: (range: { from: string; to: string }) => void;
  pick: (p: Period) => void;
  /** The period before (-1) or after (1). */
  step: (n: number) => void;
}

export function useReportPeriod(): ReportPeriod {
  const today = shopDateKey(actualNow());
  const [period, setPeriod] = useState<Period>('day');
  const [anchor, setAnchor] = useState(today);
  const [custom, setCustom] = useState({ from: addDays(today, -6), to: today });
  const { from, to } = rangeOf(period, anchor, custom);

  return {
    period, from, to, today, anchor, setAnchor, custom, setCustom,
    label: rangeLabel(period, from, to),
    valid: DAY_KEY.test(from) && DAY_KEY.test(to) && from <= to,
    pick: (p) => {
      if (p === 'custom') setCustom({ from, to });
      setPeriod(p);
    },
    step: (n) => setAnchor((a) => (period === 'month' ? addMonths(a, n) : addDays(a, period === 'week' ? 7 * n : n))),
  };
}

export interface ReportWarehouse { id: number; name: string; branch?: { name?: string } | null }

/** The warehouses a stock report can be narrowed to — an admin's chosen branch's, or everyone's own — and the one chosen. */
export function useReportWarehouse(branchId: string) {
  const { user } = useAuthStore();
  const [chosen, setWarehouse] = useState('');
  const branch = branchId || (user?.roles?.includes('admin') ? '' : String(user?.branch?.id ?? ''));
  const { data: warehouses = [] } = useQuery({
    queryKey: ['warehouses', branch],
    queryFn: () => warehousesApi.list(branch ? { branch_id: Number(branch) } : {}).then((r) => (r.data?.data ?? []) as ReportWarehouse[]),
    staleTime: 120000,
  });
  const warehouse = warehouses.some((w) => String(w.id) === chosen) ? chosen : '';
  const where = warehouse
    ? warehouses.find((w) => String(w.id) === warehouse)?.name
    : (branchId ? warehouses[0]?.branch?.name : undefined);
  return { warehouses, warehouse, setWarehouse, where };
}
