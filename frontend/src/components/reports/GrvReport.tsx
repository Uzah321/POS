import { useMemo, useState } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { reportsApi } from '../../api';
import { exportToExcelMultiSheet } from '../../utils/excel';
import { longDay, qtyText, useReportPeriod, useReportWarehouse } from '../../lib/reportPeriod';
import { printReport } from '../../lib/printReport';
import { useCurrencyStore } from '../../stores/currencyStore';
import { PeriodBar, ReportError, ReportHeading, ReportSearch } from './ReportParts';

interface Line {
  /** The GRV it came in on. */
  reference: string;
  code: string;
  description: string;
  unit?: string | null;
  quantity: number;
  /** null: no cost was entered. */
  unit_cost: number | null;
  total: number;
}

interface Grv {
  reference: string;
  date: string;
  /** When it was entered, if not on the day it's dated. */
  entered?: string | null;
  /** The purchase order it was received on; none for a delivery added with Add Stock. */
  order?: string | null;
  received_by?: string | null;
  warehouse?: string | null;
  notes?: string | null;
}

interface Invoice {
  key: string;
  supplier_id: number | null;
  supplier: string | null;
  invoice_number: string | null;
  invoice_date?: string | null;
  invoice_amount?: number | null;
  /** Its newest GRV's. */
  date: string;
  grvs: Grv[];
  lines: Line[];
  total: number;
  /** Some line's cost wasn't entered. */
  uncosted: boolean;
}

const NO_SUPPLIER = 'none';
const invoiceName = (i: Invoice) => (i.invoice_number ? `Invoice ${i.invoice_number}` : 'No invoice number');
const supplierName = (i: Invoice) => i.supplier ?? 'Supplier not recorded';
const withUnit = (n: number, unit?: string | null) => `${qtyText(n)}${unit ? ` ${unit}` : ''}`;
const grvText = (g: Grv) => [
  g.reference,
  longDay(g.date) + (g.entered ? ` (entered ${longDay(g.entered)})` : ''),
  g.order && `Order ${g.order}`,
  g.received_by && `Received by ${g.received_by}`,
  g.warehouse,
  g.notes,
].filter(Boolean).join(' · ');

const th = 'font-semibold px-3 py-2 whitespace-nowrap';
const thead = 'bg-gray-50 text-gray-500 text-xs uppercase tracking-wide';

