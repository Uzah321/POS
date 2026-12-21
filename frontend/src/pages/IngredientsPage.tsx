import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient, keepPreviousData } from '@tanstack/react-query';
import { ingredientsApi, unitsApi, suppliersApi, warehousesApi } from '../api';
import { Plus, Search, Edit, Wheat, X, Loader2, Trash2, Store, ListOrdered, PackageX, PackagePlus, PackageMinus, PackageOpen, History, BarChart2 } from 'lucide-react';
import Pagination from '../components/ui/Pagination';
import RowActionsMenu from '../components/ui/RowActionsMenu';
import { useForm, useWatch } from 'react-hook-form';
import { z } from 'zod';
import { zodResolver } from '@hookform/resolvers/zod';
import toast from 'react-hot-toast';
import { offlineMutate } from '../lib/offlineMutation';
import { useCurrencyStore } from '../stores/currencyStore';
import { useAuthStore } from '../stores/authStore';
import DeliveryChoice from '../components/inventory/DeliveryChoice';
import DeliveryDetails from '../components/inventory/DeliveryDetails';
import { deliveryPayload, NO_DELIVERY } from '../lib/delivery';
import IssueStockModal, { type IssueItem } from '../components/inventory/IssueStockModal';

// A saved ingredient's empty SKU/barcode/stock unit come back as null —
// accept it, or editing one fails on a field that isn't even shown in error.
const optionalText = z.string().nullish();
const schema = z.object({
  name: z.string().trim().min(1, 'Required'),
  sku: optionalText,
  barcode: optionalText,
  unit_id: z.preprocess((v) => (v === '' || v === null ? undefined : v), z.coerce.number().positive().optional()),
  conversion_number: z.preprocess((v) => (v === '' || v === null ? undefined : v), z.coerce.number().min(0).optional()),
  stock_unit: optionalText,
  cost_price: z.coerce.number().min(0, 'Cannot be negative').default(0),
  is_active: z.coerce.boolean().default(true),
  initial_quantity: z.coerce.number().min(0, 'Cannot be negative').default(0),
});
type FormData = z.infer<typeof schema>;

const FIELD_LABELS: Record<string, string> = {
  name: 'Ingredient Name', sku: 'SKU', barcode: 'Barcode', unit_id: 'UOM', conversion_number: 'Conversion Number',
  stock_unit: 'Stock Unit', cost_price: 'Cost Price', is_active: 'Is Active', initial_quantity: 'Opening Stock',
};

/** The first field-level message from a Laravel 422, else its message. */
function apiErrorMessage(e: any, fallback: string): string {
  const errors = e?.response?.data?.errors;
  const first = errors ? Object.values(errors)[0] : null;
  if (Array.isArray(first) && first.length) return String(first[0]);
  return e?.response?.data?.message || (e?.request && !e?.response ? 'Cannot reach the server — check the connection and try again' : fallback);
}

const field = 'border border-gray-200 rounded-md px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 w-full mt-1 bg-gray-50 focus:bg-white transition-colors';

