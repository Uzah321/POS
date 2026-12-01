import { useState } from 'react';
import { AlertTriangle, CheckCircle2, Loader2, X } from 'lucide-react';
import NumericKeypad from '../ui/NumericKeypad';
import {
  type Counts, type CurrencyLine, type ExchangeRow, type PaymentByCurrency, inCurrency, ratesNote, totals,
} from '../../lib/cashByCurrency';

/** What a currency's expected cash is made of, leaving out what didn't happen. */
function makeup(l: CurrencyLine): string {
  const parts = [
    l.cash_in ? `taken ${inCurrency(l.symbol, l.cash_in)}` : '',
    l.refunds_out ? `refunded ${inCurrency(l.symbol, l.refunds_out)}` : '',
    l.exchanged_in ? `exchanged in ${inCurrency(l.symbol, l.exchanged_in)}` : '',
    l.exchanged_out ? `exchanged out ${inCurrency(l.symbol, l.exchanged_out)}` : '',
    l.paid_out ? `paid out for expenses ${inCurrency(l.symbol, l.paid_out)}` : '',
  ].filter(Boolean);
  return parts.join(' · ');
}

function Variance({ value, symbol, strong }: { value: number | null; symbol: string; strong?: boolean }) {
  if (value == null) return <span className="text-gray-300">—</span>;
  const v = Math.round(value * 100) / 100;
  if (v === 0) return <span className={`text-emerald-700 ${strong ? 'font-bold' : 'font-medium'}`}>Balances</span>;
  return (
    <span className={`${v < 0 ? 'text-red-600' : 'text-blue-700'} ${strong ? 'font-bold' : 'font-medium'}`}>
      {v < 0 ? 'Short ' : 'Over '}{inCurrency(symbol, Math.abs(v))}
    </span>
  );
}

/**
 * The count, one row per currency: what the system expects, what was
 * counted, and the difference — each in that currency's own money — with the
 * totals in the base currency underneath. Editable (with an on-screen keypad
 * for touch tills) or read-only for a record.
 */
export function CurrencyCount({ lines, counts, onCountsChange, readOnly, keypad, baseCode = 'USD', baseSymbol = '$' }: {
  lines: CurrencyLine[];
  counts?: Counts;
  onCountsChange?: (counts: Counts) => void;
  readOnly?: boolean;
  keypad?: boolean;
  baseCode?: string;
  baseSymbol?: string;
}) {
  const [active, setActive] = useState(lines[0]?.code ?? '');
  const t = totals(lines);
  const set = (code: string, value: string) => onCountsChange?.({ ...(counts ?? {}), [code]: value });
  const activeLine = lines.find((l) => l.code === active) ?? lines[0];

  return (
    <div className="space-y-3">
      <div className="overflow-x-auto border border-gray-200 rounded-lg">
        <table className="w-full text-sm min-w-[520px]">
          <thead className="bg-gray-50 text-xs text-gray-500 uppercase">
            <tr>
              <th className="px-3 py-2 text-left">Currency</th>
              <th className="px-3 py-2 text-right">Expected</th>
              <th className="px-3 py-2 text-right">Counted</th>
              <th className="px-3 py-2 text-right">Difference</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100">
            {lines.map((l) => (
              <tr key={l.code} className={keypad && !readOnly && l.code === activeLine?.code ? 'bg-blue-50/60' : ''}>
                <td className="px-3 py-2.5 align-top">
                  <span className="font-semibold text-gray-900">{l.code}</span>
                  {l.code !== baseCode && <span className="block text-[11px] text-gray-400">{Number(l.rate).toLocaleString('en-US', { maximumFractionDigits: 6 })} per {baseCode}</span>}
                </td>
                <td className="px-3 py-2.5 text-right align-top tabular-nums">
                  <span className="font-medium text-gray-900">{inCurrency(l.symbol, l.expected)}</span>
                  {makeup(l) && <span className="block text-[11px] text-gray-400">{makeup(l)}</span>}
                </td>
                <td className="px-3 py-2.5 text-right align-top">
                  {readOnly ? (
                    <span className="tabular-nums font-medium">{l.counted == null ? '—' : inCurrency(l.symbol, l.counted)}</span>
                  ) : (
                    <input
                      type="number" min="0" step="0.01" inputMode="decimal"
                      value={counts?.[l.code] ?? ''}
                      onFocus={() => setActive(l.code)}
                      onChange={(e) => set(l.code, e.target.value)}
                      aria-label={`${l.code} counted`}
                      placeholder="0.00"
                      className="w-32 text-right border border-gray-300 rounded-md px-2 py-1.5 text-sm tabular-nums focus:outline-none focus:ring-2 focus:ring-blue-500"
                    />
                  )}
                </td>
                <td className="px-3 py-2.5 text-right align-top tabular-nums"><Variance value={l.variance} symbol={l.symbol} /></td>
              </tr>
            ))}
          </tbody>
          <tfoot className="bg-gray-50 border-t border-gray-200">
            <tr>
              <td className="px-3 py-2.5 font-semibold text-gray-700">All together, in {baseCode}</td>
              <td className="px-3 py-2.5 text-right font-semibold tabular-nums">{inCurrency(baseSymbol, t.expected)}</td>
              <td className="px-3 py-2.5 text-right font-semibold tabular-nums">{t.counted == null ? '—' : inCurrency(baseSymbol, t.counted)}</td>
              <td className="px-3 py-2.5 text-right tabular-nums"><Variance value={t.variance} symbol={baseSymbol} strong /></td>
            </tr>
          </tfoot>
        </table>
      </div>
      {ratesNote(lines, baseCode) && <p className="text-[11px] text-gray-400">Added up at {ratesNote(lines, baseCode)}. Each currency is checked in its own money first.</p>}
      {keypad && !readOnly && activeLine && (
        <NumericKeypad
          value={counts?.[activeLine.code] ?? ''}
          onChange={(v) => set(activeLine.code, v)}
          onConfirm={() => {
            const i = lines.findIndex((l) => l.code === activeLine.code);
            if (i >= 0 && i < lines.length - 1) setActive(lines[i + 1].code);
          }}
          label={`${activeLine.code} counted`}
          confirmLabel={lines.findIndex((l) => l.code === activeLine.code) < lines.length - 1 ? '✓ Next currency' : '✓ Done'}
          confirmCls="bg-blue-600 hover:bg-blue-700 text-white border-blue-600"
        />
      )}
    </div>
  );
}

