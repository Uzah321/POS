import { useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { FileSpreadsheet, Loader2, PackagePlus, Plus, Search, Trash2, X } from 'lucide-react';
import toast from 'react-hot-toast';
import { inventoryApi, productsApi } from '../../api';
import { offlineMutate } from '../../lib/offlineMutation';
import { costInCurrency, useCurrencyStore } from '../../stores/currencyStore';
import { hasPart } from '../../lib/edition';
import DeliveryChoice from './DeliveryChoice';
import DeliveryDetails from './DeliveryDetails';
import { deliveryPayload, NO_DELIVERY } from '../../lib/delivery';

interface Line {
  product: { id: number; name: string; sku?: string | null; category?: { name?: string } | null; unit?: { abbreviation?: string; name?: string } | null };
  qty: string;
  /** In the currency being worked in; saved in USD. */
  cost: string;
}

/**
 * Add Stock: a delivery of one product or many. Each product is searched (or
 * scanned) into the list with how much came in — weights to any decimal —
 * and its cost; the lot is saved as one stock adjustment.
 */
export default function AddStockModal({ warehouseId, onClose, onImport }: {
  warehouseId: number;
  onClose: () => void;
  /** Opens the Excel import instead, for a long list. */
  onImport: () => void;
}) {
  const qc = useQueryClient();
  const { activeCurrency, toUsd } = useCurrencyStore();
  const costLabel = `Cost price (${activeCurrency?.symbol ?? '$'})`;
  const [lines, setLines] = useState<Line[]>([]);
  const [search, setSearch] = useState('');
  const [reason, setReason] = useState('');
  // Delivery or correction: which column of the Stock Movement report it goes in (Core's).
  const asksDelivery = hasPart('advanced_reports');
  const [delivery, setDelivery] = useState<boolean | null>(null);
  const [from, setFrom] = useState(NO_DELIVERY);
  const searchRef = useRef<HTMLInputElement>(null);
  const qtyRefs = useRef<Record<number, HTMLInputElement | null>>({});

  const { data: options = [], isFetching } = useQuery({
    queryKey: ['products-for-stock', search.trim()],
    queryFn: () => productsApi.list({ search: search.trim(), per_page: 10, is_active: 1, include_not_for_sale: 1 }).then((r) => (r.data?.data?.data ?? []) as Line['product'][]),
    enabled: search.trim().length >= 1,
    staleTime: 0,
  });

  const add = (p: Line['product'] & { cost_price?: number | string | null }) => {
    setSearch('');
    if (lines.some((l) => l.product.id === p.id)) {
      toast(`${p.name} is already in the list`);
      setTimeout(() => qtyRefs.current[p.id]?.focus(), 30);
      return;
    }
    setLines((ls) => [...ls, { product: p, qty: '', cost: p.cost_price != null && Number(p.cost_price) > 0 ? String(costInCurrency(p.cost_price, activeCurrency?.exchange_rate || 1)) : '' }]);
    // Straight to its quantity; Enter there goes back to the search for the next one.
    setTimeout(() => qtyRefs.current[p.id]?.focus(), 30);
  };

  const update = (id: number, k: 'qty' | 'cost', v: string) => setLines((ls) => ls.map((l) => (l.product.id === id ? { ...l, [k]: v } : l)));
  const remove = (id: number) => setLines((ls) => ls.filter((l) => l.product.id !== id));

  const save = useMutation({
    mutationFn: (payload: object) => offlineMutate(() => inventoryApi.adjust(payload), 'inventory', 'adjust', payload as Record<string, unknown>),
    onSuccess: (result) => {
      const n = lines.length;
      if (result.offline) toast.success(`Stock for ${n} product${n === 1 ? '' : 's'} saved offline — it will sync when the server is back`);
      else {
        toast.success(`Stock added for ${n} product${n === 1 ? '' : 's'}`);
        for (const key of ['inventory', 'inventory-low-count', 'inventory-out-count', 'pos-products', 'products']) qc.invalidateQueries({ queryKey: [key] });
      }
      onClose();
    },
    onError: (e: any) => toast.error(e?.response?.data?.message ?? 'The stock could not be saved', { duration: 6000 }),
  });

  const bad = lines.filter((l) => !(parseFloat(l.qty) > 0));
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (lines.length === 0) { toast.error('Add at least one product'); return; }
    if (bad.length > 0) {
      toast.error(`Enter how much came in for ${bad[0].product.name}`);
      qtyRefs.current[bad[0].product.id]?.focus();
      return;
    }
    if (asksDelivery && delivery === null) { toast.error('Say whether it’s a delivery or a correction'); return; }
    save.mutate({
      warehouse_id: warehouseId,
      type: 'in',
      ...(delivery !== null ? { delivery } : {}),
      ...(delivery ? deliveryPayload(from) : {}),
      reason: reason.trim() || (delivery === null ? 'Manual stock addition' : delivery ? 'Delivery' : 'Stock correction'),
      items: lines.map((l) => ({ product_id: l.product.id, quantity: parseFloat(l.qty), ...(l.cost !== '' ? { cost_price: toUsd(parseFloat(l.cost)) } : {}) })),
    });
  };

  // A scanner types the barcode and presses Enter: one match goes straight in.
  const onSearchKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    if (options.length === 1) add(options[0]);
  };

  const unit = (p: Line['product']) => p.unit?.abbreviation || p.unit?.name || '';
  const inputCls = 'w-full border border-gray-200 rounded-md px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-green-500';

  return (
    <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="bg-white rounded-lg shadow-2xl w-full max-w-2xl max-h-[92vh] flex flex-col">
        <div className="flex items-center justify-between p-5 border-b border-gray-100 flex-shrink-0">
          <div className="flex items-center gap-2">
            <PackagePlus size={20} className="text-green-600" />
            <h2 className="text-lg font-bold text-gray-900">Add Stock</h2>
          </div>
          <button type="button" onClick={onClose} className="text-gray-400 hover:text-gray-600 transition-colors" aria-label="Close"><X size={20} /></button>
        </div>

        <form onSubmit={submit} className="flex-1 flex flex-col min-h-0">
          <div className="flex-1 overflow-y-auto p-5 space-y-4">
            <div>
              <label className="block text-sm font-semibold text-gray-700 mb-1.5">{lines.length ? 'Add another product' : 'Product *'}</label>
              <div className="relative">
                <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
                <input ref={searchRef} autoFocus value={search} onChange={(e) => setSearch(e.target.value)} onKeyDown={onSearchKey}
                  placeholder="Search by name or SKU, or scan a barcode…" className={`${inputCls} pl-9`} />
                {isFetching && <Loader2 size={14} className="absolute right-3 top-1/2 -translate-y-1/2 animate-spin text-gray-400" />}
                {search.trim().length >= 1 && options.length > 0 && (
                  <div className="absolute top-full left-0 right-0 bg-white border border-gray-200 rounded-md shadow-xl z-10 mt-1 overflow-hidden max-h-56 overflow-y-auto">
                    {options.map((p) => {
                      const listed = lines.some((l) => l.product.id === p.id);
                      return (
                        <button type="button" key={p.id} onClick={() => add(p)}
                          className="w-full text-left px-3 py-2.5 hover:bg-green-50 text-sm border-b border-gray-50 last:border-0 transition-colors flex items-center justify-between gap-2">
                          <span>
                            <span className="block font-medium text-gray-900">{p.name}</span>
                            <span className="block text-xs text-gray-400">{[p.sku, p.category?.name].filter(Boolean).join(' · ')}</span>
                          </span>
                          {listed ? <span className="text-xs text-green-700 font-semibold">In the list</span> : <Plus size={15} className="text-green-600" />}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>

            {lines.length > 0 && (
              <div className="border border-gray-200 rounded-md divide-y divide-gray-100">
                <div className="hidden sm:grid grid-cols-[1fr_8rem_8rem_2rem] gap-2 px-3 py-2 bg-gray-50 text-[11px] font-semibold text-gray-500 uppercase tracking-wide">
                  <span>Product</span><span>Quantity *</span><span>{costLabel}</span><span />
                </div>
                {lines.map((l) => (
                  <div key={l.product.id} className="grid grid-cols-2 sm:grid-cols-[1fr_8rem_8rem_2rem] gap-2 px-3 py-2.5 items-center">
                    <div className="col-span-2 sm:col-span-1 min-w-0 flex items-center gap-2">
                      <div className="min-w-0 flex-1">
                        <p className="text-sm font-medium text-gray-900 truncate">{l.product.name}</p>
                        <p className="text-xs text-gray-400 truncate">{[l.product.sku, l.product.category?.name].filter(Boolean).join(' · ')}</p>
                      </div>
                      <button type="button" onClick={() => remove(l.product.id)} aria-label={`Remove ${l.product.name}`}
                        className="sm:hidden w-8 h-8 flex-shrink-0 flex items-center justify-center rounded-md text-gray-400 hover:text-red-600 hover:bg-red-50">
                        <Trash2 size={15} />
                      </button>
                    </div>
                    <label className="block">
                      <span className="sm:hidden block text-[11px] text-gray-500 mb-0.5">Quantity *</span>
                      <span className="relative block">
                        <input ref={(el) => { qtyRefs.current[l.product.id] = el; }} type="number" min="0" step="any" inputMode="decimal"
                          value={l.qty} onChange={(e) => update(l.product.id, 'qty', e.target.value)}
                          onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); searchRef.current?.focus(); } }}
                          placeholder="0" aria-label={`Quantity of ${l.product.name}`}
                          className={`${inputCls} ${unit(l.product) ? 'pr-9' : ''} ${l.qty !== '' && !(parseFloat(l.qty) > 0) ? 'border-red-300' : ''}`} />
                        {unit(l.product) && <span className="absolute right-3 top-1/2 -translate-y-1/2 text-xs text-gray-400">{unit(l.product)}</span>}
                      </span>
                    </label>
                    <label className="block">
                      <span className="sm:hidden block text-[11px] text-gray-500 mb-0.5">{costLabel}</span>
                      <input type="number" min="0" step="any" inputMode="decimal" value={l.cost} onChange={(e) => update(l.product.id, 'cost', e.target.value)}
                        placeholder="0.00" aria-label={`Cost price of ${l.product.name}`} className={inputCls} />
                    </label>
                    <button type="button" onClick={() => remove(l.product.id)} aria-label={`Remove ${l.product.name}`}
                      className="hidden sm:flex w-8 h-8 items-center justify-center rounded-md text-gray-400 hover:text-red-600 hover:bg-red-50">
                      <Trash2 size={15} />
                    </button>
                  </div>
                ))}
              </div>
            )}

            {asksDelivery && <DeliveryChoice value={delivery} onChange={setDelivery} />}
            {delivery && <DeliveryDetails value={from} onChange={setFrom} />}

            <div>
              <label className="block text-sm font-semibold text-gray-700 mb-1.5">Reason (optional)</label>
              <input type="text" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. Opening stock, Found in the back..." className={inputCls} />
            </div>

            <button type="button" onClick={onImport} className="text-xs font-semibold text-blue-600 hover:underline inline-flex items-center gap-1">
              <FileSpreadsheet size={13} /> A long list? Import it from Excel instead
            </button>
          </div>

          <div className="flex gap-3 p-5 border-t border-gray-100 flex-shrink-0">
            <button type="button" onClick={onClose} className="flex-1 border border-gray-200 text-gray-700 font-semibold py-2.5 rounded-md text-sm hover:bg-gray-50 transition-colors">
              Cancel
            </button>
            <button type="submit" disabled={lines.length === 0 || save.isPending}
              className="flex-1 bg-green-600 hover:bg-green-700 text-white font-semibold py-2.5 rounded-md text-sm transition-colors flex items-center justify-center gap-2 disabled:opacity-50 disabled:cursor-not-allowed">
              {save.isPending ? <Loader2 size={15} className="animate-spin" /> : <Plus size={15} />}
              {lines.length > 1 ? `Add Stock (${lines.length} products)` : 'Add Stock'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