function GeneralTab({ ingredient, onSaved }: { ingredient?: any; onSaved: (saved: any) => void }) {
  const qc = useQueryClient();
  const { activeCurrency, toUsd } = useCurrencyStore();
  const rate = activeCurrency?.exchange_rate || 1;
  const { data: units } = useQuery({ queryKey: ['units'], queryFn: () => unitsApi.list().then(r => r.data?.data || []) });
  const [addingUnit, setAddingUnit] = useState(false);
  const [newUnit, setNewUnit] = useState({ name: '', abbreviation: '' });

  const { register, handleSubmit, setValue, control, formState: { errors, isSubmitting } } = useForm<FormData>({
    resolver: zodResolver(schema) as any,
    // Listed field by field: spreading the saved ingredient carried its nulls
    // (and its unit, stock totals…) into the form.
    defaultValues: ingredient ? {
      name: ingredient.name ?? '',
      sku: ingredient.sku ?? '',
      barcode: ingredient.barcode ?? '',
      unit_id: ingredient.unit_id ?? undefined,
      conversion_number: ingredient.conversion_number != null ? Number(ingredient.conversion_number) : undefined,
      stock_unit: ingredient.stock_unit ?? '',
      // Costs are stored in USD and entered in the currency on screen, as on Products
      cost_price: Number((Number(ingredient.cost_price || 0) * rate).toFixed(6)),
      is_active: ingredient.is_active ?? true,
      initial_quantity: 0,
    } : {
      cost_price: 0,
      is_active: true,
      initial_quantity: 0,
    },
  });
  const unitId = useWatch({ control, name: 'unit_id' });
  const unitAbbr = (units as any[] | undefined)?.find((u: any) => String(u.id) === String(unitId ?? ''))?.abbreviation;

  const mutation = useMutation({
    mutationFn: (data: FormData) => {
      const payload = { ...data, cost_price: toUsd(data.cost_price ?? 0) };
      return ingredient ? ingredientsApi.update(ingredient.id, payload) : ingredientsApi.create(payload);
    },
    onSuccess: (res) => {
      const saved = res.data?.data ?? res.data;
      toast.success(ingredient ? 'Ingredient updated' : `Ingredient "${saved?.name}" created`);
      qc.invalidateQueries({ queryKey: ['ingredients'] });
      qc.invalidateQueries({ queryKey: ['ingredients-out-count'] });
      qc.invalidateQueries({ queryKey: ['all-ingredients-dropdown'] });
      qc.invalidateQueries({ queryKey: ['ingredient-search'] });
      // A new ingredient's opening stock can be exactly what a made-to-order
      // product's recipe was waiting on — refresh its derived availability too.
      qc.invalidateQueries({ queryKey: ['products'] });
      qc.invalidateQueries({ queryKey: ['pos-products'] });
      onSaved(saved);
    },
    onError: (e: any) => toast.error(apiErrorMessage(e, 'Error saving ingredient')),
  });

  // A field that fails here without a message of its own would otherwise leave
  // the button doing nothing at all.
  const onInvalid = (errs: Record<string, any>) => {
    const [name, err] = Object.entries(errs)[0] ?? [];
    if (name) toast.error(`${FIELD_LABELS[name] ?? name}: ${err?.message || 'invalid value'}`);
  };

  const createUnitMutation = useMutation({
    mutationFn: () => unitsApi.create({ name: newUnit.name.trim(), abbreviation: newUnit.abbreviation.trim() }),
    onSuccess: (res) => {
      const created = res.data?.data;
      qc.invalidateQueries({ queryKey: ['units'] });
      if (created?.id) setValue('unit_id' as any, created.id);
      setNewUnit({ name: '', abbreviation: '' });
      setAddingUnit(false);
      toast.success(`Unit "${created?.name}" created`);
    },
    onError: (e: any) => toast.error(e.response?.data?.message || 'Failed to create unit'),
  });

  return (
    <form onSubmit={handleSubmit((d) => mutation.mutate(d), onInvalid)} className="p-6 space-y-4">
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div className="sm:col-span-2">
          <label className="text-sm font-semibold text-gray-700">Ingredient Name *</label>
          <input {...register('name')} className={field} autoFocus={!ingredient} />
          {errors.name && <p className="text-red-500 text-xs mt-1">{errors.name.message || 'Required'}</p>}
        </div>
        <div>
          <label className="text-sm font-semibold text-gray-700">Barcode <span className="text-gray-400 font-medium">optional</span></label>
          <input {...register('barcode')} className={field} />
        </div>
        <div>
          <label className="text-sm font-semibold text-gray-700">SKU <span className="text-gray-400 font-medium">optional</span></label>
          <input {...register('sku')} className={field} />
        </div>
        <div>
          <div className="flex items-center justify-between">
            <label className="text-sm font-semibold text-gray-700">UOM <span className="text-gray-400 font-medium">optional</span></label>
            {!addingUnit && (
              <button type="button" onClick={() => setAddingUnit(true)}
                className="text-xs text-blue-600 hover:text-blue-700 font-medium flex items-center gap-0.5">
                <Plus size={12} /> New
              </button>
            )}
          </div>
          {addingUnit ? (
            <div className="flex gap-1.5 mt-1">
              <input
                autoFocus
                value={newUnit.name}
                onChange={e => setNewUnit(u => ({ ...u, name: e.target.value }))}
                onKeyDown={e => { if (e.key === 'Escape') { setAddingUnit(false); setNewUnit({ name: '', abbreviation: '' }); } }}
                placeholder="Name (e.g. Gram)"
                className="border border-gray-200 rounded-md px-2 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 flex-1 bg-gray-50 focus:bg-white min-w-0"
              />
              <input
                value={newUnit.abbreviation}
                onChange={e => setNewUnit(u => ({ ...u, abbreviation: e.target.value }))}
                onKeyDown={e => {
                  if (e.key === 'Enter' && newUnit.name.trim() && newUnit.abbreviation.trim()) { e.preventDefault(); createUnitMutation.mutate(); }
                  if (e.key === 'Escape') { setAddingUnit(false); setNewUnit({ name: '', abbreviation: '' }); }
                }}
                placeholder="g"
                className="border border-gray-200 rounded-md px-2 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 w-16 bg-gray-50 focus:bg-white"
              />
              <button type="button" disabled={!newUnit.name.trim() || !newUnit.abbreviation.trim() || createUnitMutation.isPending}
                onClick={() => createUnitMutation.mutate()}
                className="px-3 py-2 bg-blue-600 text-white rounded-md text-sm font-medium hover:bg-blue-700 disabled:opacity-50 flex-shrink-0">
                {createUnitMutation.isPending ? <Loader2 size={14} className="animate-spin" /> : 'Add'}
              </button>
              <button type="button" onClick={() => { setAddingUnit(false); setNewUnit({ name: '', abbreviation: '' }); }}
                className="px-2 py-2 border border-gray-200 rounded-md text-gray-500 hover:bg-gray-50 flex-shrink-0">
                <X size={14} />
              </button>
            </div>
          ) : (
            <select {...register('unit_id')} className={field}>
              <option value="">No unit</option>
              {(units as any[])?.map((u: any) => <option key={u.id} value={u.id}>{u.name} ({u.abbreviation})</option>)}
            </select>
          )}
        </div>
        <div>
          <label className="text-sm font-semibold text-gray-700">Conversion Number <span className="text-gray-400 font-medium">optional</span></label>
          <input type="number" step="any" min="0" {...register('conversion_number')} className={field} />
        </div>
        <div>
          <label className="text-sm font-semibold text-gray-700">Stock Unit <span className="text-gray-400 font-medium">optional</span></label>
          <input {...register('stock_unit')} placeholder="eg: pack, box" className={field} />
        </div>
        <div>
          {/* step="any": a cost per gram (0.0012) or opening stock of 2.5 kg was
              refused by the browser before it was ever sent */}
          <label className="text-sm font-semibold text-gray-700">
            Cost Price {unitAbbr ? `per ${unitAbbr} ` : ''}<span className="text-gray-400 font-medium">optional, {activeCurrency?.code || 'USD'}</span>
          </label>
          <input type="number" step="any" min="0" {...register('cost_price')} className={field} />
          {errors.cost_price && <p className="text-red-500 text-xs mt-1">{errors.cost_price.message}</p>}
        </div>
        {!ingredient && (
          <div>
            <label className="text-sm font-semibold text-gray-700">Opening Stock {unitAbbr ? `(${unitAbbr})` : ''}</label>
            <input type="number" step="any" min="0" {...register('initial_quantity')} className={field} placeholder="0" />
            <p className="text-xs text-gray-400 mt-1">Added to this branch's warehouse</p>
            {errors.initial_quantity && <p className="text-red-500 text-xs mt-1">{errors.initial_quantity.message}</p>}
          </div>
        )}
        <div className="sm:col-span-2">
          <label className="flex items-center gap-2 text-sm font-medium text-gray-700 select-none">
            <input type="checkbox" {...register('is_active')} className="w-4 h-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500" />
            Is Active
          </label>
        </div>
      </div>
      <div className="flex gap-3 pt-2">
        <button type="submit" disabled={isSubmitting || mutation.isPending} className="flex-1 bg-blue-600 hover:bg-blue-700 text-white font-semibold py-2.5 rounded-md text-sm flex items-center justify-center gap-2 disabled:opacity-60">
          {mutation.isPending && <Loader2 size={14} className="animate-spin" />}
          {ingredient ? 'Save' : 'Create Ingredient'}
        </button>
      </div>
    </form>
  );
}

