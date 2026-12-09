import { Plus, X } from 'lucide-react';
import CashNotesPad from '../ui/CashNotesPad';
import type { Currency } from '../../stores/currencyStore';
import { SPLIT_METHODS, amountOf, exactFor, rateOf, symbolOf, type SplitMethod, type SplitPart, type SplitSummary } from '../../lib/splitTender';

interface Props {
  parts: SplitPart[];
  onParts: (parts: SplitPart[]) => void;
  /** The part the pad types into. */
  selectedId: number | null;
  onSelect: (id: number) => void;
  /** The currency the customer asked for their change in. */
  onChangeCode: (code: string) => void;
  summary: SplitSummary;
  /** What's due after loyalty points, in USD. */
  dueUsd: number;
  /** The shop's currencies in use. */
  currencies: Currency[];
  /** The till's own currency: a new part starts in it. */
  tillCode: string;
  onProcess: () => void;
  canProcess: boolean;
  disabled: boolean;
}

let nextId = 1;
export const newSplitPart = (code: string, method: SplitMethod = 'cash'): SplitPart => ({ id: nextId++, method, code, amount: '' });

/**
 * Cashier Register → Split: the customer pays in parts, each by cash, card
 * or mobile and in any of the shop's currencies. The pad types into the
 * part that's picked; "Exact" fills in what's still owed, in that part's
 * currency.
 */
