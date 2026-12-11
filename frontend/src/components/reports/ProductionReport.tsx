import { useMemo, useState } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { reportsApi } from '../../api';
import { exportToExcelMultiSheet } from '../../utils/excel';
import { longDay, qtyText, useReportPeriod, useReportWarehouse } from '../../lib/reportPeriod';
import { printReport } from '../../lib/printReport';
import { useCurrencyStore } from '../../stores/currencyStore';
import { PeriodBar, ReportError, ReportHeading, ReportSearch } from './ReportParts';

interface Used { name: string; unit?: string | null; quantity: number }

interface Run {
  reference: string;
  date: string;
  time: string;
  product_id: number;
  code: string;
  product: string;
  unit?: string | null;
  quantity: number;
  /** Break Bulk: a case opened into single items. */
  case_break: boolean;
  used: Used[];
  total_cost: number;
  unit_cost: number;
  made_by?: string | null;
  warehouse?: string | null;
  notes?: string | null;
}

interface Made { id: number; code: string; product: string; unit?: string | null; runs: number; quantity: number; cost: number }

const withUnit = (n: number, unit?: string | null) => `${qtyText(n)}${unit ? ` ${unit}` : ''}`;
const usedText = (used: Used[]) => used.map((u) => `${u.name} ${withUnit(u.quantity, u.unit)}`).join(', ');
const each = (cost: number, quantity: number) => (quantity > 0 ? cost / quantity : 0);

const th = 'font-semibold px-3 py-2 whitespace-nowrap';
const thead = 'bg-gray-50 text-gray-500 text-xs uppercase tracking-wide';

