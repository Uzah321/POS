import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, ArrowLeftRight, Ban, Download, Loader2, X } from 'lucide-react';
import toast from 'react-hot-toast';
import { currencyExchangeApi } from '../api';
import BranchFilter from '../components/BranchFilter';
import Pagination from '../components/ui/Pagination';
import { useAuthStore } from '../stores/authStore';
import { useCurrencyStore } from '../stores/currencyStore';
import { inCurrency, round2 } from '../lib/cashByCurrency';
import { exportToExcel } from '../utils/excel';

const BASE = 'USD';

interface Exchange {
  id: number;
  reference: string;
  exchanged_at: string;
  from_currency: string;
  from_amount: string | number;
  to_currency: string;
  to_amount: string | number;
  rate: string | number;
  system_rate: string | number;
  notes: string | null;
  voided_at: string | null;
  void_reason: string | null;
  user?: { name: string } | null;
  cashier?: { name: string } | null;
  voider?: { name: string } | null;
  branch?: { name: string } | null;
}

type ApiError = { response?: { data?: { message?: string; errors?: Record<string, string[]> } } };
const errorText = (e: unknown, fallback: string) => {
  const data = (e as ApiError)?.response?.data;
  return Object.values(data?.errors ?? {})[0]?.[0] || data?.message || fallback;
};
const localDate = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const rateText = (r: number) => Number(r).toLocaleString('en-US', { maximumFractionDigits: 6 });

/**
 * Currency Exchange: cash changed between a currency and USD — e.g. ZAR
 * handed in for USD. It moves cash between currencies in a drawer (or the
 * branch's safe) and is never a sale; every exchange is its own record, and a
 * mistake is voided with a reason rather than changed.
 */