function VendorsTab({ ingredientId }: { ingredientId: number }) {
  const [rows, setRows] = useState<Array<{ supplier_id: string; vendor_sku: string; vendor_cost: string }>>([]);
  const [loaded, setLoaded] = useState(false);

  const { data: suppliers } = useQuery({ queryKey: ['suppliers-all'], queryFn: () => suppliersApi.list({ per_page: 500 }).then(r => r.data?.data?.data ?? r.data?.data ?? []) });

  useQuery({
    queryKey: ['ingredient-vendors', ingredientId],
    queryFn: async () => {
      const list = await ingredientsApi.vendors(ingredientId).then(r => r.data?.data ?? []);
      setRows(list.map((v: any) => ({ supplier_id: String(v.supplier_id), vendor_sku: v.vendor_sku ?? '', vendor_cost: v.vendor_cost != null ? String(v.vendor_cost) : '' })));
      setLoaded(true);
      return list;
    },
  });

  const mutation = useMutation({
    mutationFn: () => ingredientsApi.syncVendors(ingredientId, rows.filter(r => r.supplier_id).map(r => ({
      supplier_id: Number(r.supplier_id),
      vendor_sku: r.vendor_sku || undefined,
      vendor_cost: r.vendor_cost ? parseFloat(r.vendor_cost) : undefined,
    }))),
    onSuccess: () => toast.success('Vendors updated'),
    onError: (e: any) => toast.error(e.response?.data?.message || 'Error saving vendors'),
  });

  if (!loaded) return <div className="p-6 flex justify-center"><Loader2 size={20} className="animate-spin text-gray-400" /></div>;

  return (
    <div className="p-6 space-y-3">
      {rows.map((row, idx) => (
        <div key={idx} className="flex items-center gap-2 bg-gray-50 rounded-md px-3 py-2">
          <select
            value={row.supplier_id}
            onChange={e => setRows(rs => rs.map((r, i) => i === idx ? { ...r, supplier_id: e.target.value } : r))}
            className="flex-1 text-sm border-0 bg-transparent focus:outline-none text-gray-700 font-medium"
          >
            <option value="">Select supplier...</option>
            {(suppliers as any[])?.map((s: any) => <option key={s.id} value={s.id}>{s.company_name || s.name}</option>)}
          </select>
          <input
            value={row.vendor_sku}
            onChange={e => setRows(rs => rs.map((r, i) => i === idx ? { ...r, vendor_sku: e.target.value } : r))}
            placeholder="Vendor SKU"
            className="w-32 text-sm bg-white border border-gray-200 rounded px-2 py-1.5 focus:outline-none focus:ring-1 focus:ring-blue-500"
          />
          <input
            type="number" step="any" min="0"
            value={row.vendor_cost}
            onChange={e => setRows(rs => rs.map((r, i) => i === idx ? { ...r, vendor_cost: e.target.value } : r))}
            placeholder="Cost"
            className="w-24 text-sm bg-white border border-gray-200 rounded px-2 py-1.5 focus:outline-none focus:ring-1 focus:ring-blue-500"
          />
          <button type="button" onClick={() => setRows(rs => rs.filter((_, i) => i !== idx))} className="w-8 h-8 flex items-center justify-center text-red-400 hover:text-red-600">
            <X size={14} />
          </button>
        </div>
      ))}
      <button
        type="button"
        onClick={() => setRows(rs => [...rs, { supplier_id: '', vendor_sku: '', vendor_cost: '' }])}
        className="w-full py-2 border-2 border-dashed border-gray-200 rounded-md text-xs text-gray-400 hover:border-blue-300 hover:text-blue-500 transition-colors flex items-center justify-center gap-2"
      >
        <Plus size={14} /> Add vendor
      </button>
      <button
        type="button"
        onClick={() => mutation.mutate()}
        disabled={mutation.isPending}
        className="w-full bg-blue-600 hover:bg-blue-700 text-white font-semibold py-2.5 rounded-md text-sm flex items-center justify-center gap-2 disabled:opacity-60"
      >
        {mutation.isPending && <Loader2 size={14} className="animate-spin" />}
        Save Vendors
      </button>
    </div>
  );
}

