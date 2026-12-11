import { useState, useRef, useEffect, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Link, useSearchParams } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { productsApi, warehousesApi, unitsApi, ingredientsApi, productionApi } from '../api';
import {
  Loader2, Factory, Search, X, ChevronRight, BookOpen, TrendingUp, PackageOpen, Save,
  Printer, Copy, Image as ImageIcon, Plus, BarChart2,
} from 'lucide-react';
import toast from 'react-hot-toast';
import { offlineMutate } from '../lib/offlineMutation';
import { fetchAllProducts } from '../lib/productSearch';
import { useCurrencyStore } from '../stores/currencyStore';
import { useAuthStore } from '../stores/authStore';

function generateSku(): string {
  const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const prefix = Array.from({ length: 3 }, () => letters[Math.floor(Math.random() * letters.length)]).join('');
  const digits = Math.floor(100000 + Math.random() * 900000);
  return `${prefix}-${digits}`;
}

/** Pulls a human-readable message out of a Laravel validation (422) error, or falls back to the generic message. */
function extractErrorMessage(err: any): string {
  const data = err?.response?.data;
  if (data?.errors) {
    const first = Object.values(data.errors)[0];
    if (Array.isArray(first) && first.length) return String(first[0]);
  }
  return data?.message || err?.message || 'Something went wrong';
}

/** Whether a picker's results already include something named exactly this (any case). */
function hasExactName(list: { name?: unknown }[], q: string): boolean {
  const want = q.trim().toLowerCase();
  return list.some(x => String(x.name).trim().toLowerCase() === want);
}

/** Resizes/compresses an image file client-side before it's stored as a base64
 * data URL — keeps the offline product cache (up to 500 products refreshed
 * every sync) from ballooning in size. */