export default function CurrencyExchangePage() {
  const qc = useQueryClient();
  const { currencies } = useCurrencyStore();
  const user = useAuthStore((s) => s.user);
  const foreign = useMemo(() => currencies.filter((c) => c.is_active && c.code !== BASE), [currencies]);
  const symbol = (code: string) => currencies.find((c) => c.code === code)?.symbol ?? `${code} `;

  // The form
  const [chosen, setChosen] = useState('');
  const [intoBase, setIntoBase] = useState(true);          // ZAR handed in, USD given out
  const [amount, setAmount] = useState('');
  const [rate, setRate] = useState('');
  const [drawer, setDrawer] = useState<string>(user?.id ? String(user.id) : 'safe');
  const [notes, setNotes] = useState('');
  const [confirming, setConfirming] = useState(false);

  // The first foreign currency until one is chosen (currencies may arrive after the page opens).
  const code = chosen || foreign[0]?.code || '';
  const system = foreign.find((c) => c.code === code);
  // The system's rate until another is typed — the rate agreed at the counter can differ.
  const rateValue = rate !== '' ? rate : system ? String(Number(system.exchange_rate)) : '';

  const from = intoBase ? code : BASE;
  const to = intoBase ? BASE : code;
  const amt = Number(amount) || 0;
  const r = Number(rateValue) || 0;
  const result = r > 0 ? round2(intoBase ? amt / r : amt * r) : 0;
  // Gain or loss against the system rate, in USD: what came in less what went out, both at the system rate.
  const sysRate = Number(system?.exchange_rate ?? 0);
  const difference = sysRate > 0 && amt > 0 && r > 0
    ? (intoBase ? amt / sysRate - result : result / sysRate - amt)
    : 0;

  const { data: staff = [] } = useQuery<{ id: number; name: string }[]>({
    queryKey: ['exchange-cashiers'],
    queryFn: () => currencyExchangeApi.cashiers().then((res) => res.data?.data ?? []),
    staleTime: 120000,
  });
  const drawerId = drawer === 'safe' ? null : Number(drawer);
  const { data: holding } = useQuery<{ cashier: string; currencies: { code: string; expected: number }[] }>({
    queryKey: ['exchange-drawer', drawerId],
    queryFn: () => currencyExchangeApi.drawer(drawerId).then((res) => res.data?.data),
    enabled: drawerId !== null,
  });
  const expectedFrom = holding?.currencies.find((c) => c.code === from)?.expected;
  const overDrawer = drawerId !== null && expectedFrom != null && amt > expectedFrom + 0.004;

  // The history
  const [dateFrom, setDateFrom] = useState(() => localDate(new Date(Date.now() - 6 * 86400000)));
  const [dateTo, setDateTo] = useState(() => localDate());
  const [branchId, setBranchId] = useState('');
  const [page, setPage] = useState(1);
  const [voiding, setVoiding] = useState<Exchange | null>(null);
  const params = { date_from: dateFrom, date_to: dateTo, page, ...(branchId ? { branch_id: Number(branchId) } : {}) };
  const { data: history, isLoading } = useQuery({
    queryKey: ['currency-exchanges', params],
    queryFn: () => currencyExchangeApi.list(params).then((res) => res.data?.data),
  });
  const rows: Exchange[] = history?.exchanges?.data ?? [];

  const record = useMutation({
    mutationFn: () => currencyExchangeApi.create({
      from_currency: from, to_currency: to, from_amount: amt, rate: r, cashier_id: drawerId, notes: notes.trim() || null,
      ...(branchId ? { branch_id: Number(branchId) } : {}),
    }),
    onSuccess: () => {
      toast.success('Exchange recorded');
      setConfirming(false);
      setAmount('');
      setNotes('');
      qc.invalidateQueries({ queryKey: ['currency-exchanges'] });
      qc.invalidateQueries({ queryKey: ['exchange-drawer'] });
      qc.invalidateQueries({ queryKey: ['shift-summary'] });
      qc.invalidateQueries({ queryKey: ['eod-summary'] });
    },
    onError: (e) => { setConfirming(false); toast.error(errorText(e, 'Could not record the exchange')); },
  });

  const exportHistory = async () => {
    try {
      const all: Exchange[] = await currencyExchangeApi.list({ ...params, page: 1, per_page: 5000 }).then((res) => res.data?.data?.exchanges?.data ?? []);
      exportToExcel([
        ['Date', 'Reference', 'Handed in', 'Currency', 'Given out', 'Currency', 'Rate (per USD)', 'System rate', 'Drawer', 'Recorded by', 'Branch', 'Notes', 'Voided', 'Void reason'],
        ...all.map((e) => [
          new Date(e.exchanged_at).toLocaleString(), e.reference, Number(e.from_amount), e.from_currency, Number(e.to_amount), e.to_currency,
          Number(e.rate), Number(e.system_rate), e.cashier?.name ?? 'Branch safe', e.user?.name ?? '', e.branch?.name ?? '', e.notes ?? '',
          e.voided_at ? `${new Date(e.voided_at).toLocaleString()} by ${e.voider?.name ?? ''}` : '', e.void_reason ?? '',
        ]),
      ], `currency-exchanges-${dateFrom}-to-${dateTo}`, 'Exchanges');
    } catch {
      toast.error('Could not export — check the connection');
    }
  };

  const valid = !!code && amt > 0 && r > 0 && result > 0;
  const field = 'mt-1 w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500';

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-gray-900 flex items-center gap-2"><ArrowLeftRight size={22} className="text-blue-600" /> Currency Exchange</h1>
        <p className="text-gray-500 text-sm">Change cash between a currency and US dollars. It moves cash between currencies in the drawer — it isn’t a sale.</p>
      </div>

      {foreign.length === 0 ? (
        <p className="text-sm text-gray-600 bg-white border border-gray-200 rounded-md p-6">Only US dollars are switched on. Add and switch on another currency under Currencies to exchange it.</p>
      ) : (
        <div className="bg-white rounded-md border border-gray-100 shadow-sm p-6">
          <form onSubmit={(e) => { e.preventDefault(); if (valid) setConfirming(true); }} className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            <div className="space-y-4">
              <div>
                <label htmlFor="fx-currency" className="text-sm font-medium text-gray-700">Currency</label>
                <select id="fx-currency" value={code} onChange={(e) => { setChosen(e.target.value); setRate(''); }} className={field}>
                  {foreign.map((c) => <option key={c.code} value={c.code}>{c.code} — {c.name}</option>)}
                </select>
              </div>
              <fieldset>
                <legend className="text-sm font-medium text-gray-700 mb-1">Which way</legend>
                <div className="grid grid-cols-2 gap-2">
                  {[[true, `${code} in → USD out`], [false, `USD in → ${code} out`]].map(([value, label]) => (
                    <button key={String(value)} type="button" onClick={() => setIntoBase(value as boolean)}
                      className={`px-3 py-2 rounded-md text-sm font-semibold border ${intoBase === value ? 'border-blue-500 bg-blue-50 text-blue-800' : 'border-gray-200 text-gray-600 hover:border-gray-300'}`}>
                      {label as string}
                    </button>
                  ))}
                </div>
              </fieldset>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label htmlFor="fx-amount" className="text-sm font-medium text-gray-700">Amount handed in ({from})</label>
                  <input id="fx-amount" type="number" min="0" step="0.01" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="0.00" className={field} />
                </div>
                <div>
                  <label htmlFor="fx-rate" className="text-sm font-medium text-gray-700">Rate: 1 USD =</label>
                  <div className="relative">
                    <input id="fx-rate" type="number" min="0" step="any" inputMode="decimal" value={rateValue} onChange={(e) => setRate(e.target.value)} className={`${field} pr-14`} />
                    <span className="absolute right-3 top-1/2 mt-0.5 -translate-y-1/2 text-sm text-gray-400">{code}</span>
                  </div>
                  {system && Number(rateValue) !== Number(system.exchange_rate) && (
                    <button type="button" onClick={() => setRate('')} className="mt-1 text-xs text-blue-700 hover:underline">Use the system rate ({rateText(Number(system.exchange_rate))})</button>
                  )}
                </div>
              </div>
              <div>
                <label htmlFor="fx-drawer" className="text-sm font-medium text-gray-700">Whose cash</label>
                <select id="fx-drawer" value={drawer} onChange={(e) => setDrawer(e.target.value)} className={field}>
                  {user?.id && <option value={String(user.id)}>My drawer</option>}
                  {staff.filter((s) => s.id !== user?.id).map((s) => <option key={s.id} value={s.id}>{s.name}’s drawer</option>)}
                  <option value="safe">The branch’s safe (no drawer)</option>
                </select>
                {drawerId !== null && expectedFrom != null && (
                  <p className="text-xs text-gray-500 mt-1">The system expects {inCurrency(symbol(from), expectedFrom)} {from} in this drawer this shift.</p>
                )}
              </div>
              <div>
                <label htmlFor="fx-notes" className="text-sm font-medium text-gray-700">Note <span className="text-gray-400 font-normal">(optional)</span></label>
                <input id="fx-notes" value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={1000} placeholder="e.g. Rand from the day's takings, changed at the bank" className={field} />
              </div>
              <BranchFilter value={branchId} onChange={(v) => { setBranchId(v); setPage(1); }} />
            </div>

            <div className="bg-gray-50 border border-gray-200 rounded-lg p-5 flex flex-col">
              <p className="text-xs font-semibold text-gray-500 uppercase tracking-wider">Give out</p>
              <p className="text-4xl font-bold text-gray-900 tabular-nums mt-1">{inCurrency(symbol(to), result)} <span className="text-lg font-semibold text-gray-500">{to}</span></p>
              <p className="text-sm text-gray-600 mt-2">
                for {inCurrency(symbol(from), amt)} {from} at 1 USD = {r > 0 ? rateText(r) : '—'} {code}
              </p>
              {Math.abs(difference) >= 0.005 && (
                <p className="text-xs text-gray-500 mt-2">
                  Against the system rate ({rateText(sysRate)}), this exchange {difference > 0 ? 'gains' : 'loses'} {inCurrency('$', Math.abs(difference))}.
                </p>
              )}
              {overDrawer && (
                <p className="mt-3 flex items-start gap-2 text-xs text-amber-900 bg-amber-50 border border-amber-200 rounded-md px-3 py-2">
                  <AlertTriangle size={14} className="flex-shrink-0 mt-0.5" /> That is more {from} than the system expects in this drawer ({inCurrency(symbol(from), expectedFrom ?? 0)}). Check before going on — a float the system doesn’t know about would explain it.
                </p>
              )}
              <div className="flex-1" />
              <button type="submit" disabled={!valid || record.isPending} className="mt-5 w-full bg-blue-600 hover:bg-blue-700 text-white font-semibold py-2.5 rounded-md text-sm disabled:opacity-50">
                Record exchange
              </button>
            </div>
          </form>
        </div>
      )}

      <div className="bg-white rounded-md border border-gray-100 shadow-sm overflow-hidden">
        <div className="px-5 py-4 border-b border-gray-100 flex flex-wrap items-center gap-3">
          <h2 className="font-semibold text-gray-900 mr-auto">Exchange history</h2>
          <input type="date" value={dateFrom} max={dateTo} onChange={(e) => { setDateFrom(e.target.value); setPage(1); }} aria-label="From" className="border border-gray-200 rounded-lg px-3 py-1.5 text-sm" />
          <span className="text-gray-400 text-sm">to</span>
          <input type="date" value={dateTo} min={dateFrom} onChange={(e) => { setDateTo(e.target.value); setPage(1); }} aria-label="To" className="border border-gray-200 rounded-lg px-3 py-1.5 text-sm" />
          <button type="button" onClick={exportHistory} className="inline-flex items-center gap-1.5 border border-gray-300 text-gray-700 px-3 py-1.5 rounded-md text-sm hover:bg-gray-50"><Download size={14} /> Export</button>
        </div>
        {(history?.totals ?? []).length > 0 && (
          <div className="px-5 py-3 border-b border-gray-100 flex flex-wrap gap-x-6 gap-y-1 text-sm text-gray-600">
            {history.totals.map((t: { from_currency: string; to_currency: string; from_amount: number; to_amount: number; count: number }) => (
              <span key={`${t.from_currency}-${t.to_currency}`}>
                {inCurrency(symbol(t.from_currency), t.from_amount)} {t.from_currency} → {inCurrency(symbol(t.to_currency), t.to_amount)} {t.to_currency}
                <span className="text-gray-400"> ({t.count})</span>
              </span>
            ))}
          </div>
        )}
        {isLoading ? (
          <div className="flex justify-center py-10"><Loader2 size={24} className="animate-spin text-blue-500" /></div>
        ) : rows.length === 0 ? (
          <p className="text-sm text-gray-400 text-center py-10">No exchanges in these dates.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm min-w-[900px]">
              <thead className="bg-gray-50 text-xs text-gray-500 uppercase">
                <tr>
                  <th className="px-4 py-2 text-left">When</th>
                  <th className="px-4 py-2 text-right">Handed in</th>
                  <th className="px-4 py-2 text-right">Given out</th>
                  <th className="px-4 py-2 text-right">Rate</th>
                  <th className="px-4 py-2 text-left">Drawer</th>
                  <th className="px-4 py-2 text-left">By</th>
                  <th className="px-4 py-2 text-left">Note</th>
                  <th className="px-4 py-2"></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {rows.map((e) => (
                  <tr key={e.id} className={e.voided_at ? 'bg-gray-50 text-gray-400' : ''}>
                    <td className="px-4 py-2.5">{new Date(e.exchanged_at).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' })}<span className="block text-[11px] font-mono text-gray-400">{e.reference}</span></td>
                    <td className={`px-4 py-2.5 text-right tabular-nums ${e.voided_at ? 'line-through' : ''}`}>{inCurrency(symbol(e.from_currency), Number(e.from_amount))} {e.from_currency}</td>
                    <td className={`px-4 py-2.5 text-right tabular-nums ${e.voided_at ? 'line-through' : ''}`}>{inCurrency(symbol(e.to_currency), Number(e.to_amount))} {e.to_currency}</td>
                    <td className="px-4 py-2.5 text-right tabular-nums">{rateText(Number(e.rate))}{Number(e.rate) !== Number(e.system_rate) && <span className="block text-[11px] text-gray-400">system {rateText(Number(e.system_rate))}</span>}</td>
                    <td className="px-4 py-2.5">{e.cashier?.name ?? 'Branch safe'}</td>
                    <td className="px-4 py-2.5">{e.user?.name ?? '—'}</td>
                    <td className="px-4 py-2.5 max-w-xs">
                      {e.notes}
                      {e.voided_at && <span className="block text-xs text-red-600">Voided by {e.voider?.name ?? '—'}: {e.void_reason}</span>}
                    </td>
                    <td className="px-4 py-2.5 text-right">
                      {!e.voided_at && (
                        <button type="button" onClick={() => setVoiding(e)} className="inline-flex items-center gap-1 text-xs font-semibold text-red-700 hover:underline"><Ban size={12} /> Void</button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {history?.exchanges && (
          <Pagination page={page} lastPage={history.exchanges.last_page ?? 1} from={history.exchanges.from} to={history.exchanges.to} total={history.exchanges.total} onPageChange={setPage} />
        )}
      </div>

      {confirming && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 p-4">
          <div className="bg-white rounded-lg w-full max-w-md shadow-2xl" role="dialog" aria-modal="true" aria-labelledby="fx-confirm-title">
            <div className="flex items-center justify-between px-6 py-4 border-b">
              <h2 id="fx-confirm-title" className="text-lg font-bold text-gray-900">Record this exchange?</h2>
              <button type="button" onClick={() => setConfirming(false)} aria-label="Close"><X size={20} className="text-gray-400" /></button>
            </div>
            <div className="px-6 py-4 space-y-2 text-sm text-gray-700">
              <p><span className="text-gray-500">Handed in:</span> <strong>{inCurrency(symbol(from), amt)} {from}</strong></p>
              <p><span className="text-gray-500">Given out:</span> <strong>{inCurrency(symbol(to), result)} {to}</strong></p>
              <p><span className="text-gray-500">Rate:</span> 1 USD = {rateText(r)} {code}</p>
              <p><span className="text-gray-500">Cash:</span> {drawerId === null ? 'the branch’s safe' : drawerId === user?.id ? 'my drawer' : `${staff.find((s) => s.id === drawerId)?.name ?? 'the cashier'}’s drawer`}</p>
              <p className="text-xs text-gray-500 pt-1">It will be kept as recorded. A mistake can be voided, with a reason, until the drawer is cashed up.</p>
            </div>
            <div className="flex gap-3 px-6 py-4 border-t">
              <button type="button" onClick={() => setConfirming(false)} className="flex-1 border border-gray-300 text-gray-700 py-2.5 rounded-md text-sm font-medium hover:bg-gray-50">Go back</button>
              <button type="button" onClick={() => record.mutate()} disabled={record.isPending} className="flex-1 bg-blue-600 hover:bg-blue-700 text-white font-semibold py-2.5 rounded-md text-sm flex items-center justify-center gap-2 disabled:opacity-60">
                {record.isPending && <Loader2 size={14} className="animate-spin" />} Confirm
              </button>
            </div>
          </div>
        </div>
      )}
      {voiding && <VoidDialog exchange={voiding} onClose={() => setVoiding(null)} onDone={() => { setVoiding(null); qc.invalidateQueries({ queryKey: ['currency-exchanges'] }); qc.invalidateQueries({ queryKey: ['exchange-drawer'] }); }} />}
    </div>
  );
}

function VoidDialog({ exchange: e, onClose, onDone }: { exchange: Exchange; onClose: () => void; onDone: () => void }) {
  const [reason, setReason] = useState('');
  const voidIt = useMutation({
    mutationFn: () => currencyExchangeApi.void(e.id, reason.trim()),
    onSuccess: () => { toast.success('Exchange voided'); onDone(); },
    onError: (err) => toast.error(errorText(err, 'Could not void the exchange')),
  });

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 p-4">
      <div className="bg-white rounded-lg w-full max-w-md shadow-2xl" role="dialog" aria-modal="true" aria-labelledby="fx-void-title">
        <div className="flex items-center justify-between px-6 py-4 border-b">
          <h2 id="fx-void-title" className="text-lg font-bold text-gray-900">Void {e.reference}?</h2>
          <button type="button" onClick={onClose} aria-label="Close"><X size={20} className="text-gray-400" /></button>
        </div>
        <form onSubmit={(ev) => { ev.preventDefault(); if (reason.trim()) voidIt.mutate(); }} className="px-6 py-4 space-y-4">
          <p className="text-sm text-gray-600">
            {Number(e.from_amount).toFixed(2)} {e.from_currency} → {Number(e.to_amount).toFixed(2)} {e.to_currency} stops counting in the drawer. The record stays, marked void, with your reason.
          </p>
          <label className="block text-sm">
            <span className="font-medium text-gray-700">Reason</span>
            <textarea value={reason} onChange={(ev) => setReason(ev.target.value)} rows={2} required autoFocus maxLength={500} placeholder="e.g. Wrong amount typed" className="mt-1 w-full border border-gray-300 rounded-md px-3 py-2 text-sm resize-none" />
          </label>
          <div className="flex gap-3">
            <button type="button" onClick={onClose} className="flex-1 border border-gray-300 text-gray-700 py-2.5 rounded-md text-sm font-medium hover:bg-gray-50">Cancel</button>
            <button type="submit" disabled={!reason.trim() || voidIt.isPending} className="flex-1 bg-red-600 hover:bg-red-700 text-white font-semibold py-2.5 rounded-md text-sm flex items-center justify-center gap-2 disabled:opacity-60">
              {voidIt.isPending && <Loader2 size={14} className="animate-spin" />} Void
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
