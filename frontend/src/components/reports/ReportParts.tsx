import type { ReactNode } from 'react';
import { ChevronLeft, ChevronRight, FileSpreadsheet, Loader2, Printer, Search } from 'lucide-react';
import { DAY_KEY, PERIODS, type ReportPeriod, type ReportWarehouse } from '../../lib/reportPeriod';

// The parts the stock reports share: their heading with Print and Export, and
// the bar that picks the day, week or month and the warehouse.

const field = 'border border-gray-200 rounded-lg px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500';

export function ReportHeading({ title, subtitle, busy, onPrint, onExport, disabled }: {
  title: string;
  subtitle: string;
  busy?: boolean;
  onPrint: () => void;
  onExport: () => void;
  disabled?: boolean;
}) {
  return (
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div>
        <h3 className="font-semibold text-gray-800 flex items-center gap-2">
          {title} {busy && <Loader2 size={14} className="animate-spin text-gray-400" />}
        </h3>
        <p className="text-sm text-gray-500 mt-0.5">{subtitle}</p>
      </div>
      <div className="flex gap-2">
        <button type="button" onClick={onPrint} disabled={disabled}
          className="flex items-center gap-1.5 bg-gray-700 hover:bg-gray-800 disabled:opacity-40 text-white text-xs font-semibold px-3 py-1.5 rounded-md">
          <Printer size={13} /> Print
        </button>
        <button type="button" onClick={onExport} disabled={disabled}
          className="flex items-center gap-1.5 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-40 text-white text-xs font-semibold px-3 py-1.5 rounded-md">
          <FileSpreadsheet size={13} /> Export Excel
        </button>
      </div>
    </div>
  );
}

export function PeriodBar({ period: p, warehouses, warehouse, onWarehouse, showBranch, children }: {
  period: ReportPeriod;
  warehouses: ReportWarehouse[];
  warehouse: string;
  onWarehouse: (id: string) => void;
  /** Say which branch each warehouse is in (every branch's are listed). */
  showBranch?: boolean;
  children?: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <div className="inline-flex rounded-lg bg-gray-100 p-0.5" role="group" aria-label="Period">
        {PERIODS.map(({ value, label }) => (
          <button key={value} type="button" onClick={() => p.pick(value)} aria-pressed={p.period === value}
            className={`px-3 py-1 text-xs font-semibold rounded-md ${p.period === value ? 'bg-white shadow-sm text-gray-900' : 'text-gray-500 hover:text-gray-800'}`}>
            {label}
          </button>
        ))}
      </div>
      {p.period === 'custom' ? (
        <div className="flex items-center gap-1">
          <input type="date" aria-label="From" value={p.custom.from} max={p.today} className={field}
            onChange={(e) => DAY_KEY.test(e.target.value) && p.setCustom({ from: e.target.value, to: e.target.value > p.custom.to ? e.target.value : p.custom.to })} />
          <span className="text-xs text-gray-400">to</span>
          <input type="date" aria-label="To" value={p.custom.to} max={p.today} className={field}
            onChange={(e) => DAY_KEY.test(e.target.value) && p.setCustom({ from: e.target.value < p.custom.from ? e.target.value : p.custom.from, to: e.target.value })} />
        </div>
      ) : (
        <div className="flex items-center gap-1">
          <button type="button" onClick={() => p.step(-1)} className="p-1.5 rounded-md hover:bg-gray-100 text-gray-600" aria-label="Previous"><ChevronLeft size={16} /></button>
          {p.period === 'month'
            ? <input type="month" aria-label="Month" value={p.anchor.slice(0, 7)} max={p.today.slice(0, 7)} className={field}
                onChange={(e) => /^\d{4}-\d{2}$/.test(e.target.value) && p.setAnchor(`${e.target.value}-01`)} />
            : <input type="date" aria-label={p.period === 'week' ? 'Any day in the week' : 'Day'} value={p.anchor} max={p.today} className={field}
                onChange={(e) => DAY_KEY.test(e.target.value) && p.setAnchor(e.target.value)} />}
          <button type="button" onClick={() => p.step(1)} disabled={p.to >= p.today} className="p-1.5 rounded-md hover:bg-gray-100 text-gray-600 disabled:opacity-30" aria-label="Next"><ChevronRight size={16} /></button>
        </div>
      )}
      {warehouses.length > 1 && (
        <select value={warehouse} onChange={(e) => onWarehouse(e.target.value)} className={field} aria-label="Warehouse">
          <option value="">All warehouses</option>
          {warehouses.map((w) => <option key={w.id} value={w.id}>{w.name}{showBranch && w.branch?.name ? ` (${w.branch.name})` : ''}</option>)}
        </select>
      )}
      {children}
    </div>
  );
}

export function ReportSearch({ value, onChange, placeholder }: { value: string; onChange: (v: string) => void; placeholder: string }) {
  return (
    <div className="relative">
      <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-400" />
      <input type="search" value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} className={`${field} pl-8 w-52`} />
    </div>
  );
}

/** "Couldn't load the report", with a way to try again. */
export function ReportError({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  const message = (error as { response?: { data?: { message?: string } } } | null)?.response?.data?.message;
  return (
    <div className="flex items-center gap-3 text-sm text-red-600">
      <span>Couldn’t load the report: {message ?? 'the server didn’t answer.'}</span>
      <button type="button" onClick={onRetry} className="underline font-semibold">Try again</button>
    </div>
  );
}
