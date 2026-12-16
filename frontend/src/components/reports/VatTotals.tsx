import type { ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Receipt } from 'lucide-react';
import { settingsApi } from '../../api';
import { useCurrencyStore } from '../../stores/currencyStore';

/**
 * A period's VAT as the server works it out (App\Support\SalesVat): the VAT
 * inside what was sold, less the VAT in what was refunded. In USD.
 */
export interface VatFigures {
  sales: number;
  refunds: number;
  /** sales less refunds */
  total: number;
  /** Sales after refunds, before VAT. */
  net_sales: number;
}

/** Why the VAT is 0.00, when it's because the shop has tax switched off. */
function useTaxOff(): boolean {
  const { data } = useQuery({ queryKey: ['settings'], queryFn: () => settingsApi.get().then((r) => r.data?.data || {}) });
  return !!data && data.tax_enabled !== true && data.tax_enabled !== 'true';
}

function TaxOffNote() {
  return <p className="text-xs text-amber-700">Tax is off (Settings › Tax & ZIMRA › Enable Tax), so sales carry no VAT.</p>;
}

/** The VAT for a report's dates, beside or under its profit and loss. */
export function VatPanel({ vat, period }: { vat?: VatFigures | null; period?: ReactNode }) {
  const { format } = useCurrencyStore();
  const taxOff = useTaxOff();
  if (!vat) return null;

  return (
    <div className="bg-white rounded-md border border-gray-100 shadow-sm overflow-hidden">
      <div className="px-6 py-4 border-b border-gray-100 flex items-center gap-2">
        <Receipt size={18} className="text-emerald-600" />
        <h2 className="font-bold text-gray-900">VAT</h2>
        {period && <span className="ml-auto text-xs text-gray-400 font-mono">{period}</span>}
      </div>
      <div className="divide-y divide-gray-100 text-sm">
        <div className="flex justify-between px-6 py-3"><span className="text-gray-700">VAT on Sales</span><span className="font-semibold tabular-nums text-gray-700">{format(vat.sales)}</span></div>
        <div className="flex justify-between px-6 py-3"><span className="text-gray-700">Less: VAT on Refunds</span><span className="font-semibold tabular-nums text-red-600">{format(vat.refunds)}</span></div>
        <div className="flex justify-between px-6 py-3 bg-emerald-50"><span className="font-bold text-gray-900">VAT Total</span><span className="text-base font-semibold tabular-nums text-emerald-700">{format(vat.total)}</span></div>
        <div className="flex justify-between px-6 py-3"><span className="text-gray-700">Sales before VAT</span><span className="font-semibold tabular-nums text-gray-700">{format(vat.net_sales)}</span></div>
      </div>
      <div className="px-6 py-3 border-t border-gray-100 bg-gray-50 space-y-1">
        <p className="text-xs text-gray-500">Your prices include this VAT. Net Profit is worked out after taking it off.</p>
        {taxOff && vat.total === 0 && <TaxOffNote />}
      </div>
    </div>
  );
}

/** The dashboards' VAT so far today, this week (from Monday) and this month. */
export function DashboardVat({ vat }: { vat?: { today: VatFigures; week: VatFigures; month: VatFigures } }) {
  const { format } = useCurrencyStore();
  const taxOff = useTaxOff();

  return (
    <div className="bg-white rounded-lg p-5 shadow-sm border border-gray-100">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 mb-4">
        <div className="w-10 h-10 rounded-md flex items-center justify-center bg-emerald-50 text-emerald-600"><Receipt size={18} /></div>
        <div>
          <h2 className="font-semibold text-gray-900 text-base">VAT Total</h2>
          <p className="text-xs text-gray-400">VAT inside your sales, less refunds</p>
        </div>
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 sm:divide-x divide-gray-100">
        {([['Today', vat?.today], ['This Week', vat?.week], ['This Month', vat?.month]] as const).map(([label, v], i) => (
          <div key={label} className={i > 0 ? 'sm:pl-4' : ''}>
            <p className="text-sm text-gray-500">{label}</p>
            {/* Offline, the dashboard is made from this till's own sales, which don't give the shop's VAT. */}
            <p className="text-2xl font-bold text-gray-900">{v ? format(v.total) : '—'}</p>
            {v && <p className="text-xs text-gray-400 mt-0.5">{v.refunds > 0 ? `After ${format(v.refunds)} on refunds · ` : ''}{format(v.net_sales)} sales before VAT</p>}
          </div>
        ))}
      </div>
      {taxOff && vat?.month.total === 0 && <div className="mt-3"><TaxOffNote /></div>}
    </div>
  );
}