async function fileToCompressedDataUrl(file: File, maxDim = 220, quality = 0.72): Promise<string> {
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = reject;
      el.src = objectUrl;
    });
    const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
    const w = Math.max(1, Math.round(img.width * scale));
    const h = Math.max(1, Math.round(img.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas not supported');
    ctx.drawImage(img, 0, 0, w, h);
    return canvas.toDataURL('image/jpeg', quality);
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

function ProductSearch({
  label,
  placeholder,
  onSelect,
  forceMadeToOrder = false,
}: {
  label: string;
  placeholder: string;
  onSelect: (p: any) => void;
  /** When true, a product created from this picker is flagged made_to_order —
   *  used by the Recipes tab's product picker, since a product only gets a
   *  recipe there because it's assembled from ingredients at the till. */
  forceMadeToOrder?: boolean;
}) {
  const qc = useQueryClient();
  const { activeCurrency, toUsd } = useCurrencyStore();
  const [q, setQ] = useState('');
  const [open, setOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState('');
  const [newCost, setNewCost] = useState('0');
  // Empty, not 0: a product needs a selling price, and 0 was always refused
  const [newPrice, setNewPrice] = useState('');
  const [newUnitId, setNewUnitId] = useState('');
  const priceOk = (parseFloat(newPrice) || 0) > 0;

  const { data: found, isFetching } = useQuery({
    queryKey: ['prod-search', q],
    queryFn: () => productsApi.list({ search: q, per_page: 30, is_active: 1, include_not_for_sale: 1 })
      .then(r => ({ rows: (r.data?.data?.data ?? []) as any[], total: Number(r.data?.data?.total ?? 0) })),
    enabled: q.length >= 1,
    staleTime: 0,
  });
  const results = found?.rows ?? [];
  const moreResults = Math.max(0, (found?.total ?? 0) - results.length);

  // Plain dropdown alternative to typing a search — lists every active product.
  const { data: allProducts = [] } = useQuery({
    queryKey: ['all-products-dropdown'],
    queryFn: () => fetchAllProducts({ is_active: 1, include_not_for_sale: 1 }),
    staleTime: 60000,
  });

  const { data: units = [] } = useQuery({
    queryKey: ['units'],
    queryFn: () => unitsApi.list().then(r => r.data?.data ?? []),
    staleTime: 120000,
    enabled: creating,
  });

  const createMutation = useMutation({
    mutationFn: () => productsApi.create({
      name: newName.trim(),
      sku: generateSku(),
      cost_price: toUsd(parseFloat(newCost) || 0),
      selling_price: toUsd(parseFloat(newPrice) || 0),
      unit_id: newUnitId || null,
      ...(forceMadeToOrder ? { made_to_order: true } : {}),
    }),
    onSuccess: (res) => {
      const created = res.data?.data ?? res.data;
      toast.success(forceMadeToOrder ? `"${created.name}" created — add its ingredients below` : `Product "${created.name}" created`);
      qc.invalidateQueries({ queryKey: ['products'] });
      qc.invalidateQueries({ queryKey: ['pos-products'] });
      onSelect(created);
      setQ('');
      setOpen(false);
      setCreating(false);
      setNewName('');
      setNewCost('0');
      setNewPrice('');
      setNewUnitId('');
    },
    onError: (e: any) => toast.error(extractErrorMessage(e) || 'Failed to create product'),
  });

  const startCreating = () => {
    setNewName(q);
    setCreating(true);
  };

  // Close the suggestions / new-item box once focus leaves this picker. It used
  // to close when the search box lost focus — which clicking the box's own name,
  // cost or unit field does — so the box vanished before it could be filled in.
  const closeWhenFocusLeaves = (e: React.FocusEvent<HTMLDivElement>) => {
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
    setOpen(false);
    setCreating(false);
  };

  return (
    <div className="relative" onBlur={closeWhenFocusLeaves}>
      <label className="text-xs font-semibold text-gray-600 mb-1 block">{label}</label>
      <div className="flex items-center border border-gray-200 rounded-md bg-gray-50 px-3 py-2 gap-2 focus-within:ring-2 focus-within:ring-blue-500 focus-within:bg-white">
        <Search size={14} className="text-gray-400 flex-shrink-0" />
        <input
          className="bg-transparent text-sm outline-none flex-1 placeholder-gray-400"
          placeholder={placeholder}
          value={q}
          onChange={e => { setQ(e.target.value); setOpen(true); }}
          onFocus={() => setOpen(true)}
        />
      </div>
      <select
        value=""
        onFocus={() => setOpen(false)}
        onChange={e => {
          const p = (allProducts as any[]).find((x: any) => String(x.id) === e.target.value);
          if (p) onSelect(p);
          e.target.value = '';
        }}
        className="mt-1.5 w-full border border-gray-200 rounded-md px-2 py-1.5 text-sm bg-white focus:outline-none focus:ring-1 focus:ring-blue-500"
      >
        <option value="">Or pick from list...</option>
        {(allProducts as any[]).map((p: any) => (
          <option key={p.id} value={p.id}>{p.name}{p.sku ? ` (${p.sku})` : ''}</option>
        ))}
      </select>
      {open && q.length >= 1 && !creating && (
        <ul className="absolute z-30 mt-1 w-full bg-white border border-gray-200 rounded-md shadow-lg max-h-72 overflow-y-auto">
          {(results as any[]).map((p: any) => (
            <li key={p.id}>
              <button
                type="button"
                className="w-full text-left px-3 py-2 text-sm hover:bg-blue-50 flex items-center justify-between"
                onMouseDown={() => { onSelect(p); setQ(''); setOpen(false); }}
              >
                <span className="font-medium text-gray-800">{p.name}</span>
                <span className="flex items-center gap-1.5 flex-shrink-0">
                  {p.unit?.abbreviation && (
                    <span className="text-[10px] font-semibold text-gray-400 bg-gray-100 px-1.5 py-0.5 rounded" title={p.unit.name}>
                      {p.unit.abbreviation}
                    </span>
                  )}
                  <span className="text-xs text-gray-400 font-mono">{p.sku}</span>
                </span>
              </button>
            </li>
          ))}
          {moreResults > 0 && (
            <li className="px-3 py-2 text-xs text-gray-400 text-center">+{moreResults} more — keep typing to narrow</li>
          )}
          {/* Offered unless a product already has exactly this name — "White Bread"
              can be added while "White Bread 700g" exists. */}
          {!isFetching && q.trim() && !hasExactName(results, q) && (
            <li className={results.length ? 'border-t border-gray-100' : ''}>
              <button
                type="button"
                onMouseDown={e => { e.preventDefault(); startCreating(); }}
                className="w-full text-left px-3 py-2 text-sm text-blue-600 hover:bg-blue-50 flex items-center gap-2 font-medium"
              >
                <Plus size={14} /> Add "{q.trim()}" as a new product
              </button>
            </li>
          )}
        </ul>
      )}
      {open && creating && (
        <div className="absolute z-30 mt-1 w-full bg-white border border-blue-200 rounded-md shadow-lg p-3 space-y-2">
          <p className="text-xs font-semibold text-gray-500">New product</p>
          {forceMadeToOrder && (
            <p className="text-[11px] text-orange-600 bg-orange-50 border border-orange-100 rounded px-2 py-1">
              Will be created as <strong>Made on Order</strong> — assembled from the recipe you add next instead of carrying its own stock.
            </p>
          )}
          <input
            value={newName}
            onChange={e => setNewName(e.target.value)}
            onMouseDown={e => e.stopPropagation()}
            placeholder="Product name"
            className="w-full border border-gray-200 rounded px-2 py-1.5 text-sm focus:outline-none focus:ring-1 focus:ring-blue-500"
          />
          <div className="flex gap-2">
            <div className="flex-1">
              <label className="text-[10px] text-gray-400 uppercase">Cost price ({activeCurrency?.code || 'USD'})</label>
              <input
                type="number" min="0" step="any" value={newCost}
                onChange={e => setNewCost(e.target.value)}
                onMouseDown={e => e.stopPropagation()}
                className="w-full border border-gray-200 rounded px-2 py-1.5 text-sm focus:outline-none focus:ring-1 focus:ring-blue-500"
              />
            </div>
            <div className="flex-1">
              <label className="text-[10px] text-gray-400 uppercase">Selling price * ({activeCurrency?.code || 'USD'})</label>
              <input
                type="number" min="0" step="any" value={newPrice}
                onChange={e => setNewPrice(e.target.value)}
                onMouseDown={e => e.stopPropagation()}
                placeholder="Required"
                className="w-full border border-gray-200 rounded px-2 py-1.5 text-sm focus:outline-none focus:ring-1 focus:ring-blue-500"
              />
            </div>
          </div>
          <div>
            <label className="text-[10px] text-gray-400 uppercase">Unit of measure</label>
            <select
              value={newUnitId}
              onChange={e => setNewUnitId(e.target.value)}
              onMouseDown={e => e.stopPropagation()}
              className="w-full border border-gray-200 rounded px-2 py-1.5 text-sm focus:outline-none focus:ring-1 focus:ring-blue-500 bg-white"
            >
              <option value="">No unit</option>
              {(units as any[]).map((u: any) => <option key={u.id} value={u.id}>{u.name} ({u.abbreviation})</option>)}
            </select>
          </div>
          <div className="flex gap-2 pt-1">
            <button
              type="button"
              onMouseDown={e => { e.preventDefault(); if (priceOk) createMutation.mutate(); }}
              disabled={!newName.trim() || !priceOk || createMutation.isPending}
              title={priceOk ? undefined : 'Enter a selling price'}
              className="flex-1 flex items-center justify-center gap-1.5 bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold py-1.5 rounded disabled:opacity-40 disabled:cursor-not-allowed"
            >
              {createMutation.isPending ? <Loader2 size={12} className="animate-spin" /> : <Plus size={12} />} Create & Use
            </button>
            <button
              type="button"
              onMouseDown={e => { e.preventDefault(); setCreating(false); }}
              className="px-3 py-1.5 text-xs font-semibold text-gray-500 hover:bg-gray-50 rounded border border-gray-200"
            >
              Cancel
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/** Same shape as ProductSearch, but searches/creates against the separate
 *  Ingredients entity (raw materials) instead of Products — used only for
 *  picking recipe ingredients. */
function IngredientSearch({
  label,
  placeholder,
  onSelect,
}: {
  label: string;
  placeholder: string;
  onSelect: (i: any) => void;
}) {
  const qc = useQueryClient();
  const { activeCurrency, toUsd } = useCurrencyStore();
  const [q, setQ] = useState('');
  const [open, setOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState('');
  const [newCost, setNewCost] = useState('0');
  const [newUnitId, setNewUnitId] = useState('');
  const [newStock, setNewStock] = useState('');

  const { data: results = [], isFetching } = useQuery({
    queryKey: ['ingredient-search', q],
    queryFn: () => ingredientsApi.list({ search: q, per_page: 8, is_active: 1 }).then(r => r.data?.data?.data ?? []),
    enabled: q.length >= 1,
    staleTime: 0,
  });

  // Plain dropdown alternative to typing a search — lists every active ingredient.
  const { data: allIngredients = [] } = useQuery({
    queryKey: ['all-ingredients-dropdown'],
    queryFn: () => ingredientsApi.list({ per_page: 500, is_active: 1 }).then(r => r.data?.data?.data ?? []),
    staleTime: 60000,
  });

  const { data: units = [] } = useQuery({
    queryKey: ['units'],
    queryFn: () => unitsApi.list().then(r => r.data?.data ?? []),
    staleTime: 120000,
    enabled: creating,
  });

  const createMutation = useMutation({
    mutationFn: () => ingredientsApi.create({
      name: newName.trim(),
      cost_price: toUsd(parseFloat(newCost) || 0),
      unit_id: newUnitId || null,
      initial_quantity: parseFloat(newStock) || 0,
    }),
    onSuccess: (res) => {
      const created = res.data?.data ?? res.data;
      toast.success(`Ingredient "${created.name}" created`);
      qc.invalidateQueries({ queryKey: ['ingredients'] });
      qc.invalidateQueries({ queryKey: ['ingredients-out-count'] });
      qc.invalidateQueries({ queryKey: ['all-ingredients-dropdown'] });
      onSelect(created);
      setQ('');
      setOpen(false);
      setCreating(false);
      setNewName('');
      setNewCost('0');
      setNewUnitId('');
      setNewStock('');
    },
    onError: (e: any) => toast.error(extractErrorMessage(e) || 'Failed to create ingredient'),
  });

  const startCreating = () => {
    setNewName(q);
    setCreating(true);
  };

  // Close the suggestions / new-item box once focus leaves this picker. It used
  // to close when the search box lost focus — which clicking the box's own name,
  // cost or unit field does — so the box vanished before it could be filled in.
  const closeWhenFocusLeaves = (e: React.FocusEvent<HTMLDivElement>) => {
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
    setOpen(false);
    setCreating(false);
  };

  return (
    <div className="relative" onBlur={closeWhenFocusLeaves}>
      <label className="text-xs font-semibold text-gray-600 mb-1 block">{label}</label>
      <div className="flex items-center border border-gray-200 rounded-md bg-gray-50 px-3 py-2 gap-2 focus-within:ring-2 focus-within:ring-blue-500 focus-within:bg-white">
        <Search size={14} className="text-gray-400 flex-shrink-0" />
        <input
          className="bg-transparent text-sm outline-none flex-1 placeholder-gray-400"
          placeholder={placeholder}
          value={q}
          onChange={e => { setQ(e.target.value); setOpen(true); }}
          onFocus={() => setOpen(true)}
        />
      </div>
      <select
        value=""
        onFocus={() => setOpen(false)}
        onChange={e => {
          const i = (allIngredients as any[]).find((x: any) => String(x.id) === e.target.value);
          if (i) onSelect(i);
          e.target.value = '';
        }}
        className="mt-1.5 w-full border border-gray-200 rounded-md px-2 py-1.5 text-sm bg-white focus:outline-none focus:ring-1 focus:ring-blue-500"
      >
        <option value="">Or pick from list...</option>
        {(allIngredients as any[]).map((i: any) => (
          <option key={i.id} value={i.id}>{i.name}{i.sku ? ` (${i.sku})` : ''}</option>
        ))}
      </select>
      {open && q.length >= 1 && !creating && (
        <ul className="absolute z-30 mt-1 w-full bg-white border border-gray-200 rounded-md shadow-lg overflow-hidden">
          {(results as any[]).map((i: any) => (
            <li key={i.id}>
              <button
                type="button"
                className="w-full text-left px-3 py-2 text-sm hover:bg-blue-50 flex items-center justify-between"
                onMouseDown={() => { onSelect(i); setQ(''); setOpen(false); }}
              >
                <span className="font-medium text-gray-800">{i.name}</span>
                <span className="flex items-center gap-1.5 flex-shrink-0">
                  {i.unit?.abbreviation && (
                    <span className="text-[10px] font-semibold text-gray-400 bg-gray-100 px-1.5 py-0.5 rounded" title={i.unit.name}>
                      {i.unit.abbreviation}
                    </span>
                  )}
                  <span className="text-xs text-gray-400 font-mono">{i.sku}</span>
                </span>
              </button>
            </li>
          ))}
          {/* Offered unless an ingredient already has exactly this name. */}
          {!isFetching && q.trim() && !hasExactName(results, q) && (
            <li className={results.length ? 'border-t border-gray-100' : ''}>
              <button
                type="button"
                onMouseDown={e => { e.preventDefault(); startCreating(); }}
                className="w-full text-left px-3 py-2 text-sm text-blue-600 hover:bg-blue-50 flex items-center gap-2 font-medium"
              >
                <Plus size={14} /> Add "{q.trim()}" as a new ingredient
              </button>
            </li>
          )}
        </ul>
      )}
      {open && creating && (
        <div className="absolute z-30 mt-1 w-full bg-white border border-blue-200 rounded-md shadow-lg p-3 space-y-2">
          <p className="text-xs font-semibold text-gray-500">New ingredient</p>
          <input
            value={newName}
            onChange={e => setNewName(e.target.value)}
            onMouseDown={e => e.stopPropagation()}
            placeholder="Ingredient name"
            className="w-full border border-gray-200 rounded px-2 py-1.5 text-sm focus:outline-none focus:ring-1 focus:ring-blue-500"
          />
          <div className="flex gap-2">
            <div className="flex-1">
              <label className="text-[10px] text-gray-400 uppercase">Cost per unit ({activeCurrency?.code || 'USD'})</label>
              <input
                type="number" min="0" step="any" value={newCost}
                onChange={e => setNewCost(e.target.value)}
                onMouseDown={e => e.stopPropagation()}
                className="w-full border border-gray-200 rounded px-2 py-1.5 text-sm focus:outline-none focus:ring-1 focus:ring-blue-500"
              />
            </div>
            <div className="flex-1">
              <label className="text-[10px] text-gray-400 uppercase">Stock on hand</label>
              <input
                type="number" min="0" step="any" value={newStock}
                onChange={e => setNewStock(e.target.value)}
                onMouseDown={e => e.stopPropagation()}
                placeholder="0"
                className="w-full border border-gray-200 rounded px-2 py-1.5 text-sm focus:outline-none focus:ring-1 focus:ring-blue-500"
              />
            </div>
          </div>
          <div>
            <label className="text-[10px] text-gray-400 uppercase">Unit of measure</label>
            <select
              value={newUnitId}
              onChange={e => setNewUnitId(e.target.value)}
              onMouseDown={e => e.stopPropagation()}
              className="w-full border border-gray-200 rounded px-2 py-1.5 text-sm focus:outline-none focus:ring-1 focus:ring-blue-500 bg-white"
            >
              <option value="">No unit</option>
              {(units as any[]).map((u: any) => <option key={u.id} value={u.id}>{u.name} ({u.abbreviation})</option>)}
            </select>
          </div>
          <div className="flex gap-2 pt-1">
            <button
              type="button"
              onMouseDown={e => { e.preventDefault(); createMutation.mutate(); }}
              disabled={!newName.trim() || createMutation.isPending}
              className="flex-1 flex items-center justify-center gap-1.5 bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold py-1.5 rounded disabled:opacity-40 disabled:cursor-not-allowed"
            >
              {createMutation.isPending ? <Loader2 size={12} className="animate-spin" /> : <Plus size={12} />} Create & Use
            </button>
            <button
              type="button"
              onMouseDown={e => { e.preventDefault(); setCreating(false); }}
              className="px-3 py-1.5 text-xs font-semibold text-gray-500 hover:bg-gray-50 rounded border border-gray-200"
            >
              Cancel
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

interface RecipeRow {
  ingredient_id: number;
  name: string;
  sku: string;
  cost_price: number;
  quantity: number;
  unit_abbreviation?: string;
  unit_name?: string;
}

function RecipesPanel({ initialProductId }: { initialProductId?: number }) {
  const qc = useQueryClient();
  const { format, formatCost } = useCurrencyStore();
  const [product, setProduct] = useState<any>(null);
  const [rows, setRows] = useState<RecipeRow[]>([]);
  const [description, setDescription] = useState('');
  const [image, setImage] = useState<string | null>(null);
  const [madeToOrder, setMadeToOrder] = useState(false);
  const [copyPickerOpen, setCopyPickerOpen] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const consumedInitialId = useRef(false);

  const { data: saved, isFetching } = useQuery({
    queryKey: ['product-ingredients', product?.id],
    queryFn: () => productsApi.getIngredients(product.id).then(res => ({ ...res.data, productId: product.id })),
    enabled: !!product?.id,
  });

  // The saved recipe goes into the form once per product chosen — merged with
  // anything added before it arrived. Setting it on every fetch (as this did)
  // dropped an ingredient picked while the recipe was still loading, and wiped
  // unsaved changes whenever the window regained focus and it fetched again.
  const loadedFor = useRef<number | null>(null);
  useEffect(() => {
    if (!saved || !product || saved.productId !== product.id || loadedFor.current === product.id) return;
    loadedFor.current = product.id;
    const fetched: RecipeRow[] = (saved.data ?? []).map((r: any) => ({
      ingredient_id: r.ingredient_id,
      name: r.ingredient?.name ?? '',
      sku: r.ingredient?.sku ?? '',
      cost_price: parseFloat(r.ingredient?.cost_price ?? 0),
      quantity: parseFloat(r.quantity),
      unit_abbreviation: r.ingredient?.unit?.abbreviation,
      unit_name: r.ingredient?.unit?.name,
    }));
    setRows(prev => [...fetched, ...prev.filter(p => !fetched.some(f => f.ingredient_id === p.ingredient_id))]);
    setDescription(prev => prev || saved.description || '');
    setImage(prev => prev ?? saved.image ?? null);
  }, [saved, product]);

  // Deep-link from the Products page ("Recipe" button on a row) — load that
  // product straight into the panel instead of making the user search again.
  useEffect(() => {
    if (!initialProductId || consumedInitialId.current) return;
    consumedInitialId.current = true;
    productsApi.get(initialProductId).then(res => {
      const p = res.data?.data ?? res.data;
      if (p?.id) selectProduct(p);
    }).catch(() => { /* product may no longer exist — ignore, user can search manually */ });
  }, [initialProductId]); // eslint-disable-line react-hooks/exhaustive-deps

  const selectProduct = (p: any) => {
    loadedFor.current = null;
    setProduct(p);
    setRows([]);
    setDescription('');
    setImage(null);
    setMadeToOrder(!!p?.made_to_order);
    setCopyPickerOpen(false);
  };

  const addIngredient = (i: any) => {
    if (rows.some(r => r.ingredient_id === i.id)) { toast.error('Already added'); return; }
    setRows(prev => [...prev, {
      ingredient_id: i.id,
      name: i.name,
      sku: i.sku,
      cost_price: parseFloat(i.cost_price || 0),
      quantity: 1,
      unit_abbreviation: i.unit?.abbreviation,
      unit_name: i.unit?.name,
    }]);
  };

  const updateQty = (id: number, qty: string) => {
    const n = parseFloat(qty);
    setRows(prev => prev.map(r => r.ingredient_id === id ? { ...r, quantity: isNaN(n) ? 0 : n } : r));
  };

  const removeRow = (id: number) => setRows(prev => prev.filter(r => r.ingredient_id !== id));

  const copyFrom = async (src: any) => {
    if (product && src.id === product.id) { toast.error('Cannot copy a recipe from itself'); return; }
    try {
      const res = await productsApi.getIngredients(src.id);
      const list = res.data?.data ?? [];
      setRows(list.map((r: any) => ({
        ingredient_id: r.ingredient_id,
        name: r.ingredient?.name ?? '',
        sku: r.ingredient?.sku ?? '',
        cost_price: parseFloat(r.ingredient?.cost_price ?? 0),
        quantity: parseFloat(r.quantity),
        unit_abbreviation: r.ingredient?.unit?.abbreviation,
        unit_name: r.ingredient?.unit?.name,
      })));
      setDescription(res.data?.description ?? '');
      setImage(res.data?.image ?? null);
      setCopyPickerOpen(false);
      toast.success(`Copied recipe from "${src.name}" — remember to save`);
    } catch (e: any) {
      toast.error(e.response?.data?.message || 'Failed to copy recipe');
    }
  };

  const handleImageChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      setImage(await fileToCompressedDataUrl(file));
    } catch {
      toast.error('Failed to load image');
    }
  };

  const calculatedCost = rows.reduce((s, r) => s + r.quantity * r.cost_price, 0);
  const sellingPrice = parseFloat(product?.selling_price || 0);
  const profit = sellingPrice - calculatedCost;
  const margin = sellingPrice > 0 ? (profit / sellingPrice) * 100 : 0;

  const saveMutation = useMutation({
    mutationFn: async () => {
      const ingredientsPayload = rows.map(r => ({ ingredient_id: r.ingredient_id, quantity: r.quantity }));
      const [ingredients, details] = await Promise.all([
        offlineMutate(
          () => productsApi.syncIngredients(product.id, ingredientsPayload),
          'product_ingredients', 'sync', { ingredients: ingredientsPayload }, product.id,
        ),
        offlineMutate(
          () => productsApi.update(product.id, { description, image, made_to_order: madeToOrder }),
          'products', 'update', { description, image, made_to_order: madeToOrder }, product.id,
        ),
      ]);
      return { ingredients, details };
    },
    onSuccess: ({ ingredients, details }) => {
      const offline = ingredients.offline || details.offline;
      toast.success(offline ? 'Recipe saved offline — will sync when server is back' : 'Recipe saved — cost price recalculated');
      const newCost = (ingredients.data as any)?.cost_price;
      setProduct((p: any) => p ? { ...p, ...(newCost != null ? { cost_price: newCost } : {}), made_to_order: madeToOrder } : p);
      qc.invalidateQueries({ queryKey: ['product-ingredients', product?.id] });
      qc.invalidateQueries({ queryKey: ['products'] });
      qc.invalidateQueries({ queryKey: ['pos-products'] });
    },
    onError: (e: any) => toast.error(extractErrorMessage(e) || 'Failed to save recipe'),
  });

  // Inject print styles once and render the printable recipe into a portal —
  // same house pattern as BarcodeLabelsPage's window.print() flow.
  useEffect(() => {
    const style = document.createElement('style');
    style.id = 'recipe-print-style';
    style.textContent = `
      @media print {
        /* Only the recipe prints. The portal is display:none on screen, so it has to be
           shown here (hiding the rest by visibility alone printed a blank page). */
        body > *:not(#recipe-print-portal) { display: none !important; }
        #recipe-print-portal { display: block !important; padding: 10mm !important; background: white !important; }
      }
    `;
    if (!document.getElementById('recipe-print-style')) {
      document.head.appendChild(style);
    }
    return () => { document.getElementById('recipe-print-style')?.remove(); };
  }, []);

  const printPortal = createPortal(
    <div id="recipe-print-portal" style={{ display: 'none' }}>
      {product && (
        <div style={{ fontFamily: 'sans-serif', color: '#111' }}>
          <div style={{ display: 'flex', gap: '6mm', alignItems: 'flex-start', borderBottom: '0.5mm solid #333', paddingBottom: '4mm', marginBottom: '4mm' }}>
            {image && <img src={image} alt={product.name} style={{ width: '30mm', height: '30mm', objectFit: 'cover', border: '0.3mm solid #ccc' }} />}
            <div>
              <h1 style={{ fontSize: '16pt', margin: 0 }}>{product.name}</h1>
              <p style={{ fontSize: '9pt', color: '#666', margin: '1mm 0 0' }}>SKU: {product.sku}</p>
              {description && <p style={{ fontSize: '9pt', marginTop: '2mm', whiteSpace: 'pre-wrap' }}>{description}</p>}
            </div>
          </div>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '9pt' }}>
            <thead>
              <tr>
                {['Ingredient', 'Cost/unit', 'Qty used', 'Line cost'].map(h => (
                  <th key={h} style={{ textAlign: h === 'Ingredient' ? 'left' : 'right', borderBottom: '0.3mm solid #333', padding: '1.5mm' }}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map(r => (
                <tr key={r.ingredient_id}>
                  <td style={{ padding: '1.5mm', borderBottom: '0.2mm solid #ddd' }}>{r.name}{r.sku ? <span style={{ color: '#999' }}> ({r.sku})</span> : null}</td>
                  <td style={{ padding: '1.5mm', textAlign: 'right', borderBottom: '0.2mm solid #ddd' }}>{formatCost(r.cost_price)}</td>
                  <td style={{ padding: '1.5mm', textAlign: 'right', borderBottom: '0.2mm solid #ddd' }}>{r.quantity}{r.unit_abbreviation ? ` ${r.unit_abbreviation}` : ''}</td>
                  <td style={{ padding: '1.5mm', textAlign: 'right', borderBottom: '0.2mm solid #ddd' }}>{format(r.quantity * r.cost_price)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div style={{ display: 'flex', gap: '8mm', marginTop: '5mm', fontSize: '10pt' }}>
            <p><strong>Recipe Cost:</strong> {format(calculatedCost)}</p>
            <p><strong>Selling Price:</strong> {format(sellingPrice)}</p>
            <p><strong>GP %:</strong> {margin.toFixed(1)}%</p>
          </div>
        </div>
      )}
    </div>,
    document.body
  );

  return (
    // Wide screen: the product and its ingredients on the left; its description,
    // picture and profit beside them.
    <div className="grid grid-cols-1 xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)] gap-6 items-start">
      {printPortal}

      <div className={`space-y-6 min-w-0 ${product ? '' : 'xl:col-span-2'}`}>
      {/* Product picker */}
      <div className="bg-white rounded-lg border border-gray-100 shadow-sm p-5 space-y-4">
        <h2 className="font-semibold text-gray-700 text-sm">Product</h2>
        {product ? (
          <div className="flex items-center gap-3 p-3 bg-blue-50 border border-blue-200 rounded-md">
            <div className="flex-1">
              <div className="flex items-center gap-2">
                <p className="font-semibold text-gray-900 text-sm">{product.name}</p>
                {madeToOrder && (
                  <span className="inline-flex items-center gap-1 text-[10px] font-semibold px-1.5 py-0.5 rounded-full bg-orange-100 text-orange-700">
                    Made on Order
                  </span>
                )}
              </div>
              <p className="text-xs text-gray-400 font-mono">{product.sku}</p>
              <label className="flex items-center gap-1.5 text-xs text-gray-600 mt-1.5 select-none cursor-pointer">
                <input
                  type="checkbox"
                  checked={madeToOrder}
                  onChange={e => setMadeToOrder(e.target.checked)}
                  className="w-3.5 h-3.5 rounded border-gray-300 text-blue-600 focus:ring-blue-500"
                />
                Made on Order — always available while ingredients last, deducted from stock instead of this product's own
              </label>
            </div>
            <button
              type="button"
              onClick={() => window.print()}
              title="Print Recipe"
              className="flex items-center gap-1.5 text-xs font-semibold px-3 py-1.5 border border-gray-200 rounded-md hover:bg-gray-50"
            >
              <Printer size={13} /> Print Recipe
            </button>
            <button
              type="button"
              onClick={() => setCopyPickerOpen(o => !o)}
              title="Copy Recipe From..."
              className="flex items-center gap-1.5 text-xs font-semibold px-3 py-1.5 border border-gray-200 rounded-md hover:bg-gray-50"
            >
              <Copy size={13} /> Copy Recipe
            </button>
            <button type="button" onClick={() => selectProduct(null)} aria-label="Choose another product" title="Choose another product" className="text-gray-300 hover:text-red-500">
              <X size={14} />
            </button>
          </div>
        ) : (
          <ProductSearch
            label="Search product to define ingredients for"
            placeholder="Product name, SKU or barcode..."
            onSelect={selectProduct}
            forceMadeToOrder
          />
        )}
        {product && copyPickerOpen && (
          <ProductSearch
            label="Search the product whose recipe you want to copy from"
            placeholder="Product name, SKU or barcode..."
            onSelect={copyFrom}
          />
        )}
      </div>

      {product && (
          /* Ingredient list */
          <div className="bg-white rounded-lg border border-gray-100 shadow-sm p-5 space-y-4">
            <div className="flex items-center justify-between">
              <h2 className="font-semibold text-gray-700 text-sm">Ingredients</h2>
              {isFetching && <Loader2 size={14} className="animate-spin text-gray-400" />}
            </div>

            <IngredientSearch
              label="Search & add ingredient"
              placeholder="Ingredient name or SKU..."
              onSelect={addIngredient}
            />

            {rows.length > 0 ? (
              <div className="border border-gray-100 rounded-md overflow-x-auto">
                <table className="w-full min-w-[600px] text-sm">
                  <thead className="bg-gray-50">
                    <tr>
                      <th className="px-3 py-2 text-left text-xs font-semibold text-gray-500">Ingredient</th>
                      <th className="px-3 py-2 text-right text-xs font-semibold text-gray-500 w-24">Cost/unit</th>
                      <th className="px-3 py-2 text-right text-xs font-semibold text-gray-500 w-24">Qty used</th>
                      <th className="px-3 py-2 text-right text-xs font-semibold text-gray-500 w-24">Line cost</th>
                      <th className="w-8"></th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-50">
                    {rows.map(r => (
                      <tr key={r.ingredient_id} className="hover:bg-gray-50">
                        <td className="px-3 py-2.5">
                          <p className="font-medium text-gray-800">{r.name}</p>
                          <p className="text-xs text-gray-400 font-mono">{r.sku}</p>
                        </td>
                        <td className="px-3 py-2.5 text-right text-gray-500">
                          {formatCost(r.cost_price)}
                          {r.unit_abbreviation && <span className="text-gray-400">/{r.unit_abbreviation}</span>}
                        </td>
                        <td className="px-3 py-2.5 text-right">
                          <div className="flex items-center justify-end gap-1.5">
                            <input
                              type="number"
                              min="0.001"
                              step="any"
                              value={r.quantity}
                              onChange={e => updateQty(r.ingredient_id, e.target.value)}
                              className="w-20 text-right border border-gray-200 rounded px-2 py-1 text-sm focus:outline-none focus:ring-1 focus:ring-blue-500"
                            />
                            {r.unit_abbreviation && (
                              <span className="text-xs text-gray-400 font-semibold w-8 text-left" title={r.unit_name}>{r.unit_abbreviation}</span>
                            )}
                          </div>
                        </td>
                        <td className="px-3 py-2.5 text-right font-semibold text-gray-800">{format(r.quantity * r.cost_price)}</td>
                        <td className="px-2 py-2.5">
                          <button type="button" onClick={() => removeRow(r.ingredient_id)} className="text-gray-300 hover:text-red-500 transition-colors">
                            <X size={14} />
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="text-sm text-gray-300 italic text-center py-4">No ingredients added yet</p>
            )}
          </div>
      )}
      </div>

      {product && (
        <div className="space-y-6 min-w-0">
          {/* Item Description */}
          <div className="bg-white rounded-lg border border-gray-100 shadow-sm p-5 space-y-3">
            <div className="flex items-center justify-between">
              <h2 className="font-semibold text-gray-700 text-sm">Item Description</h2>
              {description && (
                <button type="button" onClick={() => setDescription('')} className="text-xs text-gray-400 hover:text-red-500">
                  Clear
                </button>
              )}
            </div>
            <textarea
              value={description}
              onChange={e => setDescription(e.target.value)}
              rows={4}
              placeholder="Notes shown on the printed recipe..."
              className="w-full border border-gray-200 rounded-md px-3 py-2 text-sm bg-gray-50 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 resize-none"
            />
          </div>

          {/* Item Image */}
          <div className="bg-white rounded-lg border border-gray-100 shadow-sm p-5 space-y-3">
            <h2 className="font-semibold text-gray-700 text-sm">Item Image</h2>
            <div className="flex items-center gap-4">
              <div className="w-24 h-24 rounded-md border border-gray-200 bg-gray-50 flex items-center justify-center overflow-hidden flex-shrink-0">
                {image
                  ? <img src={image} alt={product.name} className="w-full h-full object-cover" />
                  : <ImageIcon size={28} className="text-gray-300" />}
              </div>
              <div className="flex flex-col gap-2">
                <input ref={fileInputRef} type="file" accept="image/*" className="hidden" onChange={handleImageChange} />
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="text-xs font-semibold px-3 py-1.5 border border-gray-200 rounded-md hover:bg-gray-50"
                >
                  Load Picture
                </button>
                {image && (
                  <button
                    type="button"
                    onClick={() => setImage(null)}
                    className="text-xs font-semibold px-3 py-1.5 border border-red-200 text-red-600 rounded-md hover:bg-red-50"
                  >
                    Delete Picture
                  </button>
                )}
              </div>
            </div>
          </div>

          {/* Profit summary */}
          <div className="bg-white rounded-lg border border-emerald-100 shadow-sm p-5">
            <h2 className="font-semibold text-gray-700 text-sm mb-3 flex items-center gap-2">
              <TrendingUp size={15} className="text-emerald-600" /> Cost &amp; Profit
            </h2>
            <div className="grid grid-cols-2 md:grid-cols-4 xl:grid-cols-2 gap-3">
              <div className="bg-gray-50 rounded-lg p-3">
                <p className="text-xs text-gray-400">Recipe Cost</p>
                <p className="text-base font-bold text-gray-800">{format(calculatedCost)}</p>
              </div>
              <div className="bg-gray-50 rounded-lg p-3">
                <p className="text-xs text-gray-400">Selling Price</p>
                <p className="text-base font-bold text-gray-800">{format(sellingPrice)}</p>
              </div>
              <div className={`rounded-lg p-3 ${profit >= 0 ? 'bg-emerald-50' : 'bg-red-50'}`}>
                <p className="text-xs text-gray-400">Profit / unit</p>
                <p className={`text-base font-bold ${profit >= 0 ? 'text-emerald-700' : 'text-red-700'}`}>{format(profit)}</p>
              </div>
              <div className={`rounded-lg p-3 ${profit >= 0 ? 'bg-emerald-50' : 'bg-red-50'}`}>
                <p className="text-xs text-gray-400">GP %</p>
                <p className={`text-base font-bold ${profit >= 0 ? 'text-emerald-700' : 'text-red-700'}`}>{margin.toFixed(1)}%</p>
              </div>
            </div>
            <p className="text-xs text-gray-400 mt-3">
              Saving will set this product's cost price to the calculated cost above, so profit reports across the app stay accurate.
            </p>
            <button
              type="button"
              onClick={() => saveMutation.mutate()}
              disabled={saveMutation.isPending || rows.length === 0}
              className="w-full mt-4 bg-blue-600 hover:bg-blue-700 text-white font-bold py-3 rounded-md flex items-center justify-center gap-2 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
            >
              {saveMutation.isPending
                ? <><Loader2 size={16} className="animate-spin" /> Saving...</>
                : <><BookOpen size={16} /> Save Recipe & Recalculate Cost</>
              }
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function CaseBreakingPanel({ warehouseId, warehouseCard }: {
  warehouseId: number | '';
  /** The warehouse picker, above the cases waiting to be broken. */
  warehouseCard: ReactNode;
}) {
  const qc = useQueryClient();
  const [caseProduct, setCaseProduct] = useState<any>(null);
  const [casesToBreak, setCasesToBreak] = useState('1');
  const [setupUnit, setSetupUnit] = useState<any>(null);
  const [setupQty, setSetupQty] = useState('');

  const { data: caseUnit, isFetching } = useQuery({
    queryKey: ['product-case-unit', caseProduct?.id],
    queryFn: () => productsApi.getCaseUnit(caseProduct.id).then(r => r.data?.data ?? null),
    enabled: !!caseProduct?.id,
  });

  // Products received as "Bulk" on a goods receipt (see PurchasesPage) that
  // still have stock on hand — i.e. sealed cases waiting to be broken. A
  // product drops off this list on its own once it's fully broken down.
  const { data: pendingBreaks, isLoading: pendingLoading } = useQuery({
    queryKey: ['pending-case-breaks'],
    queryFn: () => productsApi.pendingCaseBreaks().then(r => r.data?.data ?? []),
    refetchInterval: 60000,
  });

  const selectCaseProduct = (p: any) => {
    setCaseProduct(p);
    setCasesToBreak('1');
    setSetupUnit(null);
    setSetupQty('');
  };

  // The case's "contents" is stored in its own dedicated product_case_units
  // row: the case product -> the individual unit product it unpacks into,
  // plus how many units are in one case.
  const unitDef = caseUnit
    ? { product_id: caseUnit.unit_product_id, name: caseUnit.unit_product?.name ?? '', sku: caseUnit.unit_product?.sku ?? '', unitsPerCase: parseFloat(caseUnit.units_per_case) }
    : null;

  const saveDefinitionMutation = useMutation({
    mutationFn: () => {
      if (!setupUnit) throw new Error('Select the individual product this case breaks into');
      const qty = parseFloat(setupQty);
      if (!qty || qty <= 0) throw new Error('Enter how many units are in one case');
      return productsApi.setCaseUnit(caseProduct.id, { unit_product_id: setupUnit.id, units_per_case: qty });
    },
    onSuccess: () => {
      toast.success('Case definition saved');
      qc.invalidateQueries({ queryKey: ['product-case-unit', caseProduct?.id] });
      setSetupUnit(null);
      setSetupQty('');
    },
    onError: (e: any) => toast.error(extractErrorMessage(e) || 'Failed to save case definition'),
  });

  const breakMutation = useMutation({
    mutationFn: async (): Promise<{ offline: boolean }> => {
      if (!warehouseId) throw new Error('Select a warehouse');
      if (!unitDef) throw new Error('Define what this case contains first');
      const cases = parseFloat(casesToBreak);
      if (!cases || cases <= 0) throw new Error('Enter how many cases to break');
      const unitsProduced = cases * unitDef.unitsPerCase;

      // One production run on the server: the cases off, the units on, checked
      // first. As two separate adjustments, the cases' side stopped at 0 while
      // the units were still added — breaking cases that weren't there made
      // stock out of nothing. Queued only when the server can't be reached.
      const payload = {
        warehouse_id: warehouseId,
        product_id: unitDef.product_id,
        quantity: unitsProduced,
        ingredients: [],
        products: [{ product_id: caseProduct.id, quantity: cases }],
        notes: `Case break — ${cases} case(s) of ${caseProduct.name}`,
      };
      const result = await offlineMutate(() => productionApi.record(payload), 'production', 'record', payload);
      return { offline: result.offline };
    },
    onSuccess: (result) => {
      if (result.offline) toast.success('Case break saved offline - will sync when server is back');
      else {
        toast.success('Case broken — stock updated');
        qc.invalidateQueries({ queryKey: ['inventory'] });
        qc.invalidateQueries({ queryKey: ['inventory-low-count'] });
        qc.invalidateQueries({ queryKey: ['inventory-out-count'] });
        qc.invalidateQueries({ queryKey: ['pos-products'] });
        qc.invalidateQueries({ queryKey: ['products'] });
        qc.invalidateQueries({ queryKey: ['pending-case-breaks'] });
      }
      setCasesToBreak('1');
    },
    onError: (e: any) => toast.error(extractErrorMessage(e) || 'Case break failed'),
  });

  // For a line marked "Bulk" by mistake at receiving — it's really just a
  // normal sellable item, not a case that unpacks into something smaller —
  // clear it off this list without needing a (nonsensical) case definition.
  const dismissMutation = useMutation({
    mutationFn: (productId: number) => productsApi.dismissBulkFlag(productId),
    onSuccess: () => {
      toast.success('Removed from pending bulk breaks');
      qc.invalidateQueries({ queryKey: ['pending-case-breaks'] });
    },
    onError: (e: any) => toast.error(e.response?.data?.message || 'Failed to remove'),
  });

  const unitsProduced = unitDef ? (parseFloat(casesToBreak) || 0) * unitDef.unitsPerCase : 0;

  return (
    // Wide screen: the cases waiting on the left, the one being broken beside them.
    <div className="grid grid-cols-1 xl:grid-cols-2 gap-6 items-start">
      <div className="space-y-6 min-w-0">
      {warehouseCard}
      <div className="bg-white rounded-lg border border-gray-100 shadow-sm p-5 space-y-3">
        <h2 className="font-semibold text-gray-700 text-sm flex items-center gap-1.5">
          <PackageOpen size={15} className="text-amber-500" /> Pending Bulk Breaks
        </h2>
        {pendingLoading ? (
          <div className="flex justify-center py-4"><Loader2 size={18} className="animate-spin text-gray-400" /></div>
        ) : !pendingBreaks || pendingBreaks.length === 0 ? (
          <p className="text-xs text-gray-400">No bulk/case stock waiting to be broken. Cases marked "Bulk" when a supplier order is received will show up here.</p>
        ) : (
          <div className="space-y-2">
            {pendingBreaks.map((p: any) => (
              <div
                key={p.id}
                className={`w-full flex items-center gap-1.5 p-2 rounded-md border transition-colors ${
                  caseProduct?.id === p.id ? 'bg-blue-50 border-blue-300' : 'bg-amber-50/60 border-amber-200 hover:bg-amber-50'
                }`}
              >
                <button
                  type="button"
                  onClick={() => selectCaseProduct(p)}
                  className="flex-1 min-w-0 flex items-center justify-between gap-3 p-1 text-left"
                >
                  <div className="min-w-0">
                    <p className="font-semibold text-gray-900 text-sm truncate">{p.name}</p>
                    <p className="text-xs text-gray-400 font-mono">{p.sku}</p>
                  </div>
                  <div className="flex-shrink-0 text-right">
                    <p className="text-sm font-bold text-amber-700">{p.on_hand} on hand</p>
                    <p className="text-xs text-gray-400">{p.case_unit ? 'Ready to break' : 'Needs setup'}</p>
                  </div>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    if (confirm(`Remove "${p.name}" from Pending Bulk Breaks? It's still just a normal product — this only clears the "Bulk" flag, it won't touch its stock. It'll reappear if received as Bulk again.`)) {
                      dismissMutation.mutate(p.id);
                    }
                  }}
                  disabled={dismissMutation.isPending}
                  title="Not a case — remove from this list"
                  className="flex-shrink-0 w-7 h-7 flex items-center justify-center rounded-md text-gray-300 hover:text-red-500 hover:bg-red-50 transition-colors disabled:opacity-50"
                >
                  <X size={14} />
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
      </div>

      <div className="space-y-6 min-w-0">
      <div className="bg-white rounded-lg border border-gray-100 shadow-sm p-5 space-y-4">
        <h2 className="font-semibold text-gray-700 text-sm">Case / Bulk Product</h2>
        {caseProduct ? (
          <div className="flex items-center gap-3 p-3 bg-blue-50 border border-blue-200 rounded-md">
            <div className="flex-1">
              <p className="font-semibold text-gray-900 text-sm">{caseProduct.name}</p>
              <p className="text-xs text-gray-400 font-mono">{caseProduct.sku}</p>
            </div>
            <button type="button" onClick={() => selectCaseProduct(null)} className="text-gray-300 hover:text-red-500">
              <X size={14} />
            </button>
          </div>
        ) : (
          <ProductSearch
            label="Search the case / bulk product you want to break down"
            placeholder="e.g. Coca-Cola 330ml Case of 24..."
            onSelect={selectCaseProduct}
          />
        )}
      </div>

      {caseProduct && isFetching && (
        <div className="flex justify-center py-6"><Loader2 size={20} className="animate-spin text-gray-400" /></div>
      )}

      {caseProduct && !isFetching && !unitDef && (
        <div className="bg-white rounded-lg border border-amber-200 shadow-sm p-5 space-y-4">
          <div>
            <h2 className="font-semibold text-gray-700 text-sm">Define what this case contains</h2>
            <p className="text-xs text-gray-400 mt-0.5">One-time setup — how many individual units are in one {caseProduct.name}?</p>
          </div>
          {setupUnit ? (
            <div className="flex items-center gap-3 p-3 bg-blue-50 border border-blue-200 rounded-md">
              <div className="flex-1">
                <p className="font-semibold text-gray-900 text-sm">{setupUnit.name}</p>
                <p className="text-xs text-gray-400 font-mono">{setupUnit.sku}</p>
              </div>
              <button type="button" onClick={() => setSetupUnit(null)} className="text-gray-300 hover:text-red-500"><X size={14} /></button>
            </div>
          ) : (
            <ProductSearch
              label="Search the individual product inside the case"
              placeholder="e.g. Coca-Cola 330ml..."
              onSelect={(p) => { if (p.id === caseProduct.id) { toast.error('A case cannot contain itself'); return; } setSetupUnit(p); }}
            />
          )}
          <div>
            <label className="text-xs font-semibold text-gray-600 mb-1 block">Units per case</label>
            <input
              type="number"
              min="1"
              step="1"
              value={setupQty}
              onChange={e => setSetupQty(e.target.value)}
              placeholder="e.g. 24"
              className="border border-gray-200 rounded-md px-3 py-2 text-sm bg-gray-50 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 w-32"
            />
          </div>
          <button
            type="button"
            onClick={() => saveDefinitionMutation.mutate()}
            disabled={saveDefinitionMutation.isPending || !setupUnit || !setupQty}
            className="w-full bg-blue-600 hover:bg-blue-700 text-white font-bold py-2.5 rounded-md flex items-center justify-center gap-2 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
          >
            {saveDefinitionMutation.isPending ? <><Loader2 size={16} className="animate-spin" /> Saving...</> : <><Save size={16} /> Save Case Definition</>}
          </button>
        </div>
      )}

      {caseProduct && unitDef && (
        <div className="bg-white rounded-lg border border-emerald-100 shadow-sm p-5 space-y-4">
          <p className="text-sm text-gray-700">
            1 case of <strong>{caseProduct.name}</strong> = <strong>{unitDef.unitsPerCase}</strong> × {unitDef.name}
          </p>
          <div>
            <label className="text-xs font-semibold text-gray-600 mb-1 block">Cases to break</label>
            <input
              type="number"
              min="1"
              step="1"
              value={casesToBreak}
              onChange={e => setCasesToBreak(e.target.value)}
              className="border border-gray-200 rounded-md px-3 py-2 text-sm bg-gray-50 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 w-32"
            />
          </div>
          <div className="flex items-center gap-3 text-sm bg-gray-50 rounded-md p-3">
            <span className="text-gray-500">− {casesToBreak || 0} × {caseProduct.name}</span>
            <ChevronRight size={16} className="text-gray-300" />
            <span className="font-semibold text-emerald-700">+ {unitsProduced} × {unitDef.name}</span>
          </div>
          <button
            type="button"
            onClick={() => breakMutation.mutate()}
            disabled={breakMutation.isPending || !warehouseId || !casesToBreak}
            className="w-full bg-emerald-600 hover:bg-emerald-700 text-white font-bold py-3 rounded-md flex items-center justify-center gap-2 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
          >
            {breakMutation.isPending ? <><Loader2 size={16} className="animate-spin" /> Breaking...</> : <><PackageOpen size={16} /> Break Case</>}
          </button>
        </div>
      )}
      </div>
    </div>
  );
}

// ── Record Production ───────────────────────────────────────────────────────
// A batch of a finished product: its recipe's ingredients (filled in, editable,
// checked against this warehouse's stock), plus any other ingredients or stock
// items (e.g. packaging) it used. The server checks and moves it all at once
// (ProductionController): ingredients and materials off, finished goods on.

interface RunLine {
  ingredient_id: number;
  name: string;
  sku?: string;
  unit?: string | null;
  cost_price: number;
  /** From the recipe, per item made; null for an ingredient added by hand. */
  per_unit: number | null;
  /** What this batch used, as typed — only once typed by hand (edited). */
  used: string;
  edited: boolean;
}

interface RunMaterial { product_id: number; name: string; sku: string; cost_price: number; quantity: string; in_stock: number }

/** A product or an ingredient as the pickers hand it over (the list endpoints' rows). */
interface PickedProduct { id: number; name: string; sku?: string; cost_price?: number | string | null; total_stock?: number | string | null; made_to_order?: boolean }
interface PickedIngredient { id: number; name: string; sku?: string; cost_price?: number | string | null; unit?: { abbreviation?: string } | null }

/** GET /production/plan: the recipe for one item, and stock at the warehouse. */
interface ProductionPlan {
  product_id: number;
  in_stock: number | string | null;
  lines: { ingredient_id: number; name: string; sku?: string; unit?: string | null; cost_price: number | string; per_unit: number | string }[];
  /** Every ingredient asked about (recipe + added by hand), by id. */
  stock: Record<number, number | string | null>;
}

/** POST /production: what was taken off and what was added. */
interface RunMove { name: string; before: number; after: number; unit?: string | null }
interface RunResult { reference: string; product: RunMove & { quantity: number }; ingredients: RunMove[]; products: RunMove[]; total_cost: number; unit_cost: number }

const qtyText = (n: number) => String(Math.round(n * 1000) / 1000);

function ProductionRunPanel({ warehouseId, warehouseCard, onOpenRecipe }: {
  warehouseId: number | '';
  /** The warehouse picker, first of the steps. */
  warehouseCard: ReactNode;
  onOpenRecipe: (productId: number) => void;
}) {
  const qc = useQueryClient();
  const { format } = useCurrencyStore();
  const [product, setProduct] = useState<PickedProduct | null>(null);
  const [batch, setBatch] = useState('');
  const [lines, setLines] = useState<RunLine[]>([]);
  const [materials, setMaterials] = useState<RunMaterial[]>([]);
  const [showMaterials, setShowMaterials] = useState(false);
  const [notes, setNotes] = useState('');
  const [last, setLast] = useState<RunResult | null>(null);
  const loadedFor = useRef<number | null>(null);

  const batchQty = parseFloat(batch);
  const validBatch = batchQty > 0;

  // The recipe, and what each ingredient (recipe + added by hand) has in stock at this warehouse.
  const productId = product?.id;
  const extraIds = lines.filter(l => l.per_unit === null).map(l => l.ingredient_id);
  const { data: plan, isFetching: planLoading } = useQuery({
    queryKey: ['production-plan', productId, warehouseId, extraIds.join(',')],
    queryFn: () => productionApi.plan({ product_id: Number(productId), warehouse_id: Number(warehouseId), ingredient_ids: extraIds })
      .then(r => r.data?.data as ProductionPlan),
    enabled: !!productId && !!warehouseId,
  });

  // The recipe fills the ingredients in, once per product chosen.
  useEffect(() => {
    if (!plan || !product || loadedFor.current === product.id || plan.product_id !== product.id) return;
    loadedFor.current = product.id;
    setLines((plan.lines ?? []).map(l => ({
      ingredient_id: l.ingredient_id, name: l.name, sku: l.sku, unit: l.unit, cost_price: Number(l.cost_price) || 0,
      per_unit: Number(l.per_unit), used: '', edited: false,
    })));
  }, [plan, product]);

  const selectProduct = (p: PickedProduct | null) => {
    if (p?.made_to_order) {
      toast.error(`"${p.name}" is Made on Order — each sale takes its ingredients off stock, so it isn't made in batches here. To make it in batches, untick Made on Order on its recipe (Ingredients & Cost).`, { duration: 7000 });
      return;
    }
    setProduct(p);
    setBatch('');
    setLines([]);
    setMaterials([]);
    loadedFor.current = null;
    setLast(null);
  };

  const usedOf = (l: RunLine): number => (l.edited ? parseFloat(l.used) : (l.per_unit ?? 0) * (validBatch ? batchQty : 0));
  const stockOf = (id: number): number | null => {
    const v = plan?.stock?.[id];
    return v === undefined || v === null ? null : Number(v);
  };

  const addIngredient = (i: PickedIngredient) => {
    if (lines.some(l => l.ingredient_id === i.id)) { toast.error(`${i.name} is already on the list`); return; }
    setLines(prev => [...prev, {
      ingredient_id: i.id, name: i.name, sku: i.sku, unit: i.unit?.abbreviation ?? null, cost_price: Number(i.cost_price) || 0,
      per_unit: null, used: '', edited: true,
    }]);
  };

  const addMaterial = (p: PickedProduct) => {
    if (p?.made_to_order) { toast.error(`"${p.name}" is Made on Order — it holds no stock to use. Add its ingredients instead.`); return; }
    if (product && p.id === product.id) { toast.error(`${p.name} can't be used to make itself`); return; }
    if (materials.some(m => m.product_id === p.id)) { toast.error(`${p.name} is already on the list`); return; }
    setMaterials(prev => [...prev, { product_id: p.id, name: p.name, sku: p.sku ?? '', cost_price: Number(p.cost_price) || 0, quantity: '', in_stock: Number(p.total_stock ?? 0) }]);
  };

  const rows = lines.map(l => {
    const used = usedOf(l);
    const stock = stockOf(l.ingredient_id);
    return { ...l, usedQty: used, stock, short: stock !== null && used > stock + 0.0000001 ? used - stock : 0, invalid: l.edited && !(used > 0) };
  });
  const usedRows = rows.filter(r => r.usedQty > 0);
  const materialRows = materials.map(m => ({ ...m, qty: parseFloat(m.quantity) }));
  const shortRows = rows.filter(r => r.short > 0);
  const invalidRow = rows.find(r => r.invalid) ?? null;
  const invalidMaterial = materialRows.find(m => !(m.qty > 0)) ?? null;
  const cost = usedRows.reduce((s, r) => s + r.usedQty * r.cost_price, 0) + materialRows.reduce((s, m) => s + (m.qty > 0 ? m.qty * m.cost_price : 0), 0);
  const nothingUsed = usedRows.length === 0 && materialRows.length === 0;

  const blocker = !warehouseId ? 'Choose the warehouse first.'
    : !product ? 'Choose the product you made.'
    : !validBatch ? 'Enter how many you made.'
    : invalidRow ? `Enter how much ${invalidRow.name} was used (or remove it).`
    : invalidMaterial ? `Enter how many ${invalidMaterial.name} were used (or remove it).`
    : nothingUsed ? 'Add the ingredients this batch used.'
    : shortRows.length ? `Not enough ${shortRows.map(r => r.name).join(', ')} here — add stock on the Ingredients page first, or change the amounts.`
    : null;

  const record = useMutation({
    mutationFn: () => {
      if (!product) throw new Error('Choose the product you made.');
      const payload = {
        warehouse_id: Number(warehouseId),
        product_id: product.id,
        quantity: batchQty,
        notes: notes.trim() || null,
        ingredients: usedRows.map(r => ({ ingredient_id: r.ingredient_id, quantity: Math.round(r.usedQty * 1000) / 1000 })),
        products: materialRows.map(m => ({ product_id: m.product_id, quantity: m.qty })),
      };
      return offlineMutate(() => productionApi.record(payload), 'production', 'record', payload);
    },
    onSuccess: (result) => {
      if (result.offline) {
        toast.success('Saved offline — it will be recorded when the server is back');
      } else {
        const body = result.data?.data as { message?: string; data?: RunResult } | undefined;
        toast.success(`${body?.message ?? 'Production recorded'} — stock updated`);
        setLast(body?.data ?? null);
      }
      for (const key of ['production-plan', 'ingredients', 'ingredient-search', 'inventory', 'inventory-low-count', 'inventory-out-count', 'products', 'pos-products', 'production-products']) {
        qc.invalidateQueries({ queryKey: [key] });
      }
      setProduct(null);
      setBatch('');
      setLines([]);
      setMaterials([]);
      setNotes('');
      setShowMaterials(false);
      loadedFor.current = null;
    },
    onError: (e) => toast.error(extractErrorMessage(e) || 'Production failed', { duration: 8000 }),
  });

  const field = 'border border-gray-200 rounded-md px-3 py-2 text-sm bg-gray-50 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 transition-colors';
  const inStockHere = plan && product && plan.product_id === product.id ? Number(plan.in_stock ?? 0) : null;

  return (
    <>
      {last && (
        <div className="bg-emerald-50 border border-emerald-200 rounded-lg p-4 text-sm text-emerald-900 space-y-1" role="status">
          <p className="font-bold">
            Recorded {last.reference}: +{qtyText(last.product.quantity)} × {last.product.name}
            <span className="font-normal"> (in stock: {qtyText(last.product.before)} → {qtyText(last.product.after)})</span>
          </p>
          {(last.ingredients ?? []).length > 0 && (
            <p>Taken off: {last.ingredients.map(i => `${i.name} ${qtyText(i.before)} → ${qtyText(i.after)}${i.unit ? ` ${i.unit}` : ''}`).join(' · ')}</p>
          )}
          {(last.products ?? []).length > 0 && (
            <p>Stock items used: {last.products.map(p => `${p.name} ${qtyText(p.before)} → ${qtyText(p.after)}`).join(' · ')}</p>
          )}
          <p className="text-emerald-700">Cost {format(last.total_cost)} — {format(last.unit_cost)} each</p>
        </div>
      )}

      {/* Wide screen: the steps on the left, the notes and Record beside them. */}
      <div className="grid grid-cols-1 xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)] gap-6 items-start">
      <div className="space-y-6 min-w-0">
      {warehouseCard}

      {/* 1. What was made */}
      <div className="bg-white rounded-lg border border-blue-100 shadow-sm p-5 space-y-4">
        <h2 className="font-semibold text-gray-700 text-sm">1. What did you make?</h2>
        {product ? (
          <>
            <div className="flex items-center gap-3 p-3 bg-blue-50 border border-blue-200 rounded-md">
              <div className="flex-1 min-w-0">
                <p className="font-semibold text-gray-900 text-sm">{product.name}</p>
                <p className="text-xs text-gray-400 font-mono">{product.sku}</p>
                {inStockHere !== null && <p className="text-xs text-gray-500 mt-0.5">In stock at this warehouse: {qtyText(inStockHere)}</p>}
              </div>
              <button type="button" onClick={() => selectProduct(null)} aria-label="Choose another product" className="text-gray-300 hover:text-red-500">
                <X size={14} />
              </button>
            </div>
            <div className="flex items-center gap-3">
              <label htmlFor="production-batch" className="text-sm font-semibold text-gray-700">How many did you make?</label>
              <input id="production-batch" type="number" min="0.001" step="any" inputMode="decimal" value={batch} autoFocus
                onChange={e => setBatch(e.target.value)} placeholder="e.g. 20"
                className="w-32 text-right border border-blue-200 rounded px-3 py-2 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-blue-500" />
            </div>
          </>
        ) : (
          <ProductSearch label="Search the product you made" placeholder="Product name, SKU or barcode..." onSelect={selectProduct} />
        )}
      </div>

      {/* 2. Ingredients used */}
      {product && (
        <div className="bg-white rounded-lg border border-gray-100 shadow-sm p-5 space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="font-semibold text-gray-700 text-sm">2. Ingredients used</h2>
            {planLoading && <Loader2 size={14} className="animate-spin text-gray-400" />}
          </div>

          {plan && plan.product_id === product.id && (plan.lines ?? []).length === 0 && (
            <div className="text-sm text-amber-800 bg-amber-50 border border-amber-200 rounded-md p-3 space-y-2">
              <p><b>{product.name}</b> has no recipe yet. Set its recipe once and its ingredients fill in here every time — or add what this batch used below.</p>
              <button type="button" onClick={() => onOpenRecipe(product.id)} className="text-xs font-semibold px-3 py-1.5 rounded-md bg-amber-600 text-white hover:bg-amber-700">
                Set its recipe
              </button>
            </div>
          )}

          {rows.length > 0 && (
            <div className="border border-gray-100 rounded-md overflow-x-auto">
              <table className="w-full min-w-[560px] text-sm">
                <thead className="bg-gray-50">
                  <tr>
                    <th className="px-3 py-2 text-left text-xs font-semibold text-gray-500">Ingredient</th>
                    <th className="px-3 py-2 text-right text-xs font-semibold text-gray-500">Recipe, each</th>
                    <th className="px-3 py-2 text-right text-xs font-semibold text-gray-500">Used</th>
                    <th className="px-3 py-2 text-right text-xs font-semibold text-gray-500">In stock here</th>
                    <th className="w-8"></th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-50">
                  {rows.map(r => (
                    <tr key={r.ingredient_id} className={r.short > 0 ? 'bg-red-50/60' : ''}>
                      <td className="px-3 py-2.5">
                        <p className="font-medium text-gray-800">{r.name}</p>
                        {r.sku && <p className="text-xs text-gray-400 font-mono">{r.sku}</p>}
                      </td>
                      <td className="px-3 py-2.5 text-right text-gray-500 whitespace-nowrap">
                        {r.per_unit === null ? <span className="text-gray-300">added</span> : <>{qtyText(r.per_unit)}{r.unit ? ` ${r.unit}` : ''}</>}
                      </td>
                      <td className="px-3 py-2.5 text-right">
                        <div className="flex items-center justify-end gap-1.5">
                          <input
                            type="number" min="0" step="any" inputMode="decimal"
                            aria-label={`${r.name} used`}
                            value={r.edited ? r.used : (validBatch ? qtyText(r.usedQty) : '')}
                            placeholder={r.per_unit === null ? 'amount' : '—'}
                            onChange={e => setLines(prev => prev.map(l => l.ingredient_id === r.ingredient_id ? { ...l, used: e.target.value, edited: true } : l))}
                            className={`w-24 text-right border rounded px-2 py-1 text-sm focus:outline-none focus:ring-1 focus:ring-blue-500 ${r.invalid ? 'border-red-300' : 'border-gray-200'}`}
                          />
                          {r.unit && <span className="text-xs text-gray-400 font-semibold w-8 text-left">{r.unit}</span>}
                        </div>
                      </td>
                      <td className="px-3 py-2.5 text-right whitespace-nowrap">
                        {r.stock === null ? <span className="text-gray-300">…</span> : (
                          <>
                            <span className={r.short > 0 ? 'text-red-700 font-semibold' : 'text-gray-600'}>{qtyText(r.stock)}{r.unit ? ` ${r.unit}` : ''}</span>
                            {r.short > 0 && <p className="text-[11px] text-red-600 font-semibold">short by {qtyText(r.short)}{r.unit ? ` ${r.unit}` : ''}</p>}
                          </>
                        )}
                      </td>
                      <td className="px-2 py-2.5">
                        <button type="button" aria-label={`Remove ${r.name}`} onClick={() => setLines(prev => prev.filter(l => l.ingredient_id !== r.ingredient_id))} className="text-gray-300 hover:text-red-500">
                          <X size={14} />
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <IngredientSearch label="Add another ingredient" placeholder="Ingredient name or SKU..." onSelect={addIngredient} />
          <p className="text-xs text-gray-400">Amounts follow the recipe as you change how many you made. Type over one if this batch used a different amount.</p>
        </div>
      )}

      {/* 3. Stock items used (optional) */}
      {product && (
        <div className="bg-white rounded-lg border border-gray-100 shadow-sm p-5 space-y-4">
          {!showMaterials && materials.length === 0 ? (
            <button type="button" onClick={() => setShowMaterials(true)} className="text-sm font-semibold text-blue-600 hover:underline flex items-center gap-1.5">
              <Plus size={14} /> Also used other stock items (e.g. packaging)
            </button>
          ) : (
            <>
              <h2 className="font-semibold text-gray-700 text-sm">3. Other stock items used <span className="text-gray-400 font-normal">(optional)</span></h2>
              <ProductSearch label="Search & add a stock item" placeholder="Product name, SKU or barcode..." onSelect={addMaterial} />
              {materials.length > 0 && (
                <div className="border border-gray-100 rounded-md overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead className="bg-gray-50">
                      <tr>
                        <th className="px-3 py-2 text-left text-xs font-semibold text-gray-500">Item</th>
                        <th className="px-3 py-2 text-right text-xs font-semibold text-gray-500">Used</th>
                        <th className="px-3 py-2 text-right text-xs font-semibold text-gray-500">In stock</th>
                        <th className="w-8"></th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-50">
                      {materials.map(m => (
                        <tr key={m.product_id}>
                          <td className="px-3 py-2.5"><p className="font-medium text-gray-800">{m.name}</p><p className="text-xs text-gray-400 font-mono">{m.sku}</p></td>
                          <td className="px-3 py-2.5 text-right">
                            <input type="number" min="0" step="any" inputMode="decimal" aria-label={`${m.name} used`} value={m.quantity} placeholder="amount"
                              onChange={e => setMaterials(prev => prev.map(x => x.product_id === m.product_id ? { ...x, quantity: e.target.value } : x))}
                              className="w-24 text-right border border-gray-200 rounded px-2 py-1 text-sm focus:outline-none focus:ring-1 focus:ring-blue-500" />
                          </td>
                          <td className="px-3 py-2.5 text-right text-gray-600">{qtyText(m.in_stock)}</td>
                          <td className="px-2 py-2.5">
                            <button type="button" aria-label={`Remove ${m.name}`} onClick={() => setMaterials(prev => prev.filter(x => x.product_id !== m.product_id))} className="text-gray-300 hover:text-red-500"><X size={14} /></button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </>
          )}
        </div>
      )}
      </div>

      <div className="space-y-6 min-w-0">
      {/* Notes */}
      {product && (
        <div className="bg-white rounded-lg border border-gray-100 shadow-sm p-5">
          <label htmlFor="production-notes" className="text-xs font-semibold text-gray-600 mb-1 block">Notes (optional)</label>
          <textarea id="production-notes" value={notes} onChange={e => setNotes(e.target.value)} rows={2}
            placeholder="Batch number, who made it..." className={field + ' w-full resize-none'} />
        </div>
      )}

      {/* Summary + Record */}
      <div className="bg-white rounded-lg border border-gray-100 shadow-sm p-5 space-y-3">
        {product && validBatch && !nothingUsed && (
          <div className="text-sm text-gray-700 space-y-1">
            <p>
              <span className="text-gray-500">Uses </span>
              {[...usedRows.map(r => `${qtyText(r.usedQty)}${r.unit ? ` ${r.unit}` : ''} ${r.name}`), ...materialRows.filter(m => m.qty > 0).map(m => `${qtyText(m.qty)} × ${m.name}`)].join(', ')}
            </p>
            <p>
              <span className="text-gray-500">Makes </span><b>+{qtyText(batchQty)} × {product.name}</b>
              {inStockHere !== null && <span className="text-gray-500"> (in stock here: {qtyText(inStockHere)} → {qtyText(inStockHere + batchQty)})</span>}
            </p>
            <p className="text-gray-500">Cost {format(cost)} — {format(cost / batchQty)} each</p>
          </div>
        )}
        {blocker && product && <p className={`text-xs ${shortRows.length ? 'text-red-700 font-semibold' : 'text-gray-500'}`}>{blocker}</p>}
        <button
          type="button"
          onClick={() => record.mutate()}
          disabled={record.isPending || !!blocker}
          className="w-full bg-blue-600 hover:bg-blue-700 text-white font-bold py-3 rounded-md flex items-center justify-center gap-2 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
        >
          {record.isPending ? <><Loader2 size={16} className="animate-spin" /> Recording...</> : <><Factory size={16} /> Record Production</>}
        </button>
      </div>
      </div>
      </div>
    </>
  );
}

export default function StockProductionPage() {
  const [searchParams] = useSearchParams();
  // Deep-link from the Products page's "Recipe" row button: ?tab=recipes&product=<id>
  const deepLinkProductId = searchParams.get('product');
  const [tab, setTab] = useState<'production' | 'recipes' | 'breaking'>(
    searchParams.get('tab') === 'recipes' ? 'recipes' : 'production'
  );
  // "Set its recipe" from Record Production opens that product on Ingredients & Cost.
  const [recipeProductId, setRecipeProductId] = useState<number | null>(null);

  const [warehouseId, setWarehouseId] = useState<number | ''>('');
  const { hasPermission, hasRole } = useAuthStore();
  const canSeeReports = hasRole('admin') || hasPermission('view_reports');

  const { data: warehouses = [] } = useQuery({
    queryKey: ['warehouses'],
    queryFn: () => warehousesApi.list().then(r => r.data?.data ?? []),
    staleTime: 60000,
  });

  // Auto-select first warehouse
  const warehouseList = warehouses as { id: number; name: string }[];
  if (warehouseList.length > 0 && warehouseId === '') {
    setWarehouseId(warehouseList[0].id);
  }

  const field ='border border-gray-200 rounded-md px-3 py-2 text-sm bg-gray-50 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 transition-colors';
  const tabClass = (active: boolean) => `flex-shrink-0 whitespace-nowrap px-3 sm:px-4 py-2 text-sm font-semibold border-b-2 -mb-px transition-colors flex items-center gap-1.5 ${
    active ? 'border-blue-600 text-blue-600' : 'border-transparent text-gray-400 hover:text-gray-600'
  }`;

  const warehouseCard = (
    <div className="bg-white rounded-lg border border-gray-100 shadow-sm p-5 space-y-3">
      <h2 className="font-semibold text-gray-700 text-sm">Warehouse</h2>
      <select value={warehouseId} onChange={e => setWarehouseId(Number(e.target.value))} className={field + ' w-full'} aria-label="Warehouse">
        <option value="">Select warehouse...</option>
        {warehouseList.map(w => (
          <option key={w.id} value={w.id}>{w.name}</option>
        ))}
      </select>
    </div>
  );

  return (
    <div className="w-full space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
        <h1 className="text-2xl font-bold text-gray-900 flex items-center gap-2">
          <Factory size={22} className="text-blue-600" /> Stock Production
        </h1>
        <p className="text-gray-400 text-sm mt-0.5">
          Record a batch made from ingredients, set each product's recipe and cost, or break bulk cases into individual units.
        </p>
        </div>
        {canSeeReports && (
          <Link to="/reports?tab=Production"
            className="inline-flex items-center gap-2 border border-gray-200 bg-white hover:bg-gray-50 text-gray-700 font-semibold px-4 py-2 rounded-md text-sm transition-colors">
            <BarChart2 size={16} /> Production report
          </Link>
        )}
      </div>

      {/* Tabs — on a narrow phone the row scrolls sideways rather than pushing the page wider. */}
      <div className="flex gap-2 border-b border-gray-200 overflow-x-auto overflow-y-hidden">
        <button type="button" onClick={() => setTab('production')} className={tabClass(tab === 'production')}>
          Record Production
        </button>
        <button type="button" onClick={() => setTab('recipes')} className={tabClass(tab === 'recipes')}>
          Ingredients &amp; Cost
        </button>
        <button type="button" onClick={() => setTab('breaking')} className={tabClass(tab === 'breaking')}>
          <PackageOpen size={14} /> Break Bulk / Cases
        </button>
      </div>

      {tab === 'recipes' ? (
        <RecipesPanel
          key={recipeProductId ?? 'recipes'}
          initialProductId={recipeProductId ?? (deepLinkProductId ? Number(deepLinkProductId) : undefined)}
        />
      ) : tab === 'breaking' ? (
        <CaseBreakingPanel warehouseId={warehouseId} warehouseCard={warehouseCard} />
      ) : (
        <ProductionRunPanel warehouseId={warehouseId} warehouseCard={warehouseCard} onOpenRecipe={(id) => { setRecipeProductId(id); setTab('recipes'); }} />
      )}
    </div>
  );
}