function OrderingTab({ ingredientId }: { ingredientId: number }) {
  const [rows, setRows] = useState<Array<{ branch_id: number; branch_name: string; recommended_quantity: string; minimum_quantity: string; quantity: number }>>([]);
  const [loaded, setLoaded] = useState(false);

  useQuery({
    queryKey: ['ingredient-ordering', ingredientId],
    queryFn: async () => {
      const data = await ingredientsApi.ordering(ingredientId).then(r => r.data?.data);
      setRows((data?.rows ?? []).map((r: any) => ({
        branch_id: r.branch_id, branch_name: r.branch_name,
        recommended_quantity: String(r.recommended_quantity ?? 0),
        minimum_quantity: String(r.minimum_quantity ?? 0),
        quantity: r.quantity ?? 0,
      })));
      setLoaded(true);
      return data;
    },
  });

  const totalQuantity = rows.reduce((s, r) => s + (r.quantity || 0), 0);
  const totalRecommended = rows.reduce((s, r) => s + (parseInt(r.recommended_quantity, 10) || 0), 0);
  const totalMinimum = rows.reduce((s, r) => s + (parseInt(r.minimum_quantity, 10) || 0), 0);

  const mutation = useMutation({
    mutationFn: () => ingredientsApi.syncOrdering(ingredientId, rows.map(r => ({
      branch_id: r.branch_id,
      recommended_quantity: parseInt(r.recommended_quantity, 10) || 0,
      minimum_quantity: parseInt(r.minimum_quantity, 10) || 0,
    }))),
    onSuccess: () => toast.success('Ordering settings updated'),
    onError: (e: any) => toast.error(e.response?.data?.message || 'Error saving ordering settings'),
  });

  if (!loaded) return <div className="p-6 flex justify-center"><Loader2 size={20} className="animate-spin text-gray-400" /></div>;

  return (
    <div className="p-6 space-y-4">
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <div>
          <label className="text-xs font-semibold text-gray-500 uppercase">Recommended Quantity</label>
          <div className={`${field} bg-gray-100`}>{totalRecommended}</div>
        </div>
        <div>
          <label className="text-xs font-semibold text-gray-500 uppercase">Minimum Quantity</label>
          <div className={`${field} bg-gray-100`}>{totalMinimum}</div>
        </div>
        <div>
          <label className="text-xs font-semibold text-gray-500 uppercase">Total Quantity</label>
          <div className={`${field} bg-gray-100`}>{totalQuantity}</div>
        </div>
      </div>

      <div className="border border-gray-200 rounded-lg overflow-x-auto">
        <table className="w-full min-w-[640px] text-sm">
          <thead className="bg-gray-50 text-xs font-semibold text-gray-500 uppercase">
            <tr>
              <th className="text-left px-3 py-2">Store</th>
              <th className="text-left px-3 py-2">Recommended Quantity</th>
              <th className="text-left px-3 py-2">Minimum Quantity</th>
              <th className="text-left px-3 py-2">Quantity</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row, idx) => (
              <tr key={row.branch_id} className="border-t border-gray-100">
                <td className="px-3 py-2 font-medium text-gray-700">{row.branch_name}</td>
                <td className="px-3 py-2">
                  <input
                    type="number" min="0"
                    value={row.recommended_quantity}
                    onChange={e => setRows(rs => rs.map((r, i) => i === idx ? { ...r, recommended_quantity: e.target.value } : r))}
                    className="w-24 border border-gray-200 rounded px-2 py-1 focus:outline-none focus:ring-1 focus:ring-blue-500"
                  />
                </td>
                <td className="px-3 py-2">
                  <input
                    type="number" min="0"
                    value={row.minimum_quantity}
                    onChange={e => setRows(rs => rs.map((r, i) => i === idx ? { ...r, minimum_quantity: e.target.value } : r))}
                    className="w-24 border border-gray-200 rounded px-2 py-1 focus:outline-none focus:ring-1 focus:ring-blue-500"
                  />
                </td>
                <td className="px-3 py-2 text-gray-500">{Number(row.quantity ?? 0)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <button
        type="button"
        onClick={() => mutation.mutate()}
        disabled={mutation.isPending}
        className="w-full bg-blue-600 hover:bg-blue-700 text-white font-semibold py-2.5 rounded-md text-sm flex items-center justify-center gap-2 disabled:opacity-60"
      >
        {mutation.isPending && <Loader2 size={14} className="animate-spin" />}
        Save Ordering Settings
      </button>
    </div>
  );
}

function UnsavedNotice() {
  return (
    <div className="p-6 text-center text-sm text-gray-400">
      Save the ingredient's General details first — Vendors and Ordering need a saved ingredient to attach to.
    </div>
  );
}

function IngredientModal({ ingredient, onClose }: { ingredient?: any; onClose: () => void }) {
  const [tab, setTab] = useState<'general' | 'vendors' | 'ordering'>('general');
  // The ingredient as last saved, so going back to General after creating it
  // shows what was saved instead of an empty form.
  const [saved, setSaved] = useState<any>(ingredient ?? null);
  const savedId: number | null = saved?.id ?? null;

  const tabs: Array<{ id: 'general' | 'vendors' | 'ordering'; label: string; icon: React.ElementType }> = [
    { id: 'general', label: 'General', icon: Wheat },
    { id: 'vendors', label: 'Vendors', icon: Store },
    { id: 'ordering', label: 'Ordering', icon: ListOrdered },
  ];

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      <div className="bg-white rounded-lg w-full max-w-lg shadow-2xl max-h-[90vh] overflow-y-auto">
        <div className="flex items-center justify-between p-6 pb-0">
          <h2 className="text-lg font-bold text-gray-900">{ingredient ? 'Edit Ingredient' : saved ? `${saved.name}` : 'Create New Ingredient'}</h2>
          <button type="button" onClick={onClose} aria-label="Close" className="text-gray-400 hover:text-gray-600 hover:bg-gray-100 rounded-lg p-1"><X size={18} /></button>
        </div>
        {/* Just created: say so, since the window stays open on Vendors (optional). */}
        {!ingredient && saved && (
          <div className="mx-6 mt-3 flex items-center justify-between gap-3 rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-800">
            <span>✓ <b>{saved.name}</b> is saved. Add its suppliers or reorder levels below if you like — or you're done.</span>
            <button type="button" onClick={onClose} className="flex-shrink-0 rounded-md bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700">Done</button>
          </div>
        )}
        <div className="flex gap-1 px-6 pt-4 border-b border-gray-100">
          {tabs.map(t => (
            <button
              key={t.id}
              type="button"
              onClick={() => setTab(t.id)}
              className={`flex items-center gap-1.5 px-3 py-2 text-sm font-semibold border-b-2 -mb-px transition-colors ${
                tab === t.id ? 'border-blue-600 text-blue-600' : 'border-transparent text-gray-500 hover:text-gray-700'
              }`}
            >
              <t.icon size={14} /> {t.label}
            </button>
          ))}
        </div>
        {tab === 'general' && (
          <GeneralTab
            key={savedId ?? 'new'}
            ingredient={saved ?? undefined}
            onSaved={(s) => { const wasNew = !saved; setSaved(s); if (wasNew) setTab('vendors'); }}
          />
        )}
        {tab === 'vendors' && (savedId ? <VendorsTab ingredientId={savedId} /> : <UnsavedNotice />)}
        {tab === 'ordering' && (savedId ? <OrderingTab ingredientId={savedId} /> : <UnsavedNotice />)}
      </div>
    </div>
  );
}