/** GRV Report: everything received from suppliers in a period, invoice by invoice. */
export default function GrvReport({ branchId }: { branchId: string }) {
  const period = useReportPeriod();
  const { from, to, label } = period;
  const { warehouses, warehouse, setWarehouse, where } = useReportWarehouse(branchId);
  const [search, setSearch] = useState('');
  const [chosenSupplier, setSupplier] = useState('');
  const [showItems, setShowItems] = useState(true);
  const { format: money, formatCost } = useCurrencyStore();

  const { data, isFetching, isPending, error, refetch } = useQuery({
    queryKey: ['stock-report', 'grv', from, to, branchId, warehouse],
    queryFn: () => reportsApi.grv({
      from, to,
      ...(branchId ? { branch_id: Number(branchId) } : {}),
      ...(warehouse ? { warehouse_id: Number(warehouse) } : {}),
    }).then((r) => (r.data?.data?.rows ?? []) as Invoice[]),
    placeholderData: keepPreviousData,
    staleTime: 0,
    enabled: period.valid,
  });

  // The suppliers something came from in this period.
  const suppliers = useMemo(() => {
    const by = new Map<string, string>();
    for (const i of data ?? []) by.set(i.supplier_id === null ? NO_SUPPLIER : String(i.supplier_id), supplierName(i));
    return [...by].sort(([a, x], [b, y]) => Number(a === NO_SUPPLIER) - Number(b === NO_SUPPLIER) || x.localeCompare(y));
  }, [data]);
  // Kept while the period changes; without effect where they delivered nothing.
  const supplier = suppliers.some(([id]) => id === chosenSupplier) ? chosenSupplier : '';

  const invoices = useMemo(() => {
    const term = search.trim().toLowerCase();
    const has = (text?: string | null) => !!text && text.toLowerCase().includes(term);
    return (data ?? []).filter((i) => (!supplier || (i.supplier_id === null ? NO_SUPPLIER : String(i.supplier_id)) === supplier)
      && (!term || has(i.invoice_number) || has(i.supplier)
        || i.grvs.some((g) => has(g.reference) || has(g.order))
        || i.lines.some((l) => has(l.description) || has(l.code))));
  }, [data, search, supplier]);

  const total = invoices.reduce((sum, i) => sum + i.total, 0);
  const uncosted = invoices.some((i) => i.uncosted);
  const count = `${invoices.length} ${invoices.length === 1 ? 'delivery' : 'deliveries'}`;
  const subtitle = [label, where, supplier && suppliers.find(([id]) => id === supplier)?.[1]].filter(Boolean).join(' · ');
  const cost = (l: Line) => (l.unit_cost === null ? '—' : formatCost(l.unit_cost));
  const lineTotal = (l: Line) => (l.unit_cost === null ? '—' : money(l.total));

  const exportExcel = () => exportToExcelMultiSheet([
    { name: 'Invoices', rows: [
      ['Date received', 'Supplier', 'Invoice number', 'Invoice date', 'Invoice amount (USD)', 'Goods received (USD)', 'Items', 'GRV', 'Purchase order', 'Received by', 'Warehouse'],
      ...invoices.map((i) => {
        const all = (pick: (g: Grv) => string | null | undefined) => [...new Set(i.grvs.map(pick).filter(Boolean))].join(', ');
        return [i.date, supplierName(i), i.invoice_number ?? '', i.invoice_date ?? '', i.invoice_amount ?? '', i.total, i.lines.length,
          all((g) => g.reference), all((g) => g.order), all((g) => g.received_by), all((g) => g.warehouse)];
      }),
      [],
      ['', 'TOTAL', '', '', '', total],
    ] },
    { name: 'Items', rows: [
      ['Date received', 'Supplier', 'Invoice number', 'GRV', 'Code', 'Description', 'Qty', 'Unit', 'Cost each (USD)', 'Total (USD)'],
      ...invoices.flatMap((i) => i.lines.map((l) => [
        i.grvs.find((g) => g.reference === l.reference)?.date ?? i.date, supplierName(i), i.invoice_number ?? '', l.reference,
        l.code, l.description, l.quantity, l.unit ?? '', l.unit_cost ?? '', l.unit_cost === null ? '' : l.total,
      ])),
    ] },
  ], `grv-report-${from}-to-${to}`);

  const print = () => printReport('GRV Report', `${subtitle} · Printed ${longDay(period.today)}`, [
    ...(showItems ? invoices.map((i) => ({
      heading: [supplierName(i), invoiceName(i) + (i.invoice_date ? ` of ${longDay(i.invoice_date)}` : ''), ...i.grvs.map(grvText)].join(' — '),
      columns: [{ label: 'Code' }, { label: 'Description' }, { label: 'Qty', right: true }, { label: 'Cost each', right: true }, { label: 'Total', right: true }],
      rows: i.lines.map((l) => [l.code, l.description, withUnit(l.quantity, l.unit), cost(l), lineTotal(l)]),
      foot: ['', i.invoice_amount != null ? `Invoice amount ${money(i.invoice_amount)}` : '', '', 'Goods received', money(i.total)],
    })) : []),
    {
      heading: showItems ? 'Summary' : undefined,
      columns: [{ label: 'Received' }, { label: 'Supplier' }, { label: 'Invoice' }, { label: 'GRV' }, { label: 'Items', right: true }, { label: 'Invoice amount', right: true }, { label: 'Goods received', right: true }],
      rows: invoices.map((i) => [longDay(i.date), supplierName(i), i.invoice_number ?? '—', i.grvs.map((g) => g.reference).join(', '), i.lines.length,
        i.invoice_amount != null ? money(i.invoice_amount) : '—', money(i.total)]),
      foot: ['', `TOTAL (${count})`, '', '', '', '', money(total)],
    },
  ]);

  return (
    <div className="bg-white rounded-md p-5 shadow-sm border border-gray-100 space-y-4">
      <ReportHeading title="GRV Report" subtitle={subtitle} busy={isFetching} onPrint={print} onExport={exportExcel} disabled={!invoices.length} />

      <PeriodBar period={period} warehouses={warehouses} warehouse={warehouse} onWarehouse={setWarehouse} showBranch={!branchId}>
        <select value={supplier} onChange={(e) => setSupplier(e.target.value)} aria-label="Supplier"
          className="border border-gray-200 rounded-lg px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500 max-w-[16rem]">
          <option value="">All suppliers</option>
          {suppliers.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
        </select>
        <ReportSearch value={search} onChange={setSearch} placeholder="Invoice, GRV or item" />
        <label className="flex items-center gap-1.5 text-sm text-gray-600 select-none">
          <input type="checkbox" checked={showItems} onChange={(e) => setShowItems(e.target.checked)} className="rounded border-gray-300" />
          Show items
        </label>
      </PeriodBar>

      <p className="text-xs text-gray-400">
        Goods received on purchase orders, by their received date, and stock added as a delivery, by the day it was added. Goods received is quantity × cost as entered; it can differ from the invoice amount, by VAT for one.
      </p>
      {uncosted && (
        <p className="text-xs text-amber-700 bg-amber-50 border border-amber-100 rounded-md px-3 py-2">
          Items with no cost entered show “—” and aren’t in the totals.
        </p>
      )}

      {error ? <ReportError error={error} onRetry={() => refetch()} /> : !invoices.length ? (
        <p className="text-center text-sm text-gray-400 py-10">
          {isPending || isFetching ? 'Loading…' : (data ?? []).length ? 'Nothing matches' : 'Nothing was received in this period. Receive goods under Purchases, or choose Delivery when you add stock.'}
        </p>
      ) : (
        <>
          <div className="space-y-3">
            {invoices.map((i) => (
              <section key={i.key} aria-label={`${supplierName(i)}, ${invoiceName(i)}`} className="border border-gray-200 rounded-md overflow-hidden">
                <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-1 px-3 py-2.5">
                  <div className="min-w-0">
                    <h4 className="text-sm">
                      <span className={`font-semibold ${i.supplier ? 'text-gray-900' : 'text-gray-400'}`}>{supplierName(i)}</span>
                      <span className="text-gray-300"> · </span>
                      <span className={i.invoice_number ? 'font-semibold text-gray-900' : 'text-gray-400'}>{invoiceName(i)}</span>
                      {i.invoice_date && <span className="text-gray-500"> of {longDay(i.invoice_date)}</span>}
                    </h4>
                    {i.grvs.map((g) => <p key={g.reference} className="text-xs text-gray-500 mt-0.5 break-words">{grvText(g)}</p>)}
                  </div>
                  <div className="text-right text-sm tabular-nums">
                    <p className="font-semibold text-gray-900">{money(i.total)}</p>
                    {i.invoice_amount != null && <p className="text-xs text-gray-500">Invoice amount {money(i.invoice_amount)}</p>}
                  </div>
                </div>
                {showItems && (
                  <div className="overflow-x-auto border-t border-gray-100">
                    <table className="w-full text-sm">
                      <thead className={thead}>
                        <tr>
                          <th className={`${th} text-left`}>Code</th><th className={`${th} text-left w-full`}>Description</th>
                          <th className={`${th} text-right`}>Qty</th><th className={`${th} text-right`}>Cost each</th><th className={`${th} text-right`}>Total</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-gray-50">
                        {i.lines.map((l, n) => (
                          <tr key={n}>
                            <td className="px-3 py-1.5 font-mono text-xs text-gray-600 whitespace-nowrap">{l.code || '—'}</td>
                            <td className="px-3 py-1.5 text-gray-900">{l.description}</td>
                            <td className="px-3 py-1.5 text-right tabular-nums whitespace-nowrap">{withUnit(l.quantity, l.unit)}</td>
                            <td className="px-3 py-1.5 text-right tabular-nums text-gray-600 whitespace-nowrap">{cost(l)}</td>
                            <td className="px-3 py-1.5 text-right tabular-nums whitespace-nowrap">{lineTotal(l)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>
            ))}
          </div>
          <div className="flex justify-between gap-4 bg-gray-50 rounded-md px-3 py-2.5 text-sm font-semibold text-gray-900">
            <span>Total goods received ({count})</span><span className="tabular-nums">{money(total)}</span>
          </div>
        </>
      )}
    </div>
  );
}
