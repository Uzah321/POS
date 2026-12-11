import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { reportsApi } from '../../api';
import { exportToExcel } from '../../utils/excel';
import { longDay, qtyText } from '../../lib/reportPeriod';
import { printReport } from '../../lib/printReport';
import { ReportHeading } from './ReportParts';

export type IssuedItems = 'products' | 'internal' | 'ingredients';

interface IssueLine {
  id: string;
  date: string;
  time: string;
  reference: string;
  code: string;
  description: string;
  unit?: string | null;
  quantity: number;
  issued_to: string;
  reason?: string | null;
  issued_by?: string | null;
  warehouse?: string | null;
}

const TITLE = 'Who took what';
const HEAD = ['Date', 'Issued to', 'Code', 'Description', 'Qty', 'Reason', 'Issued by', 'Reference'];

/** Who took what: the stock handed out with Issue Stock, under a stock report and over the same days. */
export default function StockIssuesTable({ from, to, subtitle, scope, items, always }: {
  from: string;
  to: string;
  subtitle: string;
  /** The branch and warehouse the report is narrowed to. */
  scope: { branch_id?: number; warehouse_id?: number };
  items: IssuedItems;
  /** Shown even when nothing was issued. */
  always?: boolean;
}) {
  const { data, isFetching } = useQuery({
    queryKey: ['stock-issues', from, to, scope, items],
    queryFn: () => reportsApi.stockIssues({ from, to, ...scope, items }).then((r) => (r.data?.data?.rows ?? []) as IssueLine[]),
    placeholderData: keepPreviousData,
    staleTime: 0,
  });
  const rows = data ?? [];
  if (!rows.length && !always) return null;

  const cells = (r: IssueLine): (string | number)[] => [
    `${longDay(r.date)} ${r.time}`, r.issued_to, r.code, r.description + (r.unit ? ` (${r.unit})` : ''), r.quantity, r.reason ?? '', r.issued_by ?? '', r.reference,
  ];

  return (
    <div className="bg-white rounded-md p-5 shadow-sm border border-gray-100 space-y-4">
      <ReportHeading title={TITLE} subtitle={subtitle} busy={isFetching} disabled={!rows.length}
        onPrint={() => printReport(TITLE, subtitle, [{
          columns: HEAD.map((label) => ({ label, right: label === 'Qty' })),
          rows: rows.map((r) => cells(r).map((v) => (typeof v === 'number' ? qtyText(v) : v))),
        }])}
        onExport={() => exportToExcel([[TITLE, subtitle], [], HEAD, ...rows.map(cells)], `stock-issued-${from}-to-${to}`, TITLE)} />
      <div className="overflow-x-auto border border-gray-100 rounded-md">
        <table className="w-full text-sm">
          <thead className="bg-gray-50 text-gray-500 text-xs uppercase tracking-wide">
            <tr>{HEAD.map((h) => <th key={h} className={`font-semibold px-3 py-2 whitespace-nowrap ${h === 'Qty' ? 'text-right' : 'text-left'}`}>{h}</th>)}</tr>
          </thead>
          <tbody className="divide-y divide-gray-50">
            {rows.map((r) => (
              <tr key={r.id} className="hover:bg-gray-50/60">
                <td className="px-3 py-1.5 text-gray-600 whitespace-nowrap">{longDay(r.date)} <span className="text-gray-400">{r.time}</span></td>
                <td className="px-3 py-1.5 font-semibold text-gray-900">{r.issued_to}</td>
                <td className="px-3 py-1.5 font-mono text-xs text-gray-600 whitespace-nowrap">{r.code || '—'}</td>
                <td className="px-3 py-1.5 text-gray-900">{r.description}{r.unit ? <span className="text-gray-400"> ({r.unit})</span> : null}</td>
                <td className="px-3 py-1.5 text-right tabular-nums text-gray-800">{qtyText(r.quantity)}</td>
                <td className="px-3 py-1.5 text-gray-600">{r.reason || '—'}</td>
                <td className="px-3 py-1.5 text-gray-600 whitespace-nowrap">{r.issued_by || '—'}</td>
                <td className="px-3 py-1.5 font-mono text-xs text-gray-400 whitespace-nowrap">{r.reference}</td>
              </tr>
            ))}
            {!rows.length && (
              <tr><td colSpan={HEAD.length} className="px-3 py-8 text-center text-gray-400">
                {isFetching ? 'Loading…' : 'Nothing was issued in this period. Hand stock out with Inventory → Stock Levels → Issue Stock.'}
              </td></tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
