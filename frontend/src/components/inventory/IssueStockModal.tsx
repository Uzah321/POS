import { useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Loader2, PackageOpen, Plus, Search, Trash2, X } from 'lucide-react';
import toast from 'react-hot-toast';
import { ingredientsApi, inventoryApi, productsApi, warehousesApi } from '../../api';

/** A product or an ingredient to hand out. */
export interface IssueItem {
  kind: 'product' | 'ingredient';
  id: number;
  name: string;
  sku?: string | null;
  unit?: string | null;
  /** How many there are, in every warehouse. */
  inStock?: number;
}

interface Found {
  id: number;
  name: string;
  sku?: string | null;
  total_stock?: number | string | null;
  stock_unit?: string | null;
  made_to_order?: boolean;
  track_stock?: boolean;
  unit?: { abbreviation?: string } | null;
}

const asItem = (kind: IssueItem['kind'], p: Found): IssueItem => ({
  kind, id: p.id, name: p.name, sku: p.sku, unit: p.unit?.abbreviation || p.stock_unit, inStock: Number(p.total_stock ?? 0),
});
const keyOf = (i: IssueItem) => `${i.kind}-${i.id}`;

/**
 * Issue Stock: hands products and ingredients to a person or department to
 * use, and takes them off stock — bleach to the cleaner, flour to the
 * kitchen. Who took what is listed under the stock reports.
 */