const WASTAGE_REASONS = ['Expired', 'Spoiled/Went bad', 'Damaged', 'Spillage/Preparation loss', 'Other'];

/** Quick restock/write-off action for an ingredient — adds or removes
 *  quantity at a chosen warehouse instead of requiring a full purchase
 *  order or stocktake. Every change is logged to ingredient_stock_adjustments
 *  (see the History action) so there's always an audit trail of who changed
 *  what, when, and why. */
function StockAdjustModal({ ingredient, mode, onClose }: { ingredient: any; mode: 'add' | 'subtract'; onClose: () => void }) {
  const qc = useQueryClient();
  const { data: warehouses } = useQuery({
    queryKey: ['warehouses'],
    queryFn: () => warehousesApi.list().then(r => r.data?.data ?? []),
    staleTime: 60000,
  });
  const [chosenWarehouse, setWarehouseId] = useState('');
  // A shop with one warehouse has nothing to choose: it's that one.
  const warehouseList = (warehouses ?? []) as { id: number }[];
  const onlyWarehouse = warehouseList.length === 1 ? String(warehouseList[0].id) : '';
  const warehouseId = chosenWarehouse || onlyWarehouse;
  const [quantity, setQuantity] = useState('');
  const [reason, setReason] = useState('');
  const [customReason, setCustomReason] = useState('');
  // Which column of the Kitchen Ingredients report it goes in: Received, or Adjusted.
  const [delivery, setDelivery] = useState<boolean | null>(null);
  const [from, setFrom] = useState(NO_DELIVERY);
  const isAdd = mode === 'add';

  const mutation = useMutation({
    mutationFn: (payload: { warehouse_id: number; quantity: number; reason?: string; delivery?: boolean; supplier_id?: number; invoice_number?: string }) =>
      offlineMutate(
        () => (isAdd ? ingredientsApi.addStock(ingredient.id, payload) : ingredientsApi.subtractStock(ingredient.id, payload as any)),
        'ingredient_stocks', isAdd ? 'add' : 'subtract', payload, ingredient.id
      ),
    onSuccess: (result) => {
      toast.success(result.offline
        ? 'Stock saved offline — will sync when server is back'
        : `${isAdd ? 'Added' : 'Removed'} ${quantity} ${ingredient.unit?.abbreviation ?? ''} ${isAdd ? 'to' : 'from'} "${ingredient.name}"`);
      qc.invalidateQueries({ queryKey: ['ingredients'] });
      qc.invalidateQueries({ queryKey: ['ingredients-out-count'] });
      qc.invalidateQueries({ queryKey: ['ingredient-stock-history', ingredient.id] });
      // Made-to-order products derive their own availability from ingredient
      // stock — without this, a pizza stays showing stale availability on the
      // Products list and POS tiles until their next scheduled refetch.
      qc.invalidateQueries({ queryKey: ['products'] });
      qc.invalidateQueries({ queryKey: ['pos-products'] });
      qc.invalidateQueries({ queryKey: ['inventory'] });
      qc.invalidateQueries({ queryKey: ['inventory-low-count'] });
      qc.invalidateQueries({ queryKey: ['inventory-out-count'] });
      onClose();
    },
    onError: (e: any) => toast.error(e.response?.data?.message || `Failed to ${isAdd ? 'add' : 'remove'} stock`),
  });

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!warehouseId) { toast.error('Select a warehouse'); return; }
    const qty = parseFloat(quantity);
    if (!qty || qty <= 0) { toast.error('Enter a valid quantity'); return; }
    const finalReason = reason === 'Other' ? customReason.trim() : reason;
    if (!isAdd && !finalReason) { toast.error('Select or enter a reason'); return; }
    if (isAdd && delivery === null) { toast.error('Say whether it’s a delivery or a correction'); return; }
    mutation.mutate({ warehouse_id: Number(warehouseId), quantity: qty, reason: finalReason || undefined, ...(isAdd && delivery !== null ? { delivery } : {}), ...(isAdd && delivery ? deliveryPayload(from) : {}) });
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="bg-white rounded-lg w-full max-w-sm shadow-2xl">
        <div className="flex items-center justify-between p-5 border-b border-gray-100">
          <div className="flex items-center gap-2">
            {isAdd ? <PackagePlus size={18} className="text-green-600" /> : <PackageMinus size={18} className="text-red-600" />}
            <h2 className="text-base font-bold text-gray-900">{isAdd ? 'Add Stock' : 'Remove Stock (Wastage)'} — {ingredient.name}</h2>
          </div>
          <button type="button" onClick={onClose} className="text-gray-400 hover:text-gray-600"><X size={18} /></button>
        </div>
        <form onSubmit={submit} className="p-5 space-y-4">
          <p className="text-xs text-gray-400">
            Currently {ingredient.total_stock ?? 0} {ingredient.unit?.abbreviation ?? ''} on hand.
          </p>
          <div>
            <label className="text-sm font-semibold text-gray-700">Warehouse *</label>
            <select value={warehouseId} onChange={e => setWarehouseId(e.target.value)} className={field} aria-label="Warehouse">
              <option value="">Select warehouse...</option>
              {(warehouses as any[])?.map((w: any) => <option key={w.id} value={w.id}>{w.name}</option>)}
            </select>
          </div>
          <div>
            <label className="text-sm font-semibold text-gray-700">Quantity to {isAdd ? 'Add' : 'Remove'} *</label>
            <input
              type="number" min="0.001" step="any"
              value={quantity}
              onChange={e => setQuantity(e.target.value)}
              placeholder="0"
              aria-label={`Quantity to ${isAdd ? 'add' : 'remove'}`}
              autoFocus
              className={field}
            />
          </div>
          {isAdd && <DeliveryChoice value={delivery} onChange={setDelivery} />}
          {delivery && <DeliveryDetails value={from} onChange={setFrom} />}
          {!isAdd && (
            <div>
              <label className="text-sm font-semibold text-gray-700">Reason *</label>
              <select value={reason} onChange={e => setReason(e.target.value)} className={field}>
                <option value="">Select a reason...</option>
                {WASTAGE_REASONS.map(r => <option key={r} value={r}>{r}</option>)}
              </select>
              {reason === 'Other' && (
                <input
                  value={customReason}
                  onChange={e => setCustomReason(e.target.value)}
                  placeholder="Describe the reason"
                  className={field}
                />
              )}
            </div>
          )}
          <button
            type="submit"
            disabled={mutation.isPending}
            className={`w-full text-white font-semibold py-2.5 rounded-md text-sm flex items-center justify-center gap-2 disabled:opacity-60 ${isAdd ? 'bg-green-600 hover:bg-green-700' : 'bg-red-600 hover:bg-red-700'}`}
          >
            {mutation.isPending ? <Loader2 size={14} className="animate-spin" /> : (isAdd ? <PackagePlus size={14} /> : <PackageMinus size={14} />)}
            {isAdd ? 'Add Stock' : 'Remove Stock'}
          </button>
        </form>
      </div>
    </div>
  );
}