/** Production: what was made in a day, week or month, what it used and what it cost. */
export default function ProductionReport({ branchId }: { branchId: string }) {
  const period = useReportPeriod();
  const { from, to, label } = period;
  const { warehouses, warehouse, setWarehouse, where } = useReportWarehouse(branchId);
  const [search, setSearch] = useState('');
  const [caseBreaks, setCaseBreaks] = useState(false);
  const { format: money, formatCost } = useCurrencyStore();

  const { data, isFetching, isPending, error, refetch } = useQuery({
    queryKey: ['stock-report', 'production', from, to, branchId, warehouse],
    queryFn: () => reportsApi.production({
      from, to,
      ...(branchId ? { branch_id: Number(branchId) } : {}),
      ...(warehouse ? { warehouse_id: Number(warehouse) } : {}),
    }).then((r) => (r.data?.data?.rows ?? []) as Run[]),
    placeholderData: keepPreviousData,
    staleTime: 0,
    enabled: period.valid,
  });

  const hasCaseBreaks = (data ?? []).some((r) => r.case_break);
  const runs = useMemo(() => {
    const term = search.trim().toLowerCase();
    return (data ?? []).filter((r) => (caseBreaks || !r.case_break)
      && (!term || r.product.toLowerCase().includes(term) || r.code.toLowerCase().includes(term) || r.reference.toLowerCase().includes(term)));
  }, [data, search, caseBreaks]);

  // Per product made, and per ingredient used, over the runs shown.
  const made = useMemo(() => {
    const by = new Map<number, Made>();
    for (const r of runs) {
      const m = by.get(r.product_id) ?? { id: r.product_id, code: r.code, product: r.product, unit: r.unit, runs: 0, quantity: 0, cost: 0 };
      by.set(r.product_id, { ...m, runs: m.runs + 1, quantity: m.quantity + r.quantity, cost: m.cost + r.total_cost });
    }
    return [...by.values()].sort((a, b) => a.product.localeCompare(b.product));
  }, [runs]);
  const used = useMemo(() => {
    const by = new Map<string, Used>();
    for (const u of runs.flatMap((r) => r.used)) {
      const key = `${u.name}|${u.unit ?? ''}`;
      by.set(key, { ...u, quantity: (by.get(key)?.quantity ?? 0) + u.quantity });
    }
    return [...by.values()].sort((a, b) => a.name.localeCompare(b.name));
  }, [runs]);
  const totalCost = runs.reduce((sum, r) => sum + r.total_cost, 0);

  const subtitle = [label, where].filter(Boolean).join(' · ');

  const exportExcel = () => exportToExcelMultiSheet([
    { name: 'Production runs', rows: [
      ['Date', 'Time', 'Reference', 'Code', 'Product', 'Qty made', 'Unit', 'Ingredients used', 'Total cost (USD)', 'Cost each (USD)', 'Made by', 'Warehouse', 'Notes'],
      ...runs.map((r) => [r.date, r.time, r.reference, r.code, r.product, r.quantity, r.unit ?? '', usedText(r.used), r.total_cost, r.unit_cost, r.made_by ?? '', r.warehouse ?? '', r.notes ?? '']),
    ] },
    { name: 'Made', rows: [
      ['Code', 'Product', 'Runs', 'Qty made', 'Unit', 'Total cost (USD)', 'Cost each (USD)'],
      ...made.map((m) => [m.code, m.product, m.runs, m.quantity, m.unit ?? '', m.cost, each(m.cost, m.quantity)]),
    ] },
    { name: 'Ingredients used', rows: [['Ingredient', 'Qty used', 'Unit'], ...used.map((u) => [u.name, u.quantity, u.unit ?? ''])] },
  ], `production-${from}-to-${to}`);

  const print = () => printReport('Production', `${subtitle} · Printed ${longDay(period.today)}`, [
    {
      heading: 'Made',
      columns: [{ label: 'Code' }, { label: 'Product' }, { label: 'Runs', right: true }, { label: 'Qty made', right: true }, { label: 'Total cost', right: true }, { label: 'Cost each', right: true }],
      rows: made.map((m) => [m.code, m.product, m.runs, withUnit(m.quantity, m.unit), money(m.cost), formatCost(each(m.cost, m.quantity))]),
      foot: ['', 'TOTAL', runs.length, '', money(totalCost), ''],
    },
    {
      heading: 'Ingredients used',
      columns: [{ label: 'Ingredient' }, { label: 'Qty used', right: true }],
      rows: used.map((u) => [u.name, withUnit(u.quantity, u.unit)]),
    },
    {
      heading: 'Every production run',
      columns: [{ label: 'Date' }, { label: 'Reference' }, { label: 'Product' }, { label: 'Qty made', right: true }, { label: 'Ingredients used' }, { label: 'Total cost', right: true }, { label: 'Cost each', right: true }, { label: 'Made by' }],
      rows: runs.map((r) => [`${longDay(r.date)} ${r.time}`, r.reference, r.product, withUnit(r.quantity, r.unit), usedText(r.used), money(r.total_cost), formatCost(r.unit_cost), r.made_by ?? '']),
    },
  ]);

  return (
    <div className="space-y-4">
      <div className="bg-white rounded-md p-5 shadow-sm border border-gray-100 space-y-4">
        <ReportHeading title="Production" subtitle={subtitle} busy={isFetching} onPrint={print} onExport={exportExcel} disabled={!runs.length} />

        <PeriodBar period={period} warehouses={warehouses} warehouse={warehouse} onWarehouse={setWarehouse} showBranch={!branchId}>
          <ReportSearch value={search} onChange={setSearch} placeholder="Product or reference" />
          {hasCaseBreaks && (
            <label className="flex items-center gap-1.5 text-sm text-gray-600 select-none">
              <input type="checkbox" checked={caseBreaks} onChange={(e) => setCaseBreaks(e.target.checked)} className="rounded border-gray-300" />
              Include cases broken (Break Bulk)
            </label>
          )}
        </PeriodBar>

        {error ? <ReportError error={error} onRetry={() => refetch()} /> : !runs.length ? (
          <p className="text-center text-sm text-gray-400 py-10">
            {isPending || isFetching ? 'Loading…' : search ? 'Nothing matches' : 'Nothing was produced in this period. Record a batch under Inventory → Production.'}
          </p>
        ) : (
          <div className="grid grid-cols-1 xl:grid-cols-3 gap-4">
            <div className="xl:col-span-2">
              <h4 className="text-sm font-semibold text-gray-700 mb-2">Made</h4>
              <div className="overflow-x-auto border border-gray-100 rounded-md">
                <table className="w-full text-sm">
                  <thead className={thead}>
                    <tr>
                      <th className={`${th} text-left`}>Code</th><th className={`${th} text-left`}>Product</th><th className={`${th} text-right`}>Runs</th>
                      <th className={`${th} text-right`}>Qty made</th><th className={`${th} text-right`}>Total cost</th><th className={`${th} text-right`}>Cost each</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-50">
                    {made.map((m) => (
                      <tr key={m.id}>
                        <td className="px-3 py-1.5 font-mono text-xs text-gray-600 whitespace-nowrap">{m.code || '—'}</td>
                        <td className="px-3 py-1.5 text-gray-900">{m.product}</td>
                        <td className="px-3 py-1.5 text-right tabular-nums text-gray-600">{m.runs}</td>
                        <td className="px-3 py-1.5 text-right tabular-nums font-semibold">{withUnit(m.quantity, m.unit)}</td>
                        <td className="px-3 py-1.5 text-right tabular-nums">{money(m.cost)}</td>
                        <td className="px-3 py-1.5 text-right tabular-nums text-gray-600">{formatCost(each(m.cost, m.quantity))}</td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot className="bg-gray-50 font-semibold text-gray-900">
                    <tr>
                      <td className="px-3 py-2" colSpan={2}>Total</td>
                      <td className="px-3 py-2 text-right tabular-nums">{runs.length}</td>
                      <td />
                      <td className="px-3 py-2 text-right tabular-nums">{money(totalCost)}</td>
                      <td />
                    </tr>
                  </tfoot>
                </table>
              </div>
            </div>
            <div>
              <h4 className="text-sm font-semibold text-gray-700 mb-2">Ingredients used</h4>
              <div className="overflow-x-auto border border-gray-100 rounded-md">
                <table className="w-full text-sm">
                  <thead className={thead}><tr><th className={`${th} text-left`}>Ingredient</th><th className={`${th} text-right`}>Qty used</th></tr></thead>
                  <tbody className="divide-y divide-gray-50">
                    {used.map((u) => (
                      <tr key={`${u.name}|${u.unit ?? ''}`}>
                        <td className="px-3 py-1.5 text-gray-900">{u.name}</td>
                        <td className="px-3 py-1.5 text-right tabular-nums">{withUnit(u.quantity, u.unit)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        )}
      </div>

      {!error && runs.length > 0 && (
        <div className="bg-white rounded-md p-5 shadow-sm border border-gray-100">
          <h4 className="font-semibold text-gray-800 mb-3">Every production run</h4>
          <div className="overflow-x-auto border border-gray-100 rounded-md">
            <table className="w-full text-sm">
              <thead className={thead}>
                <tr>
                  <th className={`${th} text-left`}>Date</th><th className={`${th} text-left`}>Reference</th><th className={`${th} text-left`}>Product</th>
                  <th className={`${th} text-right`}>Qty made</th><th className={`${th} text-left`}>Ingredients used</th>
                  <th className={`${th} text-right`}>Total cost</th><th className={`${th} text-right`}>Cost each</th><th className={`${th} text-left`}>Made by</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-50">
                {runs.map((r) => (
                  <tr key={r.reference} className="align-top hover:bg-gray-50/60">
                    <td className="px-3 py-1.5 text-gray-600 whitespace-nowrap">{longDay(r.date)} <span className="text-gray-400">{r.time}</span></td>
                    <td className="px-3 py-1.5 font-mono text-xs text-gray-500 whitespace-nowrap">{r.reference}</td>
                    <td className="px-3 py-1.5 text-gray-900">
                      <span className="font-semibold">{r.product}</span>
                      {r.notes && <span className="block text-xs text-gray-400">{r.notes}</span>}
                    </td>
                    <td className="px-3 py-1.5 text-right tabular-nums font-semibold whitespace-nowrap">{withUnit(r.quantity, r.unit)}</td>
                    <td className="px-3 py-1.5 text-gray-600 min-w-[220px]">{usedText(r.used) || '—'}</td>
                    <td className="px-3 py-1.5 text-right tabular-nums">{money(r.total_cost)}</td>
                    <td className="px-3 py-1.5 text-right tabular-nums text-gray-600">{formatCost(r.unit_cost)}</td>
                    <td className="px-3 py-1.5 text-gray-600 whitespace-nowrap">{r.made_by || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
