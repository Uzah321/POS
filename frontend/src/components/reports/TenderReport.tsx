import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { FileSpreadsheet, Search, Split } from 'lucide-react';
import { reportsApi } from '../../api';
import { exportToExcelMultiSheet } from '../../utils/excel';

/** A receipt's part paid with one tender (GET /reports/tenders). */
interface TenderLine {
  sale_id: number;
  receipt: string;
  date: string | null;
  time: string | null;
  cashier: string | null;
  status: string;
  tender: string;
  method: string;
  currency: string;
  rate: number;
  /** In the tendered currency (ZWG 114.90). */
  amount: number;
  usd: number;
  split: boolean;
}
interface TenderTotal { tender: string; method: string; currency: string; receipts: number; amount: number; usd: number }

// What a shop calls them at the till: a card payment is a swipe.
const METHOD_NAMES: Record<string, string> = {
  cash: 'Cash', card: 'Swipe', mobile_money: 'Mobile Money', bank_transfer: 'Bank Transfer',
  loyalty_points: 'Loyalty Points', credit: 'Account / Credit', other: 'Other',
};
const tenderName = (t: { method: string; currency: string }) => `${t.currency} ${METHOD_NAMES[t.method] ?? t.method}`;
const number = (n: number) => n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const inCurrency = (n: number, currency: string) => (currency === 'USD' ? `$${number(n)}` : `${currency} ${number(n)}`);
const usd = (n: number) => `$${number(n)}`;
const longDate = (d: string | null) => (d ? new Date(`${d}T12:00:00`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : '');

/**
 * Receipts by Tender: every receipt in the period under the tender it was
 * paid with (USD Cash, ZWG Swipe…), filtered to the tenders ticked, in the
 * tendered currency and in USD, and to Excel as shown.
 */
export default function TenderReport({ from, to, branchId }: { from: string; to: string; branchId: string }) {
  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ['report-tenders', from, to, branchId],
    queryFn: () => reportsApi.tenders({ date_from: from, date_to: to, ...(branchId ? { branch_id: Number(branchId) } : {}) })
      .then((r) => r.data?.data as { rows: TenderLine[]; tenders: TenderTotal[]; receipts: number; usd: number }),
    staleTime: 0,
  });
  // Tenders switched off; every tender is shown until one is.
  const [hidden, setHidden] = useState<string[]>([]);
  const [search, setSearch] = useState('');

  const tenders = data?.tenders ?? [];
  const shownTenders = tenders.filter((t) => !hidden.includes(t.tender));
  const term = search.trim().toLowerCase();
  const lines = useMemo(() => (data?.rows ?? []).filter((l) => !hidden.includes(l.tender)
    && (!term || l.receipt.toLowerCase().includes(term) || (l.cashier ?? '').toLowerCase().includes(term))), [data, hidden, term]);
  const byTender = useMemo(() => {
    const groups = new Map<string, TenderLine[]>();
    for (const l of lines) groups.set(l.tender, [...(groups.get(l.tender) ?? []), l]);
    return groups;
  }, [lines]);
  const shownUsd = lines.reduce((s, l) => s + l.usd, 0);
  const shownReceipts = new Set(lines.map((l) => l.sale_id)).size;

  const toggle = (tender: string) => setHidden((h) => (h.includes(tender) ? h.filter((t) => t !== tender) : [...h, tender]));
  const only = (tender: string) => setHidden(tenders.map((t) => t.tender).filter((t) => t !== tender));

  const exportExcel = () => {
    const ordered = shownTenders.flatMap((t) => byTender.get(t.tender) ?? []);
    exportToExcelMultiSheet([
      {
        name: 'Receipts',
        filter: true,
        rows: [
          ['Receipt No', 'Date', 'Time', 'Cashier', 'Tender', 'Currency', 'Amount tendered', 'Rate to USD', 'Amount (USD)', 'Split receipt', 'Status'],
          ...ordered.map((l) => [l.receipt, l.date, l.time, l.cashier ?? '', tenderName(l), l.currency, l.amount, l.rate, +l.usd.toFixed(2), l.split ? 'Yes' : '', l.status]),
        ],
      },
      {
        name: 'Totals by tender',
        rows: [
          [`Receipts by Tender, ${longDate(from)} to ${longDate(to)}`],
          [],
          ['Tender', 'Currency', 'Receipts', 'Amount tendered', 'Amount (USD)'],
          ...shownTenders.map((t) => {
            const ls = byTender.get(t.tender) ?? [];
            return [tenderName(t), t.currency, ls.length, +ls.reduce((s, l) => s + l.amount, 0).toFixed(2), +ls.reduce((s, l) => s + l.usd, 0).toFixed(2)];
          }),
          ['Total (USD)', '', shownReceipts, '', +shownUsd.toFixed(2)],
          [],
          ['A receipt paid with two tenders is under each, with its own part. Cash is net of change given back.'],
        ],
      },
    ], `receipts-by-tender-${from}-${to}`);
  };

  const panel = 'bg-white rounded-md p-5 shadow-sm border border-gray-100';
  if (isLoading) return <div className={panel}><p className="text-gray-400 text-center py-8">Loading…</p></div>;
  if (isError) return (
    <div className={panel}>
      <p className="text-red-600 text-center py-8">Couldn’t load the report. <button type="button" onClick={() => refetch()} className="underline">Try again</button></p>
    </div>
  );
  if (!tenders.length) return <div className={panel}><p className="text-gray-400 text-center py-8">No receipts in this period</p></div>;

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
        {tenders.map((t) => {
          const on = !hidden.includes(t.tender);
          return (
            <button key={t.tender} type="button" onClick={() => toggle(t.tender)} aria-pressed={on}
              title={on ? 'Click to hide this tender' : 'Click to show this tender'}
              className={`text-left rounded-md p-4 border transition-colors ${on ? 'bg-white border-emerald-300 shadow-sm' : 'bg-gray-50 border-gray-200 opacity-60'}`}>
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm font-semibold text-gray-800">{tenderName(t)}</span>
                <input type="checkbox" checked={on} readOnly tabIndex={-1} className="accent-emerald-600" aria-hidden />
              </div>
              <p className="text-xl font-bold text-gray-900 mt-1">{inCurrency(t.amount, t.currency)}</p>
              <p className="text-xs text-gray-500">{t.receipts} receipt{t.receipts === 1 ? '' : 's'}{t.currency !== 'USD' ? ` · ${usd(t.usd)}` : ''}</p>
            </button>
          );
        })}
      </div>

      <div className={panel}>
        <div className="flex items-center justify-between gap-3 flex-wrap mb-3">
          <div>
            <h3 className="font-semibold text-gray-800">Receipts by Tender</h3>
            <p className="text-xs text-gray-400">A receipt paid with two tenders is under each, with its own part. Cash is net of change given back.</p>
          </div>
          <div className="flex items-center gap-2 flex-wrap">
            <label className="flex items-center gap-2 border border-gray-200 rounded-md px-3 py-1.5 text-sm">
              <Search size={14} className="text-gray-400" />
              <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Receipt no. or cashier" aria-label="Search receipts" className="outline-none w-44" />
            </label>
            {hidden.length > 0 && (
              <button type="button" onClick={() => setHidden([])} className="text-xs text-blue-600 hover:underline">Show all tenders</button>
            )}
            <button type="button" onClick={exportExcel} disabled={!lines.length}
              className="flex items-center gap-1.5 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white text-xs font-semibold px-3 py-1.5 rounded-md">
              <FileSpreadsheet size={13} /> Export Excel
            </button>
          </div>
        </div>

        <p className="text-sm text-gray-600 mb-3">
          Showing <strong>{shownReceipts}</strong> of {data?.receipts ?? 0} receipts · <strong>{usd(shownUsd)}</strong>
          {hidden.length > 0 && <> · {shownTenders.map(tenderName).join(', ') || 'no tenders'}</>}
        </p>

        {!lines.length ? <p className="text-gray-400 text-center py-8">Nothing matches</p> : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm min-w-[760px]">
              <thead className="bg-gray-50">
                <tr className="text-xs font-semibold text-gray-500 uppercase">
                  <th className="px-3 py-2 text-left">Receipt No</th>
                  <th className="px-3 py-2 text-left">Date</th>
                  <th className="px-3 py-2 text-left">Time</th>
                  <th className="px-3 py-2 text-left">Cashier</th>
                  <th className="px-3 py-2 text-right">Amount tendered</th>
                  <th className="px-3 py-2 text-right">Rate</th>
                  <th className="px-3 py-2 text-right">USD</th>
                </tr>
              </thead>
              {shownTenders.map((t) => {
                const group = byTender.get(t.tender) ?? [];
                if (!group.length) return null;
                const amount = group.reduce((s, l) => s + l.amount, 0);
                const groupUsd = group.reduce((s, l) => s + l.usd, 0);
                return (
                  <tbody key={t.tender} className="divide-y divide-gray-100">
                    <tr className="bg-emerald-50/70">
                      <td colSpan={4} className="px-3 py-2 font-semibold text-gray-800">
                        {tenderName(t)} <span className="font-normal text-gray-500">· {group.length} receipt{group.length === 1 ? '' : 's'}</span>
                        <button type="button" onClick={() => only(t.tender)} className="ml-3 text-xs font-normal text-blue-600 hover:underline">Only this</button>
                      </td>
                      <td className="px-3 py-2 text-right font-semibold">{inCurrency(amount, t.currency)}</td>
                      <td />
                      <td className="px-3 py-2 text-right font-semibold">{usd(groupUsd)}</td>
                    </tr>
                    {group.map((l) => (
                      <tr key={`${l.sale_id}-${l.tender}`} className="hover:bg-gray-50">
                        <td className="px-3 py-1.5 font-mono text-xs">
                          {l.receipt}
                          {l.split && <span className="ml-2 inline-flex items-center gap-0.5 text-[10px] font-sans font-semibold text-violet-700 bg-violet-50 rounded-full px-1.5 py-0.5" title="Paid with more than one tender: this is its part"><Split size={10} />Split</span>}
                          {l.status !== 'completed' && <span className="ml-1 text-[10px] font-sans font-semibold text-amber-700 bg-amber-50 rounded-full px-1.5 py-0.5 capitalize">{l.status.replace('_', ' ')}</span>}
                        </td>
                        <td className="px-3 py-1.5 text-gray-600">{longDate(l.date)}</td>
                        <td className="px-3 py-1.5 text-gray-600">{l.time}</td>
                        <td className="px-3 py-1.5 text-gray-600">{l.cashier ?? '—'}</td>
                        <td className="px-3 py-1.5 text-right">{inCurrency(l.amount, l.currency)}</td>
                        <td className="px-3 py-1.5 text-right text-gray-400">{l.currency === 'USD' ? '' : number(l.rate)}</td>
                        <td className="px-3 py-1.5 text-right">{usd(l.usd)}</td>
                      </tr>
                    ))}
                  </tbody>
                );
              })}
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
