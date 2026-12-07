import { useMemo, useState } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { ChevronLeft, ChevronRight, FileSpreadsheet, Loader2, Printer, Search } from 'lucide-react';
import { reportsApi, warehousesApi } from '../../api';
import { useAuthStore } from '../../stores/authStore';
import { exportToExcel } from '../../utils/excel';
import { actualNow, shopDateKey } from '../../lib/clock';

// Inventory Transactions Movement: each product's stock at the start of a day,
// week or month, what moved it, and its stock at the end. See the backend's
// App\Support\StockMovements for where each column comes from.

type Period = 'day' | 'week' | 'month' | 'custom';

interface Row {
  product_id: number;
  code: string;
  barcode?: string | null;
  description: string;
  unit?: string | null;
  opening: number;
  sales: number;
  grv: number;
  transfers: number;
  adjusted: number;
  issued: number;
  produced: number;
  closing: number;
}

interface Warehouse { id: number; name: string; branch?: { name?: string } | null }

interface Report {
  from: string;
  to: string;
  rows: Row[];
  totals: Omit<Row, 'product_id' | 'code' | 'barcode' | 'description' | 'unit'>;
  has_produced: boolean;
}

type Column = { key: keyof Report['totals']; label: string };

const BASE_COLUMNS: Column[] = [
  { key: 'opening', label: 'Opening Qty' },
  { key: 'sales', label: 'Sales' },
  { key: 'grv', label: 'GRV Qty' },
  { key: 'transfers', label: 'Transfers Qty' },
  { key: 'adjusted', label: 'Adjusted Qty' },
  { key: 'issued', label: 'Issued Qty' },
];
const PRODUCED: Column = { key: 'produced', label: 'Produced Qty' };
const CLOSING: Column = { key: 'closing', label: 'Closing Qty' };

const PERIODS: { value: Period; label: string }[] = [
  { value: 'day', label: 'Daily' },
  { value: 'week', label: 'Weekly' },
  { value: 'month', label: 'Monthly' },
  { value: 'custom', label: 'Custom' },
];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAY_KEY = /^\d{4}-\d{2}-\d{2}$/;

