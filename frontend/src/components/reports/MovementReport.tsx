import { useMemo, useState, type ReactNode } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { exportToExcel } from '../../utils/excel';
import { longDay, qtyText, useReportPeriod, useReportWarehouse } from '../../lib/reportPeriod';
import { printReport } from '../../lib/printReport';
import { PeriodBar, ReportError, ReportHeading, ReportSearch } from './ReportParts';
import StockIssuesTable, { type IssuedItems } from './StockIssuesTable';

export interface MovementColumn { key: string; label: string }

interface MovementRow {
  product_id?: number;
  ingredient_id?: number;
  code: string;
  barcode?: string | null;
  description: string;
  unit?: string | null;
  [figure: string]: unknown;
}

export interface MovementData { from: string; to: string; rows: MovementRow[]; [extra: string]: unknown }

/**
 * A stock movement report: each item's stock at the start of a day, week or
 * month, what moved it, and its stock at the end — with Print and Excel.
 * Stock Movement (and by Supplier), Cleaning Materials and Kitchen Ingredients
 * are each one of these. `columns` may depend on what the server sent (Produced Qty only
 * shows when something was).
 */
export default function MovementReport({ title, file, branchId, params, load, columns, help, note, empty, issued, issuedAlways, filter, about, waiting }: {
  title: string;
  /** File name of the Excel export, and the report's cache key. */
  file: string;
  branchId: string;
  params?: Record<string, string | number>;
  load: (params: object) => Promise<{ data?: { data?: unknown } }>;
  columns: (data?: MovementData) => MovementColumn[];
  help: (data?: MovementData) => ReactNode;
  note?: (data: MovementData) => ReactNode;
  empty: ReactNode;
  /** Lists who took what of these under the report. */
  issued?: IssuedItems;
  /** …even when nothing was issued. */
  issuedAlways?: boolean;
  /** Something more to choose, beside the period. */
  filter?: ReactNode;
  /** What was chosen there, for the heading. */
  about?: string;
  /** What has to be chosen first; nothing is loaded until it is. */
  waiting?: string;
}) {
  const period = useReportPeriod();
  const { from, to, label } = period;
  const { warehouses, warehouse, setWarehouse, where } = useReportWarehouse(branchId);
  const [search, setSearch] = useState('');
  const [movedOnly, setMovedOnly] = useState(false);

  const scope = { ...(branchId ? { branch_id: Number(branchId) } : {}), ...(warehouse ? { warehouse_id: Number(warehouse) } : {}) };
  const { data: loaded, isFetching, isPending, error, refetch } = useQuery({
    queryKey: ['stock-report', file, from, to, branchId, warehouse, params],
    queryFn: () => load({ from, to, ...scope, ...params }).then((r) => r.data?.data as MovementData),
    placeholderData: keepPreviousData,
    staleTime: 0,
    enabled: period.valid && !waiting,
  });
  const data = waiting ? undefined : loaded;

  const cols = columns(data);
  const keys = cols.map((c) => c.key).join();
  const rows = useMemo(() => {
    const moves = keys.split(',').filter((k) => k !== 'opening' && k !== 'closing');
    const term = search.trim().toLowerCase();
    return (data?.rows ?? []).filter((r) =>
      (!movedOnly || moves.some((k) => Number(r[k]) !== 0))
      && (!term || r.description.toLowerCase().includes(term) || r.code.toLowerCase().includes(term) || (r.barcode ?? '').toLowerCase().includes(term)));
  }, [data, search, movedOnly, keys]);
  // The totals of the rows shown (all of them unless searched or narrowed).
  const totals = useMemo(
    () => Object.fromEntries(keys.split(',').map((k) => [k, rows.reduce((sum, r) => sum + Number(r[k] ?? 0), 0)])),
    [rows, keys],
  );

  const subtitle = [about, label, where].filter(Boolean).join(' · ');

  const exportExcel = () => exportToExcel([
    [title, about ?? '', label, where ?? ''].filter((cell, i) => i !== 1 || cell),
    [],
    ['Code', 'Description', 'Unit', ...cols.map((c) => c.label)],
    ...rows.map((r) => [r.code, r.description, r.unit ?? '', ...cols.map((c) => Number(r[c.key] ?? 0))]),
    [],
    ['', 'TOTAL', '', ...cols.map((c) => Math.round(totals[c.key] * 1000) / 1000)],
  ], `${file}-${from}-to-${to}`, title.slice(0, 31));

  const print = () => printReport(title, `${subtitle} · Printed ${longDay(period.today)}`, [{
    columns: [{ label: 'Code' }, { label: 'Description' }, ...cols.map((c) => ({ label: c.label, right: true }))],
    rows: rows.map((r) => [r.code, r.description + (r.unit ? ` (${r.unit})` : ''), ...cols.map((c) => qtyText(Number(r[c.key] ?? 0)))]),
    foot: ['', `TOTAL (${rows.length} items)`, ...cols.map((c) => qtyText(totals[c.key]))],
  }]);

  return (
    <div className="space-y-4">
      <div className="bg-white rounded-md p-5 shadow-sm border border-gray-100 space-y-4">
        <ReportHeading title={title} subtitle={subtitle} busy={isFetching} onPrint={print} onExport={exportExcel} disabled={!rows.length} />

        <PeriodBar period={period} warehouses={warehouses} warehouse={warehouse} onWarehouse={setWarehouse} showBranch={!branchId}>
          {filter}
          <ReportSearch value={search} onChange={setSearch} placeholder="Code or description" />
          <label className="flex items-center gap-1.5 text-sm text-gray-600 select-none">
            <input type="checkbox" checked={movedOnly} onChange={(e) => setMovedOnly(e.target.checked)} className="rounded border-gray-300" />
            Only items that moved
          </label>
        </PeriodBar>

        <p className="text-xs text-gray-400">{help(data)}</p>
        {data && note?.(data)}

        {error ? <ReportError error={error} onRetry={() => refetch()} /> : (
          <div className="overflow-x-auto border border-gray-100 rounded-md">
            <table className="w-full text-sm">
              <thead className="bg-gray-50 text-gray-500 text-xs uppercase tracking-wide">
                <tr>
                  <th className="text-left font-semibold px-3 py-2">Code</th>
                  <th className="text-left font-semibold px-3 py-2">Description</th>
                  {cols.map((c) => <th key={c.key} className="text-right font-semibold px-3 py-2 whitespace-nowrap">{c.label}</th>)}
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-50">
                {rows.map((r) => (
                  <tr key={r.product_id ?? `i${r.ingredient_id}`} className="hover:bg-gray-50/60">
                    <td className="px-3 py-1.5 font-mono text-xs text-gray-600 whitespace-nowrap">{r.code || '—'}</td>
                    <td className="px-3 py-1.5 text-gray-900">{r.description}{r.unit ? <span className="text-gray-400"> ({r.unit})</span> : null}</td>
                    {cols.map((c) => {
                      const n = Number(r[c.key] ?? 0);
                      return (
                        <td key={c.key} className={`px-3 py-1.5 text-right tabular-nums ${c.key === 'closing' || c.key === 'opening' ? 'font-semibold' : ''} ${n < 0 ? 'text-red-600' : n === 0 ? 'text-gray-300' : 'text-gray-800'}`}>
                          {qtyText(n)}
                        </td>
                      );
                    })}
                  </tr>
                ))}
                {!rows.length && (
                  <tr><td colSpan={cols.length + 2} className="px-3 py-10 text-center text-gray-400">
                    {waiting ?? (isPending || isFetching ? 'Loading…' : (data?.rows ?? []).length ? 'Nothing matches' : empty)}
                  </td></tr>
                )}
              </tbody>
              {rows.length > 0 && (
                <tfoot className="bg-gray-50 font-semibold text-gray-900">
                  <tr>
                    <td className="px-3 py-2" colSpan={2}>Total ({rows.length} item{rows.length === 1 ? '' : 's'})</td>
                    {cols.map((c) => <td key={c.key} className={`px-3 py-2 text-right tabular-nums ${totals[c.key] < 0 ? 'text-red-600' : ''}`}>{qtyText(totals[c.key])}</td>)}
                  </tr>
                </tfoot>
              )}
            </table>
          </div>
        )}
      </div>

      {issued && period.valid && <StockIssuesTable from={from} to={to} subtitle={subtitle} scope={scope} items={issued} always={issuedAlways} />}
    </div>
  );
}