/**
 * "Are you sure?" before a count is submitted: the count read back, currency
 * by currency, and what is short or over.
 */
export function ConfirmCountDialog({ title, intro, lines, baseCode = 'USD', baseSymbol = '$', confirmLabel, busy, onCancel, onConfirm }: {
  title: string;
  intro: string;
  lines: CurrencyLine[];
  baseCode?: string;
  baseSymbol?: string;
  confirmLabel: string;
  busy?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const t = totals(lines);
  const off = lines.filter((l) => l.variance != null && Math.round(l.variance * 100) !== 0);

  return (
    <div className="fixed inset-0 z-[70] flex items-center justify-center bg-black/60 p-4">
      <div className="bg-white rounded-lg w-full max-w-2xl shadow-2xl max-h-[92vh] flex flex-col" role="dialog" aria-modal="true" aria-labelledby="confirm-count-title">
        <div className="flex items-center justify-between px-6 py-4 border-b">
          <h2 id="confirm-count-title" className="text-lg font-bold text-gray-900">{title}</h2>
          <button type="button" onClick={onCancel} aria-label="Close"><X size={20} className="text-gray-400" /></button>
        </div>
        <div className="px-6 py-4 space-y-4 overflow-y-auto">
          <p className="text-sm text-gray-600">{intro}</p>
          <CurrencyCount lines={lines} readOnly baseCode={baseCode} baseSymbol={baseSymbol} />
          {off.length === 0 ? (
            <p className="flex items-center gap-2 text-sm text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-md px-3 py-2">
              <CheckCircle2 size={16} /> Every currency balances.
            </p>
          ) : (
            <p className="flex items-start gap-2 text-sm text-amber-900 bg-amber-50 border border-amber-200 rounded-md px-3 py-2">
              <AlertTriangle size={16} className="flex-shrink-0 mt-0.5" />
              <span>
                {off.map((l) => `${l.code} is ${l.variance! < 0 ? 'short' : 'over'} by ${inCurrency(l.symbol, Math.abs(l.variance!))}`).join('; ')}.
                {t.variance != null && ` Overall ${Math.round(t.variance * 100) < 0 ? 'short' : 'over'} by ${inCurrency(baseSymbol, Math.abs(t.variance))} in ${baseCode}.`}
                {' '}Check the count, or add a note to explain it.
              </span>
            </p>
          )}
        </div>
        <div className="flex gap-3 px-6 py-4 border-t">
          <button type="button" onClick={onCancel} className="flex-1 border border-gray-300 text-gray-700 py-2.5 rounded-md text-sm font-medium hover:bg-gray-50">Go back</button>
          <button type="button" onClick={onConfirm} disabled={busy} className="flex-1 bg-blue-600 hover:bg-blue-700 text-white font-semibold py-2.5 rounded-md text-sm flex items-center justify-center gap-2 disabled:opacity-60">
            {busy && <Loader2 size={14} className="animate-spin" />}{confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

/** Takings by payment method and currency: each in the money it was taken in, and in USD as recorded. */
export function PaymentsByCurrency({ rows, currencies, baseSymbol = '$' }: {
  rows: PaymentByCurrency[];
  currencies: { code: string; symbol: string }[];
  baseSymbol?: string;
}) {
  const symbol = (code: string | null) => (code ? currencies.find((c) => c.code === code)?.symbol ?? `${code} ` : '');
  if (rows.length === 0) return <p className="text-sm text-gray-400">No payments yet.</p>;

  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm min-w-[480px]">
        <thead className="bg-gray-50 text-xs text-gray-500 uppercase">
          <tr>
            <th className="px-3 py-2 text-left">Paid by</th>
            <th className="px-3 py-2 text-left">Currency</th>
            <th className="px-3 py-2 text-right">Amount</th>
            <th className="px-3 py-2 text-right">In USD</th>
            <th className="px-3 py-2 text-right">Payments</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-gray-100">
          {rows.map((r) => (
            <tr key={`${r.method}-${r.currency}`}>
              <td className="px-3 py-2">{r.label}</td>
              <td className="px-3 py-2 text-gray-600">{r.currency ?? '—'}</td>
              <td className="px-3 py-2 text-right tabular-nums font-medium">{r.currency ? inCurrency(symbol(r.currency), r.amount) : `${Number(r.base).toFixed(2)} in points`}</td>
              <td className="px-3 py-2 text-right tabular-nums text-gray-600">{inCurrency(baseSymbol, r.base)}</td>
              <td className="px-3 py-2 text-right tabular-nums text-gray-500">{r.payments}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Currency exchanges, as moved in a drawer or the day. */
export function ExchangeList({ rows, currencies }: { rows: ExchangeRow[]; currencies: { code: string; symbol: string }[] }) {
  const symbol = (code: string) => currencies.find((c) => c.code === code)?.symbol ?? `${code} `;
  if (rows.length === 0) return null;

  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm min-w-[560px]">
        <thead className="bg-gray-50 text-xs text-gray-500 uppercase">
          <tr>
            <th className="px-3 py-2 text-left">Time</th>
            <th className="px-3 py-2 text-right">Handed in</th>
            <th className="px-3 py-2 text-right">Given out</th>
            <th className="px-3 py-2 text-right">Rate</th>
            <th className="px-3 py-2 text-left">By</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-gray-100">
          {rows.map((e) => (
            <tr key={e.id}>
              <td className="px-3 py-2 text-gray-600">{e.time ? new Date(e.time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : ''}<span className="block text-[11px] text-gray-400 font-mono">{e.reference}</span></td>
              <td className="px-3 py-2 text-right tabular-nums">{inCurrency(symbol(e.from_currency), e.from_amount)} <span className="text-gray-400 text-xs">{e.from_currency}</span></td>
              <td className="px-3 py-2 text-right tabular-nums">{inCurrency(symbol(e.to_currency), e.to_amount)} <span className="text-gray-400 text-xs">{e.to_currency}</span></td>
              <td className="px-3 py-2 text-right tabular-nums text-gray-600">{Number(e.rate).toLocaleString('en-US', { maximumFractionDigits: 6 })}</td>
              <td className="px-3 py-2 text-gray-600">{e.by ?? '—'}{e.cashier && e.cashier !== e.by ? <span className="block text-[11px] text-gray-400">{e.cashier}'s drawer</span> : null}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