// yyyy-mm-dd sums in UTC, so no device time zone moves a day.
const toUtc = (key: string) => { const [y, m, d] = key.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d)); };
const keyOf = (d: Date) => d.toISOString().slice(0, 10);
const addDays = (key: string, n: number) => { const d = toUtc(key); d.setUTCDate(d.getUTCDate() + n); return keyOf(d); };
const addMonths = (key: string, n: number) => { const d = toUtc(key); return keyOf(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + n, 1))); };
const monday = (key: string) => addDays(key, -((toUtc(key).getUTCDay() + 6) % 7));
const monthEnd = (key: string) => addDays(addMonths(key, 1), -1);
const longDay = (key: string) => { const d = toUtc(key); return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`; };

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
const qty = (n: number) => (Math.round(n * 1000) / 1000).toLocaleString('en-US', { maximumFractionDigits: 3 });

const field = 'border border-gray-200 rounded-lg px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500';

export default function StockMovementReport({ branchId, categoryId }: { branchId: string; categoryId: string }) {
  const { user } = useAuthStore();
  const today = shopDateKey(actualNow());
  const [period, setPeriod] = useState<Period>('day');
  const [anchor, setAnchor] = useState(today);
  const [custom, setCustom] = useState({ from: addDays(today, -6), to: today });
  const [warehouseId, setWarehouseId] = useState('');
  const [search, setSearch] = useState('');
  const [movedOnly, setMovedOnly] = useState(false);
  const { from, to } = rangeOf(period, anchor, custom);

  // The branch's warehouses (an admin's chosen branch, or everyone's own).
  const warehouseBranch = branchId || (user?.roles?.includes('admin') ? '' : String(user?.branch?.id ?? ''));
  const { data: warehouses = [] } = useQuery({
    queryKey: ['warehouses', warehouseBranch],
    queryFn: () => warehousesApi.list(warehouseBranch ? { branch_id: Number(warehouseBranch) } : {}).then((r) => (r.data?.data ?? []) as Warehouse[]),
    staleTime: 120000,
  });
  const warehouse = warehouses.some((w) => String(w.id) === warehouseId) ? warehouseId : '';

  const { data, isFetching, isPending, error, refetch } = useQuery({
    queryKey: ['report-stock-movement', from, to, branchId, warehouse, categoryId],
    queryFn: () => reportsApi.stockMovement({
      from, to,
      ...(branchId ? { branch_id: Number(branchId) } : {}),
      ...(warehouse ? { warehouse_id: Number(warehouse) } : {}),
      ...(categoryId ? { category_id: Number(categoryId) } : {}),
    }).then((r) => r.data?.data as Report),
    placeholderData: keepPreviousData,
    staleTime: 0,
    enabled: DAY_KEY.test(from) && DAY_KEY.test(to) && from <= to,
  });

  const hasProduced = !!data?.has_produced;
  const columns = useMemo(() => [...BASE_COLUMNS, ...(hasProduced ? [PRODUCED] : []), CLOSING], [hasProduced]);
  const rows = useMemo(() => {
    const term = search.trim().toLowerCase();
    return (data?.rows ?? []).filter((r) =>
      (!movedOnly || ['sales', 'grv', 'transfers', 'adjusted', 'issued', 'produced'].some((k) => r[k as keyof Row] !== 0))
      && (!term || r.description.toLowerCase().includes(term) || r.code.toLowerCase().includes(term) || (r.barcode ?? '').toLowerCase().includes(term)));
  }, [data, search, movedOnly]);
  // The totals of the rows shown (all of them unless searched or narrowed).
  const totals = useMemo(() => {
    const t = Object.fromEntries(columns.map((c) => [c.key, 0])) as Record<string, number>;
    for (const r of rows) for (const c of columns) t[c.key] += r[c.key];
    return t;
  }, [rows, columns]);

  const label = rangeLabel(period, from, to);
  const where = warehouse ? warehouses.find((w) => String(w.id) === warehouse)?.name : (branchId ? warehouses[0]?.branch?.name : undefined);
  const step = (n: number) => setAnchor((a) => (period === 'month' ? addMonths(a, n) : addDays(a, period === 'week' ? 7 * n : n)));
  const pickPeriod = (p: Period) => {
    if (p === 'custom') setCustom({ from, to });
    setPeriod(p);
  };

  const exportExcel = () => exportToExcel([
    ['Inventory Transactions Movement', label, where ?? ''],
    [],
    ['Code', 'Description', 'Unit', ...columns.map((c) => c.label)],
    ...rows.map((r) => [r.code, r.description, r.unit ?? '', ...columns.map((c) => r[c.key])]),
    [],
    ['', 'TOTAL', '', ...columns.map((c) => Math.round(totals[c.key] * 1000) / 1000)],
  ], `stock-movement-${from}-to-${to}`, 'Stock Movement');

  const print = () => {
    const esc = (t: string) => t.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c] as string));
    const cell = (n: number) => `<td class="n${n < 0 ? ' neg' : ''}">${qty(n)}</td>`;
    const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Stock Movement ${esc(label)}</title><style>
  * { margin:0; padding:0; box-sizing:border-box; }
  body { font-family: Arial, sans-serif; font-size:10px; color:#000; padding:8mm; }
  h1 { font-size:15px; text-align:center; } .sub { text-align:center; color:#444; margin:2px 0 8px; font-size:11px; }
  table { width:100%; border-collapse:collapse; } th, td { border:1px solid #d1d5db; padding:3px 5px; }
  th { background:#f3f4f6; font-size:9px; text-transform:uppercase; text-align:left; } th.n, td.n { text-align:right; }
  td.neg { color:#b91c1c; } tfoot td { font-weight:bold; background:#f9fafb; }
  @media print { @page { margin:8mm; size:A4 landscape; } }
</style></head><body>
<h1>INVENTORY TRANSACTIONS MOVEMENT</h1>
<div class="sub">${esc(label)}${where ? ` &middot; ${esc(where)}` : ''} &middot; Printed ${esc(longDay(today))}</div>
<table><thead><tr><th>Code</th><th>Description</th>${columns.map((c) => `<th class="n">${c.label}</th>`).join('')}</tr></thead>
<tbody>${rows.map((r) => `<tr><td>${esc(r.code)}</td><td>${esc(r.description)}${r.unit ? ` (${esc(r.unit)})` : ''}</td>${columns.map((c) => cell(r[c.key])).join('')}</tr>`).join('')}</tbody>
<tfoot><tr><td colspan="2">TOTAL (${rows.length} items)</td>${columns.map((c) => cell(totals[c.key])).join('')}</tr></tfoot></table>
</body></html>`;
    const w = window.open('', '_blank', 'width=1100,height=750,toolbar=0,scrollbars=1');
    if (!w) { alert('Allow pop-ups to print reports'); return; }
    w.document.write(html);
    w.document.close();
    w.focus();
    setTimeout(() => w.print(), 400);
  };

  const message = (error as { response?: { data?: { message?: string } } } | null)?.response?.data?.message;

  return (
    <div className="bg-white rounded-md p-5 shadow-sm border border-gray-100 space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="font-semibold text-gray-800 flex items-center gap-2">
            Inventory Transactions Movement {isFetching && <Loader2 size={14} className="animate-spin text-gray-400" />}
          </h3>
          <p className="text-sm text-gray-500 mt-0.5">{label}{where ? ` · ${where}` : ''}</p>
        </div>
        <div className="flex gap-2">
          <button type="button" onClick={print} disabled={!rows.length}
            className="flex items-center gap-1.5 bg-gray-700 hover:bg-gray-800 disabled:opacity-40 text-white text-xs font-semibold px-3 py-1.5 rounded-md">
            <Printer size={13} /> Print
          </button>
          <button type="button" onClick={exportExcel} disabled={!rows.length}
            className="flex items-center gap-1.5 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-40 text-white text-xs font-semibold px-3 py-1.5 rounded-md">
            <FileSpreadsheet size={13} /> Export Excel
          </button>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <div className="inline-flex rounded-lg bg-gray-100 p-0.5" role="group" aria-label="Period">
          {PERIODS.map((p) => (
            <button key={p.value} type="button" onClick={() => pickPeriod(p.value)} aria-pressed={period === p.value}
              className={`px-3 py-1 text-xs font-semibold rounded-md ${period === p.value ? 'bg-white shadow-sm text-gray-900' : 'text-gray-500 hover:text-gray-800'}`}>
              {p.label}
            </button>
          ))}
        </div>
        {period === 'custom' ? (
          <div className="flex items-center gap-1">
            <input type="date" aria-label="From" value={custom.from} max={today} className={field}
              onChange={(e) => DAY_KEY.test(e.target.value) && setCustom((c) => ({ from: e.target.value, to: e.target.value > c.to ? e.target.value : c.to }))} />
            <span className="text-xs text-gray-400">to</span>
            <input type="date" aria-label="To" value={custom.to} max={today} className={field}
              onChange={(e) => DAY_KEY.test(e.target.value) && setCustom((c) => ({ from: e.target.value < c.from ? e.target.value : c.from, to: e.target.value }))} />
          </div>
        ) : (
          <div className="flex items-center gap-1">
            <button type="button" onClick={() => step(-1)} className="p-1.5 rounded-md hover:bg-gray-100 text-gray-600" aria-label="Previous"><ChevronLeft size={16} /></button>
            {period === 'month'
              ? <input type="month" aria-label="Month" value={anchor.slice(0, 7)} max={today.slice(0, 7)} className={field}
                  onChange={(e) => /^\d{4}-\d{2}$/.test(e.target.value) && setAnchor(`${e.target.value}-01`)} />
              : <input type="date" aria-label={period === 'week' ? 'Any day in the week' : 'Day'} value={anchor} max={today} className={field}
                  onChange={(e) => DAY_KEY.test(e.target.value) && setAnchor(e.target.value)} />}
            <button type="button" onClick={() => step(1)} disabled={to >= today} className="p-1.5 rounded-md hover:bg-gray-100 text-gray-600 disabled:opacity-30" aria-label="Next"><ChevronRight size={16} /></button>
          </div>
        )}
        {warehouses.length > 1 && (
          <select value={warehouse} onChange={(e) => setWarehouseId(e.target.value)} className={field} aria-label="Warehouse">
            <option value="">All warehouses</option>
            {warehouses.map((w) => <option key={w.id} value={w.id}>{w.name}{!branchId && w.branch?.name ? ` (${w.branch.name})` : ''}</option>)}
          </select>
        )}
        <div className="relative">
          <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-400" />
          <input type="search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Code or description" className={`${field} pl-8 w-52`} />
        </div>
        <label className="flex items-center gap-1.5 text-sm text-gray-600 select-none">
          <input type="checkbox" checked={movedOnly} onChange={(e) => setMovedOnly(e.target.checked)} className="rounded border-gray-300" />
          Only items that moved
        </label>
      </div>

      <p className="text-xs text-gray-400">
        Sales are less voids and refunds put back on the shelf. GRV: goods received on purchase orders. Transfers: + received, − sent.
        Adjusted: stock added or removed, wastage, corrections and stocktakes. Issued: used in production or issued out
        {data?.has_produced ? '; Produced: what production made' : ''}. Closing = Opening − Sales + GRV + Transfers + Adjusted − Issued{data?.has_produced ? ' + Produced' : ''}.
      </p>

      {error ? (
        <div className="flex items-center gap-3 text-sm text-red-600">
          <span>Couldn’t load the report: {message ?? 'the server didn’t answer.'}</span>
          <button type="button" onClick={() => refetch()} className="underline font-semibold">Try again</button>
        </div>
      ) : (
        <div className="overflow-x-auto border border-gray-100 rounded-md">
          <table className="w-full text-sm">
            <thead className="bg-gray-50 text-gray-500 text-xs uppercase tracking-wide">
              <tr>
                <th className="text-left font-semibold px-3 py-2">Code</th>
                <th className="text-left font-semibold px-3 py-2">Description</th>
                {columns.map((c) => <th key={c.key} className="text-right font-semibold px-3 py-2 whitespace-nowrap">{c.label}</th>)}
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-50">
              {rows.map((r) => (
                <tr key={r.product_id} className="hover:bg-gray-50/60">
                  <td className="px-3 py-1.5 font-mono text-xs text-gray-600 whitespace-nowrap">{r.code || '—'}</td>
                  <td className="px-3 py-1.5 text-gray-900">{r.description}{r.unit ? <span className="text-gray-400"> ({r.unit})</span> : null}</td>
                  {columns.map((c) => (
                    <td key={c.key} className={`px-3 py-1.5 text-right tabular-nums ${c.key === 'closing' || c.key === 'opening' ? 'font-semibold' : ''} ${r[c.key] < 0 ? 'text-red-600' : r[c.key] === 0 ? 'text-gray-300' : 'text-gray-800'}`}>
                      {qty(r[c.key])}
                    </td>
                  ))}
                </tr>
              ))}
              {!rows.length && (
                <tr><td colSpan={columns.length + 2} className="px-3 py-10 text-center text-gray-400">
                  {isPending || isFetching ? 'Loading…' : 'No stock and no movement in this period'}
                </td></tr>
              )}
            </tbody>
            {rows.length > 0 && (
              <tfoot className="bg-gray-50 font-semibold text-gray-900">
                <tr>
                  <td className="px-3 py-2" colSpan={2}>Total ({rows.length} item{rows.length === 1 ? '' : 's'})</td>
                  {columns.map((c) => <td key={c.key} className={`px-3 py-2 text-right tabular-nums ${totals[c.key] < 0 ? 'text-red-600' : ''}`}>{qty(totals[c.key])}</td>)}
                </tr>
              </tfoot>
            )}
          </table>
        </div>
      )}
    </div>
  );
}