export default function IssueStockModal({ first, onClose }: {
  /** Already in the list when it opens (from that item's row). */
  first?: IssueItem;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const [lines, setLines] = useState<{ item: IssueItem; qty: string }[]>(first ? [{ item: first, qty: '' }] : []);
  const [issuedTo, setIssuedTo] = useState('');
  const [reason, setReason] = useState('');
  const [search, setSearch] = useState('');
  const [chosenWarehouse, setChosenWarehouse] = useState('');
  const searchRef = useRef<HTMLInputElement>(null);
  const qtyRefs = useRef<Record<string, HTMLInputElement | null>>({});

  const { data: warehouses = [] } = useQuery({
    queryKey: ['warehouses'],
    queryFn: () => warehousesApi.list().then((r) => (r.data?.data ?? []) as { id: number; name: string; is_default?: boolean; branch?: { name?: string } | null }[]),
    staleTime: 60000,
  });
  const warehouseId = chosenWarehouse || String((warehouses.find((w) => w.is_default) ?? warehouses[0])?.id ?? '');

  const { data: people = [] } = useQuery({
    queryKey: ['issue-options'],
    queryFn: () => inventoryApi.issueOptions().then((r) => (r.data?.data?.issued_to ?? []) as string[]),
    staleTime: 0,
  });

  const term = search.trim();
  const { data: options = [], isFetching } = useQuery({
    queryKey: ['stock-to-issue', term],
    queryFn: async () => {
      const [products, ingredients] = await Promise.all([
        productsApi.list({ search: term, per_page: 10, is_active: 1, include_not_for_sale: 1 }),
        ingredientsApi.list({ search: term, per_page: 10, is_active: 1 }),
      ]);
      return [
        ...((products.data?.data?.data ?? []) as Found[]).filter((p) => !p.made_to_order && p.track_stock !== false).map((p) => asItem('product', p)),
        ...((ingredients.data?.data?.data ?? []) as Found[]).map((p) => asItem('ingredient', p)),
      ];
    },
    enabled: term.length >= 1,
    staleTime: 0,
  });

  const focusQty = (key: string) => setTimeout(() => qtyRefs.current[key]?.focus(), 30);
  const add = (item: IssueItem) => {
    setSearch('');
    if (lines.some((l) => keyOf(l.item) === keyOf(item))) toast(`${item.name} is already in the list`);
    else setLines((ls) => [...ls, { item, qty: '' }]);
    focusQty(keyOf(item));
  };
  const remove = (key: string) => setLines((ls) => ls.filter((l) => keyOf(l.item) !== key));

  const save = useMutation({
    mutationFn: () => inventoryApi.issue({
      warehouse_id: Number(warehouseId),
      issued_to: issuedTo.trim(),
      reason: reason.trim() || undefined,
      items: lines.map((l) => ({ [l.item.kind === 'product' ? 'product_id' : 'ingredient_id']: l.item.id, quantity: parseFloat(l.qty) })),
    }),
    onSuccess: () => {
      toast.success(`Issued to ${issuedTo.trim()} — stock updated`);
      for (const key of ['inventory', 'inventory-low-count', 'inventory-out-count', 'products', 'pos-products', 'ingredients', 'ingredients-out-count', 'ingredient-stock-history', 'stock-adjustments', 'stock-report', 'stock-issues', 'issue-options']) {
        qc.invalidateQueries({ queryKey: [key] });
      }
      onClose();
    },
    onError: (e: { response?: { data?: { message?: string } } }) =>
      toast.error(e.response?.data?.message ?? 'The server didn’t answer, so nothing was issued. Try again when you’re online.', { duration: 8000 }),
  });

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!warehouseId) { toast.error('Choose the warehouse it comes from'); return; }
    if (!lines.length) { toast.error('Add at least one item'); searchRef.current?.focus(); return; }
    const bad = lines.find((l) => !(parseFloat(l.qty) > 0));
    if (bad) { toast.error(`Enter how much ${bad.item.name} was taken`); focusQty(keyOf(bad.item)); return; }
    if (!issuedTo.trim()) { toast.error('Say who is taking it'); return; }
    save.mutate();
  };

  // A scanner types the barcode and presses Enter: one match goes straight in.
  const onSearchKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    if (options.length === 1) add(options[0]);
  };

  const inputCls = 'w-full border border-gray-200 rounded-md px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500';
  const labelCls = 'block text-sm font-semibold text-gray-700 mb-1.5';

  return (
    <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="bg-white rounded-lg shadow-2xl w-full max-w-2xl max-h-[92vh] flex flex-col" role="dialog" aria-label="Issue Stock">
        <div className="flex items-center justify-between p-5 border-b border-gray-100 flex-shrink-0">
          <div>
            <h2 className="text-lg font-bold text-gray-900 flex items-center gap-2"><PackageOpen size={20} className="text-indigo-600" /> Issue Stock</h2>
            <p className="text-xs text-gray-400 mt-0.5">Hand stock to a person or department to use. It comes off stock and shows as Issued on the stock reports.</p>
          </div>
          <button type="button" onClick={onClose} className="text-gray-400 hover:text-gray-600 transition-colors" aria-label="Close"><X size={20} /></button>
        </div>

        <form onSubmit={submit} className="flex-1 flex flex-col min-h-0">
          <div className="flex-1 overflow-y-auto p-5 space-y-4">
            <div>
              <label className={labelCls} htmlFor="issue-search">{lines.length ? 'Add another item' : 'Item *'}</label>
              <div className="relative">
                <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
                <input id="issue-search" ref={searchRef} autoFocus={!first} value={search} onChange={(e) => setSearch(e.target.value)} onKeyDown={onSearchKey}
                  placeholder="Search products and ingredients, or scan a barcode…" className={`${inputCls} pl-9`} />
                {isFetching && <Loader2 size={14} className="absolute right-3 top-1/2 -translate-y-1/2 animate-spin text-gray-400" />}
                {term.length >= 1 && options.length > 0 && (
                  <div className="absolute top-full left-0 right-0 bg-white border border-gray-200 rounded-md shadow-xl z-10 mt-1 max-h-56 overflow-y-auto">
                    {options.map((o) => (
                      <button type="button" key={keyOf(o)} onClick={() => add(o)}
                        className="w-full text-left px-3 py-2.5 hover:bg-indigo-50 text-sm border-b border-gray-50 last:border-0 transition-colors flex items-center justify-between gap-2">
                        <span>
                          <span className="block font-medium text-gray-900">{o.name}</span>
                          <span className="block text-xs text-gray-400">{[o.kind === 'ingredient' ? 'Ingredient' : o.sku, `${o.inStock ?? 0}${o.unit ? ` ${o.unit}` : ''} in stock`].filter(Boolean).join(' · ')}</span>
                        </span>
                        <Plus size={15} className="text-indigo-600" />
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </div>

            {lines.length > 0 && (
              <div className="border border-gray-200 rounded-md divide-y divide-gray-100">
                {lines.map(({ item, qty }, i) => {
                  const key = keyOf(item);
                  return (
                    <div key={key} className="flex items-center gap-3 px-3 py-2.5">
                      <div className="min-w-0 flex-1">
                        <p className="text-sm font-medium text-gray-900 truncate">{item.name}</p>
                        <p className="text-xs text-gray-400">{item.inStock ?? 0}{item.unit ? ` ${item.unit}` : ''} in stock</p>
                      </div>
                      <span className="relative block w-32 flex-shrink-0">
                        <input ref={(el) => { qtyRefs.current[key] = el; }} type="number" min="0" step="any" inputMode="decimal" autoFocus={!!first && i === 0}
                          value={qty} onChange={(e) => setLines((ls) => ls.map((l) => (keyOf(l.item) === key ? { ...l, qty: e.target.value } : l)))}
                          onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); searchRef.current?.focus(); } }}
                          placeholder="Quantity" aria-label={`Quantity of ${item.name}`}
                          className={`${inputCls} ${item.unit ? 'pr-10' : ''} ${qty !== '' && !(parseFloat(qty) > 0) ? 'border-red-300' : ''}`} />
                        {item.unit && <span className="absolute right-3 top-1/2 -translate-y-1/2 text-xs text-gray-400">{item.unit}</span>}
                      </span>
                      <button type="button" onClick={() => remove(key)} aria-label={`Remove ${item.name}`}
                        className="w-8 h-8 flex-shrink-0 flex items-center justify-center rounded-md text-gray-400 hover:text-red-600 hover:bg-red-50">
                        <Trash2 size={15} />
                      </button>
                    </div>
                  );
                })}
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className={labelCls} htmlFor="issue-to">Issued to *</label>
                <input id="issue-to" list="issue-to-names" value={issuedTo} onChange={(e) => setIssuedTo(e.target.value)} maxLength={120} autoComplete="off"
                  placeholder="Person or department" className={inputCls} />
                <datalist id="issue-to-names">{people.map((name) => <option key={name} value={name} />)}</datalist>
              </div>
              <div>
                <label className={labelCls} htmlFor="issue-reason">What for? <span className="text-gray-400 font-medium">optional</span></label>
                <input id="issue-reason" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} placeholder="e.g. Cleaning the dining area" className={inputCls} />
              </div>
            </div>

            {warehouses.length > 1 && (
              <div>
                <label className={labelCls} htmlFor="issue-from">From warehouse *</label>
                <select id="issue-from" value={warehouseId} onChange={(e) => setChosenWarehouse(e.target.value)} className={inputCls}>
                  {warehouses.map((w) => <option key={w.id} value={w.id}>{w.name}{w.branch?.name ? ` (${w.branch.name})` : ''}</option>)}
                </select>
              </div>
            )}
          </div>

          <div className="flex gap-3 p-5 border-t border-gray-100 flex-shrink-0">
            <button type="button" onClick={onClose} className="flex-1 border border-gray-200 text-gray-700 font-semibold py-2.5 rounded-md text-sm hover:bg-gray-50 transition-colors">Cancel</button>
            <button type="submit" disabled={!lines.length || save.isPending}
              className="flex-1 bg-indigo-600 hover:bg-indigo-700 text-white font-semibold py-2.5 rounded-md text-sm transition-colors flex items-center justify-center gap-2 disabled:opacity-50 disabled:cursor-not-allowed">
              {save.isPending ? <Loader2 size={15} className="animate-spin" /> : <PackageOpen size={15} />}
              {lines.length > 1 ? `Issue Stock (${lines.length} items)` : 'Issue Stock'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