export default function SplitTenderPanel({ parts, onParts, selectedId, onSelect, onChangeCode, summary, dueUsd, currencies, tillCode, onProcess, canProcess, disabled }: Props) {
  const selected = parts.find((p) => p.id === selectedId) ?? parts[parts.length - 1] ?? null;
  const money = (code: string, n: number) => `${symbolOf(currencies, code)}${n.toFixed(2)}`;
  const update = (id: number, change: Partial<SplitPart>) => onParts(parts.map((p) => (p.id === id ? { ...p, ...change } : p)));
  const add = (code: string) => {
    const part = newSplitPart(code);
    onParts([...parts, part]);
    onSelect(part.id);
  };
  const remove = (id: number) => {
    const rest = parts.filter((p) => p.id !== id);
    onParts(rest.length ? rest : [newSplitPart(tillCode)]);
  };

  // Still to pay, in the picked part's currency and the till's.
  const leftIn = (code: string) => summary.leftUsd * rateOf(currencies, code);
  const leftCodes = [...new Set([selected?.code ?? tillCode, tillCode])];
  const cashCodes = [...new Set(parts.filter((p) => p.method === 'cash' && amountOf(p) > 0).map((p) => p.code))];

  return (
    <div role="group" aria-label="Split payment" className="mt-3 space-y-2">
      <ul className="space-y-1.5" aria-label="Parts paid">
        {parts.map((p, i) => {
          const picked = p.id === selected?.id;
          return (
            <li
              key={p.id}
              onClick={() => onSelect(p.id)}
              className={`flex items-center gap-1.5 border-2 pl-2 pr-1 py-1 cursor-pointer transition-colors ${picked ? 'border-blue-400 bg-blue-50' : 'border-gray-200 bg-white hover:border-blue-200'}`}
            >
              <span className="text-[11px] font-bold text-gray-400 w-4 flex-shrink-0">{i + 1}</span>
              {currencies.length > 1 && (
                <select
                  value={p.code}
                  onChange={(e) => update(p.id, { code: e.target.value })}
                  onClick={(e) => e.stopPropagation()}
                  aria-label={`Part ${i + 1} currency`}
                  className="h-10 px-1.5 border border-gray-200 bg-white text-sm font-bold text-gray-700 focus:outline-none focus:border-blue-400"
                >
                  {currencies.map((c) => <option key={c.code} value={c.code}>{c.code}</option>)}
                </select>
              )}
              <select
                value={p.method}
                onChange={(e) => update(p.id, { method: e.target.value as SplitMethod })}
                onClick={(e) => e.stopPropagation()}
                aria-label={`Part ${i + 1} paid by`}
                className="h-10 px-1.5 border border-gray-200 bg-white text-sm font-semibold text-gray-700 focus:outline-none focus:border-blue-400"
              >
                {SPLIT_METHODS.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}
              </select>
              <span className={`ml-auto font-mono font-black tabular-nums text-xl truncate ${amountOf(p) > 0 ? 'text-blue-700' : 'text-gray-300'}`}>
                {money(p.code, amountOf(p))}
              </span>
              <button
                type="button"
                onClick={(e) => { e.stopPropagation(); remove(p.id); }}
                aria-label={`Remove part ${i + 1}`}
                className="w-9 h-9 flex-shrink-0 flex items-center justify-center text-red-400 hover:text-white hover:bg-red-500 transition-colors touch-manipulation"
              >
                <X size={16} />
              </button>
            </li>
          );
        })}
      </ul>

      {/* Another part, in any currency the shop takes. */}
      <div className="flex flex-wrap gap-1.5">
        {currencies.map((c) => (
          <button
            key={c.code}
            type="button"
            onClick={() => add(c.code)}
            disabled={disabled}
            aria-label={`Add a part paid in ${c.code}`}
            className="flex-1 min-w-[72px] h-10 flex items-center justify-center gap-1 border-2 border-dashed border-gray-300 text-sm font-bold text-gray-500 hover:border-blue-300 hover:text-blue-600 hover:bg-blue-50 transition-colors touch-manipulation disabled:opacity-40"
          >
            <Plus size={14} /> {currencies.length > 1 ? c.code : 'Add a part'}
          </button>
        ))}
      </div>

      {/* Where the payment stands. */}
      {summary.leftUsd > 0 && dueUsd > 0 ? (
        <div className="flex items-center justify-between gap-3 px-3 py-2 border-2 border-amber-300 bg-amber-50">
          <span className="text-xs font-bold uppercase tracking-wide text-amber-700">Still to pay</span>
          <span className="text-right font-mono font-black tabular-nums text-amber-700">
            {leftCodes.map((code, i) => (
              <span key={code} className={i === 0 ? 'text-2xl' : 'block text-sm font-bold opacity-80'}>{money(code, leftIn(code))}</span>
            ))}
          </span>
        </div>
      ) : summary.change > 0 && summary.changeCode ? (
        <div className="px-3 py-2 border-2 border-emerald-300 bg-emerald-50">
          <div className="flex items-center justify-between gap-3">
            <span className="text-xs font-bold uppercase tracking-wide text-emerald-700">Change due</span>
            <span className="font-mono font-black tabular-nums text-2xl text-emerald-700">{money(summary.changeCode, summary.change)}</span>
          </div>
          {cashCodes.length > 1 && (
            <div role="group" aria-label="Give change in" className="flex items-center gap-1.5 mt-1.5">
              <span className="text-[11px] font-semibold text-emerald-700" aria-hidden>Give change in</span>
              {cashCodes.map((code) => (
                <button
                  key={code}
                  type="button"
                  onClick={() => onChangeCode(code)}
                  aria-pressed={code === summary.changeCode}
                  className={`h-8 px-3 text-xs font-bold border-2 touch-manipulation ${code === summary.changeCode ? 'bg-emerald-600 border-emerald-600 text-white' : 'bg-white border-emerald-200 text-emerald-700 hover:bg-emerald-100'}`}
                >
                  {code}
                </button>
              ))}
            </div>
          )}
        </div>
      ) : null}
      {summary.problem && summary.covered && (
        <p className="px-3 py-2 border-2 border-red-200 bg-red-50 text-sm font-semibold text-red-700">{summary.problem}</p>
      )}

      {selected && (
        <CashNotesPad
          key={selected.id}
          value={selected.amount}
          onChange={(v) => update(selected.id, { amount: v })}
          onConfirm={onProcess}
          label={`${parts.length > 1 ? `Part ${parts.indexOf(selected) + 1} · ` : ''}${SPLIT_METHODS.find((m) => m.value === selected.method)?.label ?? ''}${currencies.length > 1 ? ` ${selected.code}` : ''}`}
          currencyCode={selected.code}
          totalDue={exactFor(selected, parts, currencies, dueUsd)}
          size="large"
          hideNoteButtons={selected.method !== 'cash'}
          confirmLabel={summary.change > 0 && summary.changeCode && !summary.problem ? `✓  Change: ${money(summary.changeCode, summary.change)}` : '✓ Process Sale'}
          confirmCls={canProcess ? 'bg-emerald-600 hover:bg-emerald-700 text-white border-emerald-600' : 'bg-gray-200 text-gray-400 border-gray-200'}
          disabled={disabled}
        />
      )}
    </div>
  );
}