/** Read-only audit trail of every manual add/remove made against this
 *  ingredient's stock — who, when, how much, and why. */
function IngredientHistoryModal({ ingredient, onClose }: { ingredient: any; onClose: () => void }) {
  const { data, isLoading } = useQuery({
    queryKey: ['ingredient-stock-history', ingredient.id],
    queryFn: () => ingredientsApi.stockHistory(ingredient.id, { per_page: 50 }).then(r => r.data?.data),
  });
  const rows: any[] = data?.data ?? [];

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="bg-white rounded-lg w-full max-w-2xl shadow-2xl max-h-[85vh] flex flex-col">
        <div className="flex items-center justify-between p-5 border-b border-gray-100 flex-shrink-0">
          <div className="flex items-center gap-2">
            <History size={18} className="text-gray-500" />
            <h2 className="text-base font-bold text-gray-900">Stock History — {ingredient.name}</h2>
          </div>
          <button type="button" onClick={onClose} className="text-gray-400 hover:text-gray-600"><X size={18} /></button>
        </div>
        <div className="flex-1 overflow-y-auto">
          {isLoading ? (
            <div className="flex justify-center py-12"><Loader2 size={22} className="animate-spin text-gray-400" /></div>
          ) : rows.length === 0 ? (
            <div className="text-center py-12 text-gray-400 text-sm">No stock changes recorded yet</div>
          ) : (
            <div className="overflow-x-auto">
            <table className="w-full min-w-[800px] text-sm">
              <thead className="bg-gray-50 text-xs font-semibold text-gray-500 uppercase sticky top-0">
                <tr>
                  <th className="text-left px-4 py-2">Date</th>
                  <th className="text-left px-4 py-2">Type</th>
                  <th className="text-right px-4 py-2">Change</th>
                  <th className="text-right px-4 py-2">Balance</th>
                  <th className="text-left px-4 py-2">Warehouse</th>
                  <th className="text-left px-4 py-2">By</th>
                  <th className="text-left px-4 py-2">Reason</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {rows.map((r: any) => {
                  const adj = parseFloat(r.quantity_adjusted);
                  return (
                    <tr key={r.id}>
                      <td className="px-4 py-2 text-gray-500 whitespace-nowrap">{new Date(r.created_at).toLocaleString()}</td>
                      <td className="px-4 py-2">
                        <span className={`text-xs font-semibold px-2 py-0.5 rounded-full ${adj >= 0 ? 'bg-emerald-100 text-emerald-700' : 'bg-red-100 text-red-700'}`}>
                          {r.type}
                        </span>
                      </td>
                      <td className={`px-4 py-2 text-right font-semibold tabular-nums ${adj >= 0 ? 'text-emerald-600' : 'text-red-600'}`}>
                        {adj >= 0 ? '+' : ''}{adj}
                      </td>
                      <td className="px-4 py-2 text-right tabular-nums text-gray-700">{r.quantity_after}</td>
                      <td className="px-4 py-2 text-gray-500">{r.warehouse?.name ?? '-'}</td>
                      <td className="px-4 py-2 text-gray-500">{r.user?.name ?? '-'}</td>
                      <td className="px-4 py-2 text-gray-500">{[r.issued_to && `Issued to ${r.issued_to}`, r.reason].filter(Boolean).join(' · ') || '-'}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export default function IngredientsPage() {
  const [searchParams] = useSearchParams();
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  // Pre-selects the "in"/"out" filter when arriving from the notification bell
  const [filter, setFilter] = useState(searchParams.get('filter') ?? '');
  const [modal, setModal] = useState<{ open: boolean; ingredient?: any }>({ open: false });
  const [adjustFor, setAdjustFor] = useState<{ ingredient: any; mode: 'add' | 'subtract' } | null>(null);
  const [historyFor, setHistoryFor] = useState<any>(null);
  // Issue Stock: open with nothing in it, or an ingredient already in the list.
  const [issue, setIssue] = useState<{ first?: IssueItem } | null>(null);
  const { hasPermission, hasRole } = useAuthStore();
  const canIssue = hasRole('admin') || hasPermission('manage_inventory');
  const canSeeReports = hasRole('admin') || hasPermission('view_reports');
  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set());
  const qc = useQueryClient();
  const { formatCost } = useCurrencyStore();

  const { data, isLoading } = useQuery({
    queryKey: ['ingredients', search, page, filter],
    queryFn: () => ingredientsApi.list({ search, page, per_page: 20, filter: filter || undefined }).then(r => r.data?.data),
    placeholderData: keepPreviousData,
  });

  // Lightweight counts for the summary chip — same per_page:1 trick ProductsPage
  // uses so this is just a total lookup, not a full list fetch.
  const { data: outStockMeta } = useQuery({
    queryKey: ['ingredients-out-count'],
    queryFn: () => ingredientsApi.list({ filter: 'out', per_page: 1 }).then(r => r.data?.data),
    staleTime: 0,
    refetchInterval: 30000,
  });
  const outOfStockTotal = outStockMeta?.meta?.total ?? outStockMeta?.total ?? 0;

  const deleteMutation = useMutation({
    mutationFn: (id: number) => ingredientsApi.delete(id),
    onSuccess: () => { toast.success('Ingredient deleted'); qc.invalidateQueries({ queryKey: ['ingredients'] }); },
    onError: (e: any) => toast.error(e.response?.data?.message || 'Could not delete ingredient'),
  });

  const bulkDeleteMutation = useMutation({
    mutationFn: async (ids: number[]) => {
      const results = await Promise.allSettled(ids.map((id) => ingredientsApi.delete(id)));
      const failed = results.filter((r) => r.status === 'rejected').length;
      return { failed, total: ids.length };
    },
    onSuccess: ({ failed, total }) => {
      qc.invalidateQueries({ queryKey: ['ingredients'] });
      setSelectedIds(new Set());
      if (failed === 0) toast.success(`${total} ingredient${total !== 1 ? 's' : ''} deleted`);
      else toast.error(`${failed} of ${total} could not be deleted`);
    },
  });

  const rows: any[] = data?.data ?? [];
  const meta = data?.meta ?? (data?.last_page ? { current_page: data.current_page, last_page: data.last_page, from: data.from, to: data.to, total: data.total } : null);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <h1 className="text-xl font-bold text-gray-900 flex items-center gap-2"><Wheat size={20} className="text-blue-600" /> Ingredients</h1>
          {outOfStockTotal > 0 && (
            <button
              type="button"
              onClick={() => { setFilter('out'); setPage(1); }}
              className="flex items-center gap-1.5 text-xs font-semibold text-red-700 bg-red-50 hover:bg-red-100 border border-red-200 px-2.5 py-1 rounded-full transition-colors"
              title="Filter to out-of-stock ingredients"
            >
              <PackageX size={12} /> {outOfStockTotal} out of stock
            </button>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {selectedIds.size > 0 && (
            <button
              type="button"
              onClick={() => {
                if (confirm(`Delete ${selectedIds.size} selected ingredient${selectedIds.size !== 1 ? 's' : ''}?`)) {
                  bulkDeleteMutation.mutate(Array.from(selectedIds));
                }
              }}
              disabled={bulkDeleteMutation.isPending}
              className="flex items-center gap-1.5 px-3 py-2 bg-red-50 hover:bg-red-100 text-red-600 border border-red-200 rounded-md text-sm font-medium disabled:opacity-50"
            >
              {bulkDeleteMutation.isPending ? <Loader2 size={14} className="animate-spin" /> : <Trash2 size={14} />}
              Delete ({selectedIds.size})
            </button>
          )}
          {canSeeReports && (
            <Link to="/reports?tab=Kitchen Ingredients"
              className="flex items-center gap-1.5 border border-gray-200 bg-white hover:bg-gray-50 text-gray-700 px-3 py-2 rounded-md text-sm font-semibold">
              <BarChart2 size={15} /> Movement report
            </Link>
          )}
          {canIssue && (
            <button type="button" onClick={() => setIssue({})}
              className="flex items-center gap-1.5 bg-indigo-600 hover:bg-indigo-700 text-white px-4 py-2 rounded-md text-sm font-semibold">
              <PackageOpen size={15} /> Issue Stock
            </button>
          )}
          <button
            type="button"
            onClick={() => setModal({ open: true })}
            className="flex items-center gap-1.5 bg-blue-600 hover:bg-blue-700 text-white px-4 py-2 rounded-md text-sm font-semibold"
          >
            <Plus size={15} /> New
          </button>
        </div>
      </div>

      <div className="bg-white rounded-lg border border-gray-100 shadow-sm">
        <div className="p-4 border-b border-gray-100 flex items-center gap-3 flex-wrap">
          <div className="relative max-w-sm flex-1 min-w-[180px]">
            <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
            <input
              value={search}
              onChange={e => { setSearch(e.target.value); setPage(1); }}
              placeholder="Search ingredient by name"
              className="w-full pl-9 pr-3 py-2 border border-gray-200 focus:border-blue-400 rounded-lg text-sm focus:outline-none"
            />
          </div>
          <select
            value={filter}
            onChange={e => { setFilter(e.target.value); setPage(1); }}
            className="border border-gray-200 rounded-lg px-3 py-2 text-sm bg-white focus:outline-none focus:border-blue-400"
          >
            <option value="">All Stock</option>
            <option value="in">In Stock</option>
            <option value="out">Out of Stock</option>
          </select>
        </div>

        {isLoading ? (
          <div className="flex justify-center py-12"><Loader2 size={24} className="animate-spin text-gray-400" /></div>
        ) : rows.length === 0 ? (
          <div className="text-center py-12 text-gray-400 text-sm">No ingredients found</div>
        ) : (
          <div className="overflow-x-auto">
          <table className="w-full min-w-[900px] text-sm">
            <thead className="bg-gray-50 text-xs font-semibold text-gray-500 uppercase">
              <tr>
                <th className="text-left px-4 py-2.5 w-10">
                  <input
                    type="checkbox"
                    checked={rows.length > 0 && rows.every((ing: any) => selectedIds.has(ing.id))}
                    onChange={(e) => {
                      setSelectedIds((prev) => {
                        const next = new Set(prev);
                        rows.forEach((ing: any) => { if (e.target.checked) next.add(ing.id); else next.delete(ing.id); });
                        return next;
                      });
                    }}
                    className="w-4 h-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500"
                  />
                </th>
                <th className="text-left px-4 py-2.5">Ingredient</th>
                <th className="text-left px-4 py-2.5">Active</th>
                <th className="text-left px-4 py-2.5">Cost</th>
                <th className="text-left px-4 py-2.5">Qty (uom)</th>
                <th className="text-left px-4 py-2.5">Stock Unit</th>
                <th className="text-left px-4 py-2.5">Status</th>
                <th className="text-right px-4 py-2.5">Actions</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((ing: any) => (
                <tr key={ing.id} className="border-t border-gray-50 hover:bg-gray-50/50">
                  <td className="px-4 py-2.5">
                    <input
                      type="checkbox"
                      checked={selectedIds.has(ing.id)}
                      onChange={(e) => {
                        setSelectedIds((prev) => {
                          const next = new Set(prev);
                          if (e.target.checked) next.add(ing.id); else next.delete(ing.id);
                          return next;
                        });
                      }}
                      className="w-4 h-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500"
                    />
                  </td>
                  <td className="px-4 py-2.5 font-medium text-gray-900">{ing.name}</td>
                  <td className="px-4 py-2.5">{ing.is_active ? <span className="text-emerald-600">✓</span> : <span className="text-gray-300">—</span>}</td>
                  <td className="px-4 py-2.5 tabular-nums">{formatCost(ing.cost_price || 0)}</td>
                  <td className="px-4 py-2.5 tabular-nums">{ing.total_stock ?? '-'} <span className="text-gray-400 text-xs">{ing.unit?.abbreviation}</span></td>
                  <td className="px-4 py-2.5 text-gray-500">{ing.stock_unit || '-'}</td>
                  <td className="px-4 py-2.5">
                    {(ing.total_stock ?? 0) > 0 ? (
                      <span className="text-xs font-semibold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-700">In Stock</span>
                    ) : (
                      <span className="text-xs font-semibold px-2 py-0.5 rounded-full bg-red-100 text-red-700">Out of Stock</span>
                    )}
                  </td>
                  <td className="px-4 py-2.5 text-right">
                    <RowActionsMenu
                      actions={[
                        { label: 'Add Stock', icon: <PackagePlus size={14} />, onClick: () => setAdjustFor({ ingredient: ing, mode: 'add' }) },
                        { label: 'Issue Stock', icon: <PackageOpen size={14} />, hidden: !canIssue,
                          onClick: () => setIssue({ first: { kind: 'ingredient', id: ing.id, name: ing.name, sku: ing.sku, unit: ing.unit?.abbreviation || ing.stock_unit, inStock: Number(ing.total_stock ?? 0) } }) },
                        { label: 'Remove Stock (Wastage)', icon: <PackageMinus size={14} />, onClick: () => setAdjustFor({ ingredient: ing, mode: 'subtract' }) },
                        { label: 'Stock History', icon: <History size={14} />, onClick: () => setHistoryFor(ing) },
                        { label: 'Edit', icon: <Edit size={14} />, onClick: () => setModal({ open: true, ingredient: ing }) },
                        { label: 'Delete', icon: <Trash2 size={14} />, danger: true, onClick: () => { if (confirm(`Delete "${ing.name}"?`)) deleteMutation.mutate(ing.id); } },
                      ]}
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          </div>
        )}

        {meta && <Pagination page={page} lastPage={meta.last_page ?? 1} from={meta.from} to={meta.to} total={meta.total} onPageChange={setPage} />}
      </div>

      {modal.open && <IngredientModal ingredient={modal.ingredient} onClose={() => setModal({ open: false })} />}
      {adjustFor && <StockAdjustModal ingredient={adjustFor.ingredient} mode={adjustFor.mode} onClose={() => setAdjustFor(null)} />}
      {historyFor && <IngredientHistoryModal ingredient={historyFor} onClose={() => setHistoryFor(null)} />}
      {issue && <IssueStockModal first={issue.first} onClose={() => setIssue(null)} />}
    </div>
  );
}
