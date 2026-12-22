import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient, keepPreviousData } from '@tanstack/react-query';
import { productsApi, categoriesApi, brandsApi, unitsApi, inventoryApi, branchesApi, warehousesApi, weighingScalesApi } from '../api';
import type { ScaleDevice } from '../lib/hardware/scale';
import { useKitchenStations } from '../hooks/useKitchenStations';
import { db, type LocalProduct } from '../lib/db';
import { costInCurrency, useCurrencyStore } from '../stores/currencyStore';
import { Plus, Search, Edit, Package, X, Loader2, AlertTriangle, Tag, FileSpreadsheet, WifiOff, Trash2, Layers, BookOpen, Ruler, Image as ImageIcon, ChefHat, PackagePlus, PackageMinus, PackageOpen, History, WandSparkles } from 'lucide-react';
import Pagination from '../components/ui/Pagination';
import RowActionsMenu from '../components/ui/RowActionsMenu';
import BranchTag from '../components/BranchTag';
import { useShowBranchNames } from '../hooks/useBranchNames';
import { useForm } from 'react-hook-form';
import { z } from 'zod';
import { zodResolver } from '@hookform/resolvers/zod';
import toast from 'react-hot-toast';
import InventoryImportModal from '../components/inventory/InventoryImportModal';
import { useOfflineStore } from '../stores/offlineStore';
import { useAuthStore } from '../stores/authStore';
import { offlineMutate } from '../lib/offlineMutation';
import { SUPERMARKET_ENABLED } from '../lib/shops';
import { hasPart } from '../lib/edition';
import DeliveryChoice from '../components/inventory/DeliveryChoice';
import DeliveryDetails from '../components/inventory/DeliveryDetails';
import { deliveryPayload, NO_DELIVERY } from '../lib/delivery';
import IssueStockModal, { type IssueItem } from '../components/inventory/IssueStockModal';

function makeMutId() {
  return `mut-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

/**
 * A SKU like "COL-482913": the first three letters of the product's name
 * (random ones while it has none yet), then six digits.
 */
function generateSku(name?: string): string {
  const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const fromName = (name ?? '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 3);
  const prefix = fromName.length === 3
    ? fromName
    : Array.from({ length: 3 }, () => letters[Math.floor(Math.random() * letters.length)]).join('');
  const digits = Math.floor(100000 + Math.random() * 900000);
  return `${prefix}-${digits}`;
}

/**
 * A valid EAN-13 for a product without one. Never starting 0 (a scanner set
 * to read UPC-A drops a leading 0, and the code wouldn't match) or 2 (scale
 * labels start 2: the till would read it as a weight or price label).
 */
function generateBarcode(): string {
  const first = [1, 3, 4, 5, 6, 7, 8, 9][Math.floor(Math.random() * 8)];
  const digits = [first, ...Array.from({ length: 11 }, () => Math.floor(Math.random() * 10))];
  const checksum = digits.reduce((sum, d, i) => sum + d * (i % 2 === 0 ? 1 : 3), 0);
  const check = (10 - (checksum % 10)) % 10;
  return [...digits, check].join('');
}

/** Fills a SKU or barcode in for the product (ProductModal). */
function GenerateCodeButton({ what, onClick }: { what: string; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} title={`Generate a ${what}`} aria-label={`Generate a ${what}`}
      className="mt-1 flex-shrink-0 flex items-center gap-1 px-2.5 py-2 rounded-md bg-blue-50 hover:bg-blue-100 text-blue-700 text-xs font-semibold transition-colors">
      <WandSparkles size={13} /> Generate
    </button>
  );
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

// Saved products come back with null for empty text fields (barcode, PLU code,
// description, …). Editing loads the whole product as the form's defaults, and
// a field the edit form doesn't render (e.g. PLU code on a non-weighed item)
// keeps that null — so these must accept null, or validation fails on a field
// the user can't even see and the save silently does nothing.
const optionalText = z.preprocess((value) => (value === null ? undefined : value), z.string().optional());

const schema = z.object({
  name: z.string().min(1),
  // Optional, as on the server: products imported without one (Abroad's kiosk
  // list) must still save when only their name or price is changed.
  sku: optionalText,
  barcode: optionalText,
  plu_code: optionalText,
  hs_code: z.preprocess((value) => (value === null ? undefined : value), z.union([z.literal(''), z.string().regex(/^\d{4,8}$/, 'An HS code is 4 to 8 digits')]).optional()),
  selling_price: z.coerce.number().min(0),
  cost_price: z.coerce.number().min(0),
  category_id: z.preprocess((value) => value === '' || value === null ? undefined : value, z.coerce.number().positive().optional()),
  brand_id: z.preprocess((value) => value === '' || value === null ? undefined : value, z.coerce.number().positive().optional()),
  unit_id: z.preprocess((value) => value === '' || value === null ? undefined : value, z.coerce.number().positive().optional()),
  reorder_level: z.coerce.number().min(0).default(5),
  initial_quantity: z.coerce.number().min(0).default(0),
  description: optionalText,
  color: optionalText,
  image: optionalText,
  made_to_order: z.coerce.boolean().default(false),
  not_for_sale: z.coerce.boolean().default(false),
  is_taxable: z.coerce.boolean().default(true),
  sold_by_weight: z.coerce.boolean().default(false),
  scale_id: z.preprocess((value) => value === '' || value === null ? undefined : value, z.coerce.number().positive().optional()),
  kitchen_station_id: z.preprocess((value) => value === '' || value === null ? undefined : value, z.coerce.number().positive().optional()),
});

// Preset swatches shown for quick-pick — a small, print-friendly palette that
// stays legible as a tile background and as text on a category chip.
const COLOR_SWATCHES = [
  '#EF4444', '#F97316', '#F59E0B', '#EAB308', '#84CC16', '#22C55E',
  '#10B981', '#14B8A6', '#06B6D4', '#3B82F6', '#6366F1', '#8B5CF6',
  '#A855F7', '#D946EF', '#EC4899', '#64748B',
];

// Compact swatch row for category color/image — used inline in table rows
// where space doesn't allow the full ColorImagePicker used on the product
// form. Image takes priority over color, same rule as products.
function InlineColorPicker({ value, onChange, image, onImageChange }: {
  value?: string; onChange: (c: string | undefined) => void;
  image?: string; onImageChange?: (i: string | undefined) => void;
}) {
  const [uploading, setUploading] = useState(false);
  const handleFile = async (file: File | undefined) => {
    if (!file || !onImageChange) return;
    setUploading(true);
    try {
      const dataUrl = await fileToDataUrl(file);
      onImageChange(dataUrl);
      onChange(undefined);
    } catch {
      toast.error('Could not read image file');
    } finally {
      setUploading(false);
    }
  };
  return (
    <div className="flex items-center gap-2">
      <span
        className="w-7 h-7 border border-gray-200 flex-shrink-0 overflow-hidden flex items-center justify-center"
        style={!image && value ? { backgroundColor: value } : !image ? { background: 'repeating-conic-gradient(#e5e7eb 0% 25%, #fff 0% 50%) 0 0/8px 8px' } : undefined}
        title={image ? 'Image' : value || 'No color'}
      >
        {image && <img src={image} alt="" className="w-full h-full object-cover" />}
      </span>
      <div className="flex flex-wrap items-center gap-1 max-w-[220px]">
        {COLOR_SWATCHES.slice(0, 8).map((c) => (
          <button
            key={c}
            type="button"
            onClick={() => { onChange(c); onImageChange?.(undefined); }}
            title={c}
            style={{ backgroundColor: c }}
            className={`w-5 h-5 rounded-full border transition-transform hover:scale-110 ${value === c && !image ? 'border-gray-800' : 'border-white shadow-sm'}`}
          />
        ))}
        <label title="Custom color" className="w-5 h-5 rounded-full border border-white shadow-sm cursor-pointer relative overflow-hidden bg-[conic-gradient(red,yellow,lime,cyan,blue,magenta,red)]">
          <input type="color" value={value && !image ? value : '#888888'} onChange={(e) => { onChange(e.target.value); onImageChange?.(undefined); }} className="absolute inset-0 opacity-0 cursor-pointer" />
        </label>
        {image ? (
          <button type="button" onClick={() => onImageChange?.(undefined)} title="Remove image" className="flex-shrink-0 h-7 px-2.5 flex items-center gap-1 rounded-md border border-red-200 bg-red-50 text-red-600 text-xs font-semibold hover:bg-red-100 transition-colors">
            <Trash2 size={11} /> Remove image
          </button>
        ) : value ? (
          <button type="button" onClick={() => onChange(undefined)} title="Clear color" className="w-5 h-5 flex items-center justify-center text-gray-400 hover:text-red-500">
            <X size={12} />
          </button>
        ) : null}
        {onImageChange && (
          <label title="Upload a photo instead of a color" className="flex-shrink-0 h-7 px-2.5 flex items-center gap-1 rounded-md border border-blue-200 bg-blue-50 text-blue-600 text-xs font-semibold cursor-pointer hover:bg-blue-100 transition-colors">
            {uploading ? <Loader2 size={11} className="animate-spin" /> : <ImageIcon size={11} />}
            {image ? 'Change image' : 'Add image'}
            <input type="file" accept="image/*" className="hidden" onChange={(e) => handleFile(e.target.files?.[0])} />
          </label>
        )}
      </div>
    </div>
  );
}

function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

function ColorImagePicker({ color, image, onColorChange, onImageChange }: {
  color?: string; image?: string;
  onColorChange: (c: string | undefined) => void;
  onImageChange: (i: string | undefined) => void;
}) {
  const [uploading, setUploading] = useState(false);

  const handleFile = async (file: File | undefined) => {
    if (!file) return;
    setUploading(true);
    try {
      const dataUrl = await fileToDataUrl(file);
      onImageChange(dataUrl);
      onColorChange(undefined);
    } catch {
      toast.error('Could not read image file');
    } finally {
      setUploading(false);
    }
  };

  return (
    <div className="sm:col-span-2">
      <label className="text-sm font-semibold text-gray-700">Tile Color / Image</label>
      <p className="text-xs text-gray-400 mt-0.5 mb-2">Shown on the POS button — pick a color or upload an image (image takes priority)</p>
      <div className="flex items-start gap-4">
        <div className="flex-shrink-0 flex flex-col items-center gap-1.5">
          <div
            className="w-14 h-14 rounded-md border border-gray-200 flex items-center justify-center overflow-hidden bg-gray-50"
            style={!image && color ? { backgroundColor: color } : undefined}
          >
            {image ? (
              <img src={image} alt="Product tile" className="w-full h-full object-cover" />
            ) : !color ? (
              <Package size={18} className="text-gray-300" />
            ) : null}
          </div>
        </div>
        <div className="flex-1 space-y-2">
          <div className="flex flex-wrap gap-1.5">
            {COLOR_SWATCHES.map((c) => (
              <button
                key={c}
                type="button"
                onClick={() => { onColorChange(c); onImageChange(undefined); }}
                title={c}
                style={{ backgroundColor: c }}
                className={`w-6 h-6 rounded-full border-2 transition-transform hover:scale-110 ${color === c && !image ? 'border-gray-800' : 'border-white shadow-sm'}`}
              />
            ))}
            <label
              title="Custom color"
              className="w-6 h-6 rounded-full border-2 border-white shadow-sm cursor-pointer relative overflow-hidden bg-[conic-gradient(red,yellow,lime,cyan,blue,magenta,red)]"
            >
              <input
                type="color"
                value={color && !image ? color : '#888888'}
                onChange={(e) => { onColorChange(e.target.value); onImageChange(undefined); }}
                className="absolute inset-0 opacity-0 cursor-pointer"
              />
            </label>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <label className="h-8 px-3 inline-flex items-center gap-1.5 rounded-md border border-blue-200 bg-blue-50 text-blue-600 text-xs font-semibold cursor-pointer hover:bg-blue-100 transition-colors">
              {uploading ? <Loader2 size={13} className="animate-spin" /> : <ImageIcon size={13} />}
              {image ? 'Change image' : 'Add image'}
              <input
                type="file"
                accept="image/*"
                className="hidden"
                onChange={(e) => handleFile(e.target.files?.[0])}
              />
            </label>
            {image ? (
              <button
                type="button"
                onClick={() => onImageChange(undefined)}
                className="h-8 px-3 inline-flex items-center gap-1.5 rounded-md border border-red-200 bg-red-50 text-red-600 text-xs font-semibold hover:bg-red-100 transition-colors"
              >
                <Trash2 size={13} /> Remove image
              </button>
            ) : color ? (
              <button
                type="button"
                onClick={() => onColorChange(undefined)}
                className="h-8 px-3 inline-flex items-center gap-1.5 rounded-md border border-gray-200 bg-white text-gray-600 text-xs font-semibold hover:bg-gray-50 transition-colors"
              >
                <X size={13} /> Clear color
              </button>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}
type FormData = z.infer<typeof schema>;

function ProductModal({ product, onClose }: { product?: any; onClose: () => void }) {
  const qc = useQueryClient();
  const [newCatName, setNewCatName]     = useState('');
  const [addingCat, setAddingCat]       = useState(false);
  const [newBrandName, setNewBrandName] = useState('');
  const [addingBrand, setAddingBrand]   = useState(false);
  const [newUnit, setNewUnit] = useState({ name: '', abbreviation: '' });
  const [addingUnit, setAddingUnit] = useState(false);
  const isOnline = useOfflineStore((s) => s.isOnline);
  const { activeCurrency, toUsd } = useCurrencyStore();
  const rate = activeCurrency?.exchange_rate || 1;

  const { data: cats }   = useQuery({ queryKey: ['categories'], queryFn: () => categoriesApi.list().then(r => r.data?.data || []) });
  const { data: brands } = useQuery({ queryKey: ['brands'],    queryFn: () => brandsApi.list().then(r => r.data?.data || []) });
  const { data: units }  = useQuery({ queryKey: ['units'],     queryFn: () => unitsApi.list().then(r => r.data?.data || []) });
  const { data: scales } = useQuery<ScaleDevice[]>({ queryKey: ['weighing-scales'], queryFn: () => weighingScalesApi.list().then(r => r.data?.data || []) });
  const { data: stations } = useKitchenStations();
  const defaultStation = stations?.find((s) => s.is_default);

  const { register, handleSubmit, setValue, getValues, watch, formState: { errors, isSubmitting } } = useForm<FormData>({
    resolver: zodResolver(schema) as any,
    defaultValues: product ? {
      ...product,
      // Prices are always stored in USD (the base currency) — show them
      // converted into whichever currency the user currently has active,
      // so editing round-trips through the same units they were entered in.
      selling_price: parseFloat(product.selling_price || 0) * rate,
      cost_price: parseFloat(product.cost_price || 0) * rate,
      reorder_level: product.reorder_level ?? 5,
      initial_quantity: 0,
      color: product.color ?? undefined,
      image: product.image ?? undefined,
      // Older cached copies (synced before this field existed) won't have it —
      // treat as taxable, matching the backend column's default.
      is_taxable: product.is_taxable ?? true,
      sold_by_weight: product.sold_by_weight ?? false,
    } : {
      sku: generateSku(),
      barcode: generateBarcode(),
      reorder_level: 5,
      initial_quantity: 0,
      is_taxable: true,
      sold_by_weight: false,
    },
  });
  // The stations usually arrive after the form opens — select the product's own once its option is there.
  useEffect(() => { if (stations) setValue('kitchen_station_id', getValues('kitchen_station_id')); }, [stations, setValue, getValues]);
  const watchedColor = watch('color');
  const watchedSku = watch('sku');
  const watchedBarcode = watch('barcode');
  const watchedImage = watch('image');
  const watchedMadeToOrder = watch('made_to_order');
  // Stock the shop uses itself: what only matters on a till (price, tax, kitchen…) is left out.
  const notForSale = !!watch('not_for_sale');
  const watchedIsTaxable = watch('is_taxable');
  const watchedSoldByWeight = watch('sold_by_weight');

  const mutation = useMutation({
    mutationFn: async (data: FormData) => {
      // Form fields are entered in the active currency — convert back to
      // USD (the base currency the backend/db always store) before saving.
      const usdSellingPrice = toUsd(data.selling_price);
      const usdCostPrice = toUsd(data.cost_price);
      // null (not undefined) for a cleared color/image/station — undefined keys are
      // dropped from the JSON, which left the server keeping the old one.
      const payload = { ...data, color: data.color ?? null, image: data.image ?? null, kitchen_station_id: data.kitchen_station_id ?? null, selling_price: usdSellingPrice, cost_price: usdCostPrice } as Record<string, unknown>;
      const saveOffline = async () => {
        if (product) {
          await db.products.put({
            ...product,
            ...payload,
            selling_price: String(usdSellingPrice),
            cost_price: String(usdCostPrice),
          } as LocalProduct);
          await db.pendingMutations.add({
            id: makeMutId(), resource: 'products', action: 'update',
            resourceId: product.id, payload, queuedAt: Date.now(), attempts: 0,
          });
        } else {
          const tempId = -(Date.now());
          await db.products.put({
            id: tempId,
            ...payload,
            name: data.name,
            sku: data.sku,
            selling_price: String(usdSellingPrice), cost_price: String(usdCostPrice),
            is_active: 1, total_stock: data.initial_quantity ?? 0,
          } as LocalProduct);
          await db.pendingMutations.add({
            id: makeMutId(), resource: 'products', action: 'create',
            resourceId: tempId, payload, queuedAt: Date.now(), attempts: 0,
          });
        }
      };

      if (!isOnline) {
        await saveOffline();
        return { offline: true };
      }

      try {
        const r = product ? await productsApi.update(product.id, payload) : await productsApi.create(payload);
        const saved = r.data?.data ?? r.data;
        // The offline copy is what the tills sell from.
        if (saved?.not_for_sale) await db.products.delete(saved.id);
        else if (saved?.id) await db.products.put(saved as LocalProduct);
        return { offline: false };
      } catch (error: any) {
        if (error.response) {
          throw error;
        }
        await saveOffline();
        return { offline: true };
      }
    },
    onSuccess: (result) => {
      if (result.offline) {
        toast.success(product ? 'Product saved offline — will sync when server is back' : 'Product added offline — will sync when server is back');
      } else {
        toast.success(product ? 'Product updated' : 'Product created');
      }
      qc.invalidateQueries({ queryKey: ['products'] });
      qc.invalidateQueries({ queryKey: ['pos-products'] });
      onClose();
    },
    onError: (e: any) => toast.error(extractErrorMessage(e) || 'Error saving product'),
  });

  const createCatMutation = useMutation({
    mutationFn: (name: string) => categoriesApi.create({ name }),
    onSuccess: (res) => {
      const created = res.data?.data;
      qc.invalidateQueries({ queryKey: ['categories'] });
      if (created?.id) setValue('category_id' as any, created.id);
      setNewCatName(''); setAddingCat(false);
      toast.success(`Category "${created?.name}" created`);
    },
    onError: (e: any) => toast.error(e.response?.data?.message || 'Failed to create category'),
  });

  const createBrandMutation = useMutation({
    mutationFn: (name: string) => brandsApi.create({ name }),
    onSuccess: (res) => {
      const created = res.data?.data;
      qc.invalidateQueries({ queryKey: ['brands'] });
      if (created?.id) setValue('brand_id' as any, created.id);
      setNewBrandName(''); setAddingBrand(false);
      toast.success(`Brand "${created?.name}" created`);
    },
    onError: (e: any) => toast.error(e.response?.data?.message || 'Failed to create brand'),
  });

  const createUnitMutation = useMutation({
    mutationFn: () => unitsApi.create({ name: newUnit.name.trim(), abbreviation: newUnit.abbreviation.trim() }),
    onSuccess: (res) => {
      const created = res.data?.data;
      qc.invalidateQueries({ queryKey: ['units'] });
      if (created?.id) setValue('unit_id' as any, created.id);
      setNewUnit({ name: '', abbreviation: '' }); setAddingUnit(false);
      toast.success(`Unit "${created?.name}" created`);
    },
    onError: (e: any) => toast.error(e.response?.data?.message || 'Failed to create unit'),
  });

  const field = 'border border-gray-200 rounded-md px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 w-full mt-1 bg-gray-50 focus:bg-white transition-colors';

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      <div className="bg-white rounded-lg w-full max-w-lg shadow-2xl max-h-[90vh] overflow-y-auto">
        <div className="flex items-center justify-between p-6 border-b border-gray-100">
          <div>
            <h2 className="text-lg font-bold text-gray-900">{product ? 'Edit Item' : 'Add New Item'}</h2>
            {!isOnline && (
              <p className="text-xs text-amber-600 flex items-center gap-1 mt-0.5">
                <WifiOff size={11} /> Offline — will sync when server reconnects
              </p>
            )}
          </div>
          <button type="button" onClick={onClose} className="text-gray-400 hover:text-gray-600 hover:bg-gray-100 rounded-lg p-1"><X size={18} /></button>
        </div>
        <form
          onSubmit={handleSubmit((d: FormData) => {
            // color/image are driven entirely by the swatch picker (setValue),
            // never a registered <input> — merge them in explicitly so a save
            // can never silently drop the picked color/image.
            mutation.mutate({ ...d, color: watchedColor, image: watchedImage });
          }, (invalid) => {
            // Never fail silently — some fields (e.g. PLU code) aren't always on screen.
            const fields = Object.keys(invalid).map((f) => f.replace(/_/g, ' ')).join(', ');
            toast.error(`Can't save yet — check: ${fields}`);
          })}
          className="p-6 space-y-4"
        >
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="sm:col-span-2">
              <label className="text-sm font-semibold text-gray-700">Product Name *</label>
              <input {...register('name')} className={field} />
              {errors.name && <p className="text-red-500 text-xs mt-1">Required</p>}
            </div>
            {hasPart('stock_issues') && (
              <div className="sm:col-span-2 border border-gray-200 rounded-md px-3 py-2.5 bg-gray-50">
                <label className="flex items-center gap-2 text-sm font-medium text-gray-700 select-none cursor-pointer">
                  <input type="checkbox" {...register('not_for_sale', { onChange: (e) => { if (e.target.checked) setValue('made_to_order', false); } })} className="w-4 h-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500" />
                  Not for sale
                </label>
                <p className="text-xs text-gray-400 mt-1">
                  {notForSale
                    ? 'It never shows on a till. Hand it out with Issue Stock (Inventory → Stock Levels), and follow it under Reports → Cleaning Materials.'
                    : 'For stock the shop uses itself, such as cleaning materials.'}
                </p>
              </div>
            )}
            <div>
              <label className="text-sm font-semibold text-gray-700">SKU</label>
              {/* Generate: always on a new product; on a saved one only while it has none, so a code
                  already on printed labels or a scale isn't replaced by a slip (clear it first to change it). */}
              <div className="flex items-center gap-1.5">
                <input {...register('sku')} className={field} placeholder={product ? 'None yet' : undefined} />
                {(!product || !watchedSku) && (
                  <GenerateCodeButton what="SKU" onClick={() => setValue('sku', generateSku(getValues('name')), { shouldDirty: true })} />
                )}
              </div>
            </div>
            <div>
              <label className="text-sm font-semibold text-gray-700">Barcode</label>
              <div className="flex items-center gap-1.5">
                <input {...register('barcode')} className={field} placeholder={product ? 'None yet' : undefined} />
                {(!product || !watchedBarcode) && (
                  <GenerateCodeButton what="barcode" onClick={() => setValue('barcode', generateBarcode(), { shouldDirty: true })} />
                )}
              </div>
            </div>
            <div>
              <label className="text-sm font-semibold text-gray-700">HS Code <span className="text-gray-400 font-medium">(ZIMRA)</span></label>
              <input {...register('hs_code')} inputMode="numeric" maxLength={8} className={field} placeholder="e.g. 02013000" />
              {errors.hs_code
                ? <p className="text-red-500 text-xs mt-1">{String(errors.hs_code.message)}</p>
                : <p className="text-xs text-gray-400 mt-1">Printed on fiscal receipts. Empty uses the default in Settings › ZIMRA Fiscalisation.</p>}
            </div>
            <div className={notForSale ? 'hidden' : ''}>
              <label className="text-sm font-semibold text-gray-700">Selling Price * <span className="text-gray-400 font-medium">({activeCurrency?.code || 'USD'})</span></label>
              <input type="number" step="any" {...register('selling_price')} className={field} />
              {errors.selling_price && <p className="text-red-500 text-xs mt-1">Required</p>}
            </div>
            <div>
              <label className="text-sm font-semibold text-gray-700">Cost Price <span className="text-gray-400 font-medium">({activeCurrency?.code || 'USD'})</span></label>
              <input type="number" step="any" {...register('cost_price')} className={field} />
            </div>
            <div>
              <div className="flex items-center justify-between">
                <label className="text-sm font-semibold text-gray-700">Category</label>
                {!addingCat && (
                  <button type="button" onClick={() => setAddingCat(true)}
                    className="text-xs text-blue-600 hover:text-blue-700 font-medium flex items-center gap-0.5">
                    <Plus size={12} /> New
                  </button>
                )}
              </div>
              {addingCat ? (
                <div className="flex gap-1.5 mt-1">
                  <input
                    autoFocus
                    value={newCatName}
                    onChange={e => setNewCatName(e.target.value)}
                    onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); if (newCatName.trim()) createCatMutation.mutate(newCatName.trim()); } if (e.key === 'Escape') { setAddingCat(false); setNewCatName(''); } }}
                    placeholder="Category name..."
                    className="border border-blue-400 rounded-md px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 flex-1 bg-white"
                  />
                  <button type="button" disabled={!newCatName.trim() || createCatMutation.isPending}
                    onClick={() => { if (newCatName.trim()) createCatMutation.mutate(newCatName.trim()); }}
                    className="px-3 py-2 bg-blue-600 text-white rounded-md text-sm font-medium hover:bg-blue-700 disabled:opacity-50">
                    {createCatMutation.isPending ? <Loader2 size={14} className="animate-spin" /> : 'Add'}
                  </button>
                  <button type="button" onClick={() => { setAddingCat(false); setNewCatName(''); }}
                    className="px-2 py-2 border border-gray-200 rounded-md text-gray-500 hover:bg-gray-50">
                    <X size={14} />
                  </button>
                </div>
              ) : (
                <select {...register('category_id')} className={field}>
                  <option value="">Select category...</option>
                  {(cats as any[])?.map((c: any) => <option key={c.id} value={c.id}>{c.name}</option>)}
                </select>
              )}
            </div>
            <div>
              <div className="flex items-center justify-between">
                <label className="text-sm font-semibold text-gray-700">Brand <span className="text-gray-400 font-medium">optional</span></label>
                {!addingBrand && (
                  <button type="button" onClick={() => setAddingBrand(true)}
                    className="text-xs text-blue-600 hover:text-blue-700 font-medium flex items-center gap-0.5">
                    <Plus size={12} /> New
                  </button>
                )}
              </div>
              {addingBrand ? (
                <div className="flex gap-1.5 mt-1">
                  <input
                    autoFocus
                    value={newBrandName}
                    onChange={e => setNewBrandName(e.target.value)}
                    onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); if (newBrandName.trim()) createBrandMutation.mutate(newBrandName.trim()); } if (e.key === 'Escape') { setAddingBrand(false); setNewBrandName(''); } }}
                    placeholder="Brand name..."
                    className="border border-blue-400 rounded-md px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 flex-1 bg-white"
                  />
                  <button type="button" disabled={!newBrandName.trim() || createBrandMutation.isPending}
                    onClick={() => { if (newBrandName.trim()) createBrandMutation.mutate(newBrandName.trim()); }}
                    className="px-3 py-2 bg-blue-600 text-white rounded-md text-sm font-medium hover:bg-blue-700 disabled:opacity-50">
                    {createBrandMutation.isPending ? <Loader2 size={14} className="animate-spin" /> : 'Add'}
                  </button>
                  <button type="button" onClick={() => { setAddingBrand(false); setNewBrandName(''); }}
                    className="px-2 py-2 border border-gray-200 rounded-md text-gray-500 hover:bg-gray-50">
                    <X size={14} />
                  </button>
                </div>
              ) : (
                <select {...register('brand_id')} className={field}>
                  <option value="">No brand</option>
                  {(brands as any[])?.map((b: any) => <option key={b.id} value={b.id}>{b.name}</option>)}
                </select>
              )}
            </div>
            <div>
              <div className="flex items-center justify-between">
                <label className="text-sm font-semibold text-gray-700">Unit of Measure</label>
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
                    className="border border-blue-400 rounded-md px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 flex-1 bg-white min-w-0"
                  />
                  <input
                    value={newUnit.abbreviation}
                    onChange={e => setNewUnit(u => ({ ...u, abbreviation: e.target.value }))}
                    onKeyDown={e => {
                      if (e.key === 'Enter' && newUnit.name.trim() && newUnit.abbreviation.trim()) { e.preventDefault(); createUnitMutation.mutate(); }
                      if (e.key === 'Escape') { setAddingUnit(false); setNewUnit({ name: '', abbreviation: '' }); }
                    }}
                    placeholder="g"
                    className="border border-blue-400 rounded-md px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 w-16 bg-white"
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
            {!product && (
              <div>
                <label className="text-sm font-semibold text-gray-700">Opening Stock (units)</label>
                <input type="number" step="any" min="0" {...register('initial_quantity')} className={field} placeholder="0" />
                <p className="text-xs text-gray-400 mt-1">Stock added to the default warehouse</p>
              </div>
            )}
            <div>
              <label className="text-sm font-semibold text-gray-700">Reorder Level</label>
              <input type="number" step="any" min="0" {...register('reorder_level')} className={field} placeholder="5" />
              <p className="text-xs text-gray-400 mt-1">Flag as low stock at or below this quantity</p>
            </div>
            <div className={notForSale ? 'hidden' : ''}>
              <label className="text-sm font-semibold text-gray-700">Kitchen Printer</label>
              <select {...register('kitchen_station_id')} className={field}>
                <option value="">{!stations ? 'Default' : defaultStation ? `Default (${defaultStation.name})` : 'Default (by category)'}</option>
                {stations?.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </select>
              <p className="text-xs text-gray-400 mt-1">
                {stations?.length
                  ? 'Where this item’s kitchen ticket prints.'
                  : 'No stations yet — add Grill, Bar, etc. in Hardware → Kitchen Printer.'}
              </p>
            </div>
            <div className={`sm:col-span-2 border border-gray-200 rounded-md px-3 py-2.5 bg-gray-50 ${notForSale ? 'hidden' : ''}`}>
              <label className="flex items-center gap-2 text-sm font-medium text-gray-700 select-none cursor-pointer">
                <input type="checkbox" {...register('made_to_order')} className="w-4 h-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500" />
                Made on Order
              </label>
              <p className="text-xs text-gray-400 mt-1">
                {watchedMadeToOrder
                  ? 'Prepared on order — a sale deducts its recipe’s ingredients instead of this item’s own stock, and it goes out of stock when an ingredient runs low. Set up the recipe under Production → Ingredients & Cost.'
                  : 'For items assembled at the till from raw ingredients (e.g. a pizza) rather than kept pre-made in stock.'}
              </p>
            </div>
            <div className={`sm:col-span-2 border border-gray-200 rounded-md px-3 py-2.5 bg-gray-50 ${notForSale ? 'hidden' : ''}`}>
              <label className="flex items-center gap-2 text-sm font-medium text-gray-700 select-none cursor-pointer">
                <input type="checkbox" {...register('is_taxable')} className="w-4 h-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500" />
                Taxable
              </label>
              <p className="text-xs text-gray-400 mt-1">
                {watchedIsTaxable
                  ? 'Tax is applied at checkout — this product’s own tax rate if one is assigned, otherwise the store-wide rate.'
                  : 'Tax-exempt — this product never carries tax, regardless of the store-wide tax setting.'}
              </p>
            </div>
            <div className={`sm:col-span-2 border border-gray-200 rounded-md px-3 py-2.5 bg-gray-50 ${notForSale ? 'hidden' : ''}`}>
              <label className="flex items-center gap-2 text-sm font-medium text-gray-700 select-none cursor-pointer">
                <input type="checkbox" {...register('sold_by_weight')} className="w-4 h-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500" />
                Sold by Weight (kg)
              </label>
              <p className="text-xs text-gray-400 mt-1">
                {watchedSoldByWeight
                  ? 'Priced per kg — Selling Price above is the price per kilogram. On the till, place the item on its assigned scale below and the live reading fills the quantity automatically. Without a scale, the cashier enters the weight by hand.'
                  : 'For butchery/deli/produce items priced per kilogram rather than sold as a fixed count.'}
              </p>
              {watchedSoldByWeight && (
                <div className="mt-2 space-y-2">
                  <div>
                    <label className="text-xs text-gray-500 mb-1 block">Weighing Scale</label>
                    <select {...register('scale_id')} className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm bg-white">
                      <option value="">Unassigned</option>
                      {scales?.map((s) => (
                        <option key={s.id} value={s.id}>{s.name} ({s.mode === 'network' ? s.host : 'USB/Serial'})</option>
                      ))}
                    </select>
                    {!scales?.length && (
                      <p className="text-xs text-amber-600 mt-1">No scales registered yet — add one in Settings → Hardware → Weighing Scales.</p>
                    )}
                  </div>
                  <div>
                    <label className="text-xs text-gray-500 mb-1 block">PLU Code</label>
                    <input {...register('plu_code')} placeholder="e.g. 123" className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm bg-white" />
                    <p className="text-xs text-gray-400 mt-1">Only needed if the scale prints a weight or price barcode — must match the code the scale puts in the barcode (on a DIGI SM-110, the PLU's item code; leading zeros don't matter). Set up the barcode format in Settings → Barcodes.</p>
                  </div>
                </div>
              )}
            </div>
            <ColorImagePicker
              color={watchedColor}
              image={watchedImage}
              onColorChange={(c) => setValue('color' as any, c, { shouldDirty: true })}
              onImageChange={(i) => setValue('image' as any, i, { shouldDirty: true })}
            />
            <div className="sm:col-span-2">
              <label className="text-sm font-semibold text-gray-700">Description</label>
              <textarea {...register('description')} rows={2} className={`${field} resize-none`} />
            </div>
          </div>
          <div className="flex gap-3 pt-2">
            <button type="button" onClick={onClose} className="flex-1 border border-gray-200 text-gray-600 py-2.5 rounded-md text-sm font-medium hover:bg-gray-50">Cancel</button>
            <button type="submit" disabled={isSubmitting || mutation.isPending} className="flex-1 bg-blue-600 hover:bg-blue-700 text-white font-semibold py-2.5 rounded-md text-sm flex items-center justify-center gap-2 disabled:opacity-60">
              {mutation.isPending && <Loader2 size={14} className="animate-spin" />}
              {product ? 'Update Item' : 'Add Item'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

const WASTAGE_REASONS = ['Expired', 'Spoiled/Went bad', 'Damaged', 'Breakage', 'Theft/Loss', 'Other'];

/** Quick per-product stock add/remove — goes through the same audited
 *  stock-adjustment endpoint as the Inventory page's Add Stock flow, so
 *  every change (including wastage write-offs) lands in the same audit
 *  trail visible via the History action. */
function ProductStockAdjustModal({ product, mode, onClose }: { product: any; mode: 'add' | 'subtract'; onClose: () => void }) {
  const qc = useQueryClient();
  const field = 'border border-gray-200 rounded-md px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 w-full mt-1 bg-gray-50 focus:bg-white transition-colors';
  const { data: warehouses } = useQuery({
    queryKey: ['warehouses'],
    queryFn: () => warehousesApi.list().then(r => r.data?.data ?? []),
    staleTime: 60000,
  });
  const { activeCurrency, toUsd } = useCurrencyStore();
  const rate = activeCurrency?.exchange_rate || 1;
  const [warehouseId, setWarehouseId] = useState('');
  const [quantity, setQuantity] = useState('');
  const [cost, setCost] = useState(product.cost_price ? String(costInCurrency(product.cost_price, rate)) : '');
  const [reason, setReason] = useState('');
  const [customReason, setCustomReason] = useState('');
  // Delivery or correction: which column of the Stock Movement report it goes in (Core's).
  const asksDelivery = mode === 'add' && hasPart('advanced_reports');
  const [delivery, setDelivery] = useState<boolean | null>(null);
  const [from, setFrom] = useState(NO_DELIVERY);
  const isAdd = mode === 'add';

  const mutation = useMutation({
    mutationFn: (payload: object) => offlineMutate(() => inventoryApi.adjust(payload), 'inventory', 'adjust', payload as Record<string, unknown>),
    onSuccess: (result) => {
      toast.success(result.offline
        ? 'Stock saved offline — will sync when server is back'
        : `${isAdd ? 'Added' : 'Removed'} ${quantity} unit(s) ${isAdd ? 'to' : 'from'} "${product.name}"`);
      qc.invalidateQueries({ queryKey: ['products'] });
      qc.invalidateQueries({ queryKey: ['pos-products'] });
      qc.invalidateQueries({ queryKey: ['inventory'] });
      qc.invalidateQueries({ queryKey: ['inventory-low-count'] });
      qc.invalidateQueries({ queryKey: ['inventory-out-count'] });
      qc.invalidateQueries({ queryKey: ['stock-adjustments', product.id] });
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
    if (asksDelivery && delivery === null) { toast.error('Say whether it’s a delivery or a correction'); return; }
    mutation.mutate({
      warehouse_id: Number(warehouseId),
      type: isAdd ? 'in' : 'damage',
      ...(delivery !== null ? { delivery } : {}),
      ...(delivery ? deliveryPayload(from) : {}),
      reason: finalReason || (delivery === null ? 'Manual stock addition' : delivery ? 'Delivery' : 'Stock correction'),
      items: [{
        product_id: product.id,
        quantity: qty,
        cost_price: cost ? toUsd(parseFloat(cost)) : undefined,
      }],
    });
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="bg-white rounded-lg w-full max-w-sm shadow-2xl">
        <div className="flex items-center justify-between p-5 border-b border-gray-100">
          <div className="flex items-center gap-2">
            {isAdd ? <PackagePlus size={18} className="text-green-600" /> : <PackageMinus size={18} className="text-red-600" />}
            <h2 className="text-base font-bold text-gray-900">{isAdd ? 'Add Stock' : 'Remove Stock (Wastage)'} — {product.name}</h2>
          </div>
          <button type="button" onClick={onClose} className="text-gray-400 hover:text-gray-600"><X size={18} /></button>
        </div>
        <form onSubmit={submit} className="p-5 space-y-4">
          <p className="text-xs text-gray-400">Currently {product.total_stock ?? 0} unit(s) on hand.</p>
          <div>
            <label className="text-sm font-semibold text-gray-700">Warehouse *</label>
            <select value={warehouseId} onChange={e => setWarehouseId(e.target.value)} className={field} autoFocus>
              <option value="">Select warehouse...</option>
              {(warehouses as any[])?.map((w: any) => <option key={w.id} value={w.id}>{w.name}</option>)}
            </select>
          </div>
          <div>
            <label className="text-sm font-semibold text-gray-700">Quantity to {isAdd ? 'Add' : 'Remove'} *</label>
            <input type="number" min="0" step="any" value={quantity} onChange={e => setQuantity(e.target.value)} placeholder="0" className={field} />
          </div>
          {asksDelivery && <DeliveryChoice value={delivery} onChange={setDelivery} />}
          {delivery && <DeliveryDetails value={from} onChange={setFrom} />}
          {isAdd ? (
            <div>
              <label className="text-sm font-semibold text-gray-700">Cost Price <span className="text-gray-400 font-medium">optional, {activeCurrency?.code || 'USD'}</span></label>
              <input type="number" min="0" step="any" value={cost} onChange={e => setCost(e.target.value)} className={field} />
            </div>
          ) : (
            <div>
              <label className="text-sm font-semibold text-gray-700">Reason *</label>
              <select value={reason} onChange={e => setReason(e.target.value)} className={field}>
                <option value="">Select a reason...</option>
                {WASTAGE_REASONS.map(r => <option key={r} value={r}>{r}</option>)}
              </select>
              {reason === 'Other' && (
                <input value={customReason} onChange={e => setCustomReason(e.target.value)} placeholder="Describe the reason" className={field} />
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

/** Read-only audit trail of every manual stock adjustment (add, wastage,
 *  correction, etc.) made against this product across every warehouse. */
function ProductHistoryModal({ product, onClose }: { product: any; onClose: () => void }) {
  const { data, isLoading } = useQuery({
    queryKey: ['stock-adjustments', product.id],
    queryFn: () => inventoryApi.adjustments({ product_id: product.id, per_page: 50 }).then(r => r.data?.data),
  });
  const adjustments: any[] = data?.data ?? [];
  // Flatten each adjustment's matching item row(s) for this product into one
  // list — an adjustment can batch several products, but only this
  // product's line (and the adjustment's own reason/type/user) matters here.
  const rows = adjustments.flatMap((adj: any) =>
    (adj.items ?? []).map((it: any) => ({ ...it, adjustment: adj }))
  );

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="bg-white rounded-lg w-full max-w-2xl shadow-2xl max-h-[85vh] flex flex-col">
        <div className="flex items-center justify-between p-5 border-b border-gray-100 flex-shrink-0">
          <div className="flex items-center gap-2">
            <History size={18} className="text-gray-500" />
            <h2 className="text-base font-bold text-gray-900">Stock History — {product.name}</h2>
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
            <table className="w-full text-sm min-w-[720px]">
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
                      <td className="px-4 py-2 text-gray-500 whitespace-nowrap">{new Date(r.adjustment.created_at).toLocaleString()}</td>
                      <td className="px-4 py-2">
                        <span className={`text-xs font-semibold px-2 py-0.5 rounded-full ${adj >= 0 ? 'bg-emerald-100 text-emerald-700' : 'bg-red-100 text-red-700'}`}>
                          {r.adjustment.type}
                        </span>
                      </td>
                      <td className={`px-4 py-2 text-right font-semibold tabular-nums ${adj >= 0 ? 'text-emerald-600' : 'text-red-600'}`}>
                        {adj >= 0 ? '+' : ''}{adj}
                      </td>
                      <td className="px-4 py-2 text-right tabular-nums text-gray-700">{r.quantity_after}</td>
                      <td className="px-4 py-2 text-gray-500">{r.adjustment.warehouse?.name ?? '-'}</td>
                      <td className="px-4 py-2 text-gray-500">{r.adjustment.user?.name ?? '-'}</td>
                      <td className="px-4 py-2 text-gray-500">{[r.adjustment.issued_to && `Issued to ${r.adjustment.issued_to}`, r.adjustment.reason].filter(Boolean).join(' · ') || '-'}</td>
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

/** Read-only list of every product filed under one category, opened by
 *  clicking that category in the Categories tab. */
function CategoryProductsModal({ category, onClose }: { category: any; onClose: () => void }) {
  const { format: formatCurrency } = useCurrencyStore();
  const { data, isLoading } = useQuery({
    queryKey: ['category-products', category.id],
    queryFn: () => productsApi.list({ category_id: category.id, per_page: 200 }).then(r => r.data?.data),
  });
  const products: any[] = data?.data ?? [];
  const total: number = data?.total ?? products.length;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="bg-white rounded-lg w-full max-w-2xl shadow-2xl max-h-[85vh] flex flex-col">
        <div className="flex items-center justify-between p-5 border-b border-gray-100 flex-shrink-0">
          <div className="flex items-center gap-2">
            <Tag size={18} className="text-gray-500" />
            <h2 className="text-base font-bold text-gray-900">{category.name}</h2>
            <span className="text-xs font-medium text-gray-400 bg-gray-100 rounded-full px-2 py-0.5">
              {isLoading ? '…' : `${total} product${total === 1 ? '' : 's'}`}
            </span>
          </div>
          <button type="button" onClick={onClose} className="text-gray-400 hover:text-gray-600"><X size={18} /></button>
        </div>
        <div className="flex-1 overflow-y-auto">
          {isLoading ? (
            <div className="flex justify-center py-12"><Loader2 size={22} className="animate-spin text-gray-400" /></div>
          ) : products.length === 0 ? (
            <div className="text-center py-12 text-gray-400 text-sm">No products in this category yet</div>
          ) : (
            <table className="w-full text-sm">
              <thead className="bg-gray-50 text-xs font-semibold text-gray-500 uppercase sticky top-0">
                <tr>
                  <th className="text-left px-4 py-2">Product</th>
                  <th className="text-left px-4 py-2">SKU</th>
                  <th className="text-right px-4 py-2">Stock</th>
                  <th className="text-right px-4 py-2">Price</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {products.map((p: any) => (
                  <tr key={p.id}>
                    <td className="px-4 py-2 font-medium text-gray-900">{p.name}</td>
                    <td className="px-4 py-2 text-gray-500">{p.sku ?? '-'}</td>
                    <td className="px-4 py-2 text-right tabular-nums text-gray-700">{p.stocks_sum_quantity != null ? Number(p.stocks_sum_quantity) : '-'}</td>
                    <td className="px-4 py-2 text-right tabular-nums text-gray-700">{formatCurrency(parseFloat(p.selling_price || 0))}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </div>
  );
}

export default function ProductsPage() {
  const navigate = useNavigate();
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [branchId, setBranchId] = useState('');
  // Every branch has its own copy of a product: on All Branches, say whose each one is.
  const showBranch = useShowBranchNames(branchId);
  const [modal, setModal] = useState<{ open: boolean; product?: any }>({ open: false });
  const [adjustFor, setAdjustFor] = useState<{ product: any; mode: 'add' | 'subtract' } | null>(null);
  const [historyFor, setHistoryFor] = useState<any>(null);
  const [issueFirst, setIssueFirst] = useState<IssueItem | null>(null);
  const [showImport, setShowImport] = useState(false);
  const [activeTab, setActiveTab] = useState<'products' | 'categories' | 'brands' | 'units'>('products');
  // Category management
  const [catAdd, setCatAdd] = useState('');
  const [catAddColor, setCatAddColor] = useState<string | undefined>(undefined);
  const [catAddImage, setCatAddImage] = useState<string | undefined>(undefined);
  const [catAddType, setCatAddType] = useState<'restaurant' | 'supermarket' | 'both'>('both');
  const [addingCat, setAddingCat] = useState(false);
  const [catEdit, setCatEdit] = useState<{ id: number; name: string; color?: string; image?: string; business_type?: 'restaurant' | 'supermarket' | 'both' } | null>(null);
  const [catProductsFor, setCatProductsFor] = useState<any>(null);
  // Brand management
  const [brandAdd, setBrandAdd] = useState('');
  const [addingBrand, setAddingBrand] = useState(false);
  const [brandEdit, setBrandEdit] = useState<{ id: number; name: string } | null>(null);
  // Unit management
  const [unitAdd, setUnitAdd] = useState({ name: '', abbreviation: '' });
  const [addingUnit, setAddingUnit] = useState(false);
  const [unitEdit, setUnitEdit] = useState<{ id: number; name: string; abbreviation: string } | null>(null);
  // Multi-select (bulk delete)
  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set());

  const { format: formatCurrency } = useCurrencyStore();
  const qcMain = useQueryClient();
  const { user, hasPermission } = useAuthStore();
  const isAdmin = user?.roles?.includes('admin');
  const canIssue = hasPart('stock_issues') && (!!isAdmin || hasPermission('manage_inventory'));

  const { data: branchData } = useQuery({
    queryKey: ['branches'],
    queryFn: () => branchesApi.list().then(r => r.data?.data || []),
    staleTime: 120000,
    enabled: !!isAdmin, // each branch now has its own catalog — only an admin needs to switch between them
  });

  const { data, isLoading, isError } = useQuery({
    queryKey: ['products', search, page, branchId],
    queryFn: async () => {
      try {
        const r = await productsApi.list({ search, page, per_page: 20, ...(branchId ? { branch_id: Number(branchId) } : {}) });
        return r.data?.data;
      } catch {
        // Fall back to IndexedDB when server is unreachable (page 1, no search only)
        if (!search && page === 1) {
          const cached = await db.products.toArray();
          if (cached.length > 0) return { data: cached, meta: null };
        }
        throw new Error('Server unreachable');
      }
    },
    placeholderData: keepPreviousData,
  });

  // Accurate aggregate stats " separate lightweight queries
  // Scoped to the currently active mode, same as everywhere else — a
  // restaurant-mode admin managing categories shouldn't see (or be able to
  // edit) the supermarket catalog's categories, and vice versa. Switch modes
  // to manage that side's categories instead.
  const { data: categoriesAll } = useQuery({
    queryKey: ['categories', branchId],
    queryFn: () => categoriesApi.list(branchId ? { branch_id: Number(branchId) } : undefined).then(r => r.data?.data || []),
    staleTime: 120000,
  });
  // No mutation in the app (stock adjustments, GRV, transfers, stocktakes, sales)
  // invalidates these two keys, so they're kept fresh by polling instead — otherwise
  // they'd silently drift out of sync with the (always-fresh) product table below.
  const { data: lowStockMeta } = useQuery({
    queryKey: ['inventory-low-count'],
    queryFn: () => inventoryApi.stockLevels({ filter: 'low', per_page: 1 }).then(r => r.data?.data),
    staleTime: 0,
    refetchInterval: 20000,
  });
  const { data: outStockMeta } = useQuery({
    queryKey: ['inventory-out-count'],
    queryFn: () => inventoryApi.stockLevels({ filter: 'out', per_page: 1 }).then(r => r.data?.data),
    staleTime: 0,
    refetchInterval: 20000,
  });

  const { data: brandsAll } = useQuery({
    queryKey: ['brands'],
    queryFn: () => brandsApi.list().then(r => r.data?.data || []),
    staleTime: 120000,
  });

  const { data: unitsAll } = useQuery({
    queryKey: ['units'],
    queryFn: () => unitsApi.list().then(r => r.data?.data || []),
    staleTime: 120000,
  });

  // Category CRUD mutations
  const createCatMut = useMutation({
    mutationFn: ({ name, color, image, business_type }: { name: string; color?: string; image?: string; business_type?: string }) => categoriesApi.create({ name, color, image, business_type }),
    onSuccess: () => { qcMain.invalidateQueries({ queryKey: ['categories'] }); setCatAdd(''); setCatAddColor(undefined); setCatAddImage(undefined); setCatAddType('both'); setAddingCat(false); toast.success('Category created'); },
    onError: (e: any) => toast.error(e.response?.data?.message || 'Failed to create category'),
  });
  const updateCatMut = useMutation({
    mutationFn: ({ id, name, color, image, business_type }: { id: number; name: string; color?: string; image?: string; business_type?: string }) => categoriesApi.update(id, { name, color: color ?? null, image: image ?? null, business_type }),
    onSuccess: () => { qcMain.invalidateQueries({ queryKey: ['categories'] }); setCatEdit(null); toast.success('Category updated'); },
    onError: (e: any) => toast.error(e.response?.data?.message || 'Failed to update category'),
  });
  const deleteCatMut = useMutation({
    mutationFn: (id: number) => categoriesApi.delete(id),
    onSuccess: () => { qcMain.invalidateQueries({ queryKey: ['categories'] }); toast.success('Category deleted'); },
    onError: (e: any) => toast.error(e.response?.data?.message || 'Cannot delete — category may be in use'),
  });

  // Brand CRUD mutations
  const createBrandMut = useMutation({
    mutationFn: (name: string) => brandsApi.create({ name }),
    onSuccess: () => { qcMain.invalidateQueries({ queryKey: ['brands'] }); setBrandAdd(''); setAddingBrand(false); toast.success('Brand created'); },
    onError: (e: any) => toast.error(e.response?.data?.message || 'Failed to create brand'),
  });
  const updateBrandMut = useMutation({
    mutationFn: ({ id, name }: { id: number; name: string }) => brandsApi.update(id, { name }),
    onSuccess: () => { qcMain.invalidateQueries({ queryKey: ['brands'] }); setBrandEdit(null); toast.success('Brand updated'); },
    onError: (e: any) => toast.error(e.response?.data?.message || 'Failed to update brand'),
  });
  const deleteBrandMut = useMutation({
    mutationFn: (id: number) => brandsApi.delete(id),
    onSuccess: () => { qcMain.invalidateQueries({ queryKey: ['brands'] }); toast.success('Brand deleted'); },
    onError: (e: any) => toast.error(e.response?.data?.message || 'Cannot delete — brand may be in use'),
  });

  // Unit CRUD mutations
  const createUnitMut = useMutation({
    mutationFn: (data: { name: string; abbreviation: string }) => unitsApi.create(data),
    onSuccess: () => { qcMain.invalidateQueries({ queryKey: ['units'] }); setUnitAdd({ name: '', abbreviation: '' }); setAddingUnit(false); toast.success('Unit created'); },
    onError: (e: any) => toast.error(e.response?.data?.message || 'Failed to create unit'),
  });
  const updateUnitMut = useMutation({
    mutationFn: ({ id, name, abbreviation }: { id: number; name: string; abbreviation: string }) => unitsApi.update(id, { name, abbreviation }),
    onSuccess: () => { qcMain.invalidateQueries({ queryKey: ['units'] }); setUnitEdit(null); toast.success('Unit updated'); },
    onError: (e: any) => toast.error(e.response?.data?.message || 'Failed to update unit'),
  });
  const deleteUnitMut = useMutation({
    mutationFn: (id: number) => unitsApi.delete(id),
    onSuccess: () => { qcMain.invalidateQueries({ queryKey: ['units'] }); toast.success('Unit deleted'); },
    onError: (e: any) => toast.error(e.response?.data?.message || 'Cannot delete — unit may be in use'),
  });

  const bulkDeleteMut = useMutation({
    mutationFn: async (ids: number[]) => {
      const results = await Promise.allSettled(ids.map((id) => productsApi.delete(id)));
      const failed = results.filter((r) => r.status === 'rejected').length;
      return { failed, total: ids.length };
    },
    onSuccess: ({ failed, total }) => {
      qcMain.invalidateQueries({ queryKey: ['products'] });
      setSelectedIds(new Set());
      if (failed === 0) toast.success(`${total} product${total !== 1 ? 's' : ''} deleted`);
      else toast.error(`${failed} of ${total} could not be deleted`);
    },
  });

  const products: any[] = data?.data || [];
  // Laravel's standard paginator puts total/last_page at root level, not in a nested meta key
  const meta = data?.meta ?? (data?.last_page ? {
    current_page: data.current_page,
    last_page: data.last_page,
    from: data.from,
    to: data.to,
    total: data.total,
  } : null);

  // Summary stats " use server-side totals for accuracy across all pages
  const totalItems = meta?.total ?? products.length;
  const totalCategories = (categoriesAll as any[])?.length ?? new Set(products.map((p: any) => p.category?.name).filter(Boolean)).size;
  const lowStock = lowStockMeta?.meta?.total ?? lowStockMeta?.total ?? products.filter((p: any) => p.track_stock !== false && (p.total_stock ?? 0) > 0 && (p.total_stock ?? 0) <= (p.reorder_level ?? 5)).length;
  const outOfStock = outStockMeta?.meta?.total ?? outStockMeta?.total ?? products.filter((p: any) => p.track_stock !== false && (p.total_stock ?? 0) <= 0).length;

  const getStockStatus = (p: any) => {
    // Untracked items (services, made-to-order) have no meaningful quantity —
    // label them distinctly instead of claiming "In Stock", which read as a
    // contradiction next to a "0" units column.
    if (p.track_stock === false) return { label: 'Not Tracked', cls: 'bg-gray-100 text-gray-500' };
    const s = p.total_stock ?? 0;
    if (s <= 0) return { label: 'Out of Stock', cls: 'bg-red-100 text-red-700' };
    if (s <= (p.reorder_level ?? 5)) return { label: 'Low Stock', cls: 'bg-orange-100 text-orange-700' };
    return { label: 'In Stock', cls: 'bg-emerald-100 text-emerald-700' };
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">Products</h1>
          <p className="text-gray-400 text-sm mt-0.5">
            {activeTab === 'products' ? 'Manage your product catalog and inventory'
              : activeTab === 'categories' ? 'Organise products into categories'
              : activeTab === 'brands' ? 'Manage your product brands'
              : 'Manage measurement units — kg, litres, each, etc.'}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {activeTab === 'products' && (
            <>
              <button
                type="button"
                onClick={() => setShowImport(true)}
                className="flex items-center gap-2 border border-blue-200 bg-white hover:bg-blue-50 text-blue-700 font-semibold px-4 py-2.5 rounded-md text-sm transition-colors"
              >
                <FileSpreadsheet size={16} /> Import Excel
              </button>
              <button
                type="button"
                onClick={() => setModal({ open: true })}
                className="flex items-center gap-2 bg-blue-600 hover:bg-blue-700 text-white font-semibold px-4 py-2.5 rounded-md text-sm shadow-md shadow-blue-100 transition-colors"
              >
                <Plus size={16} /> Add Item
              </button>
            </>
          )}
          {activeTab === 'categories' && (
            <button
              type="button"
              onClick={() => { setAddingCat(true); setCatEdit(null); }}
              className="flex items-center gap-2 bg-blue-600 hover:bg-blue-700 text-white font-semibold px-4 py-2.5 rounded-md text-sm shadow-md shadow-blue-100 transition-colors"
            >
              <Plus size={16} /> Add Category
            </button>
          )}
          {activeTab === 'brands' && (
            <button
              type="button"
              onClick={() => { setAddingBrand(true); setBrandEdit(null); }}
              className="flex items-center gap-2 bg-blue-600 hover:bg-blue-700 text-white font-semibold px-4 py-2.5 rounded-md text-sm shadow-md shadow-blue-100 transition-colors"
            >
              <Plus size={16} /> Add Brand
            </button>
          )}
          {activeTab === 'units' && (
            <button
              type="button"
              onClick={() => { setAddingUnit(true); setUnitEdit(null); }}
              className="flex items-center gap-2 bg-blue-600 hover:bg-blue-700 text-white font-semibold px-4 py-2.5 rounded-md text-sm shadow-md shadow-blue-100 transition-colors"
            >
              <Plus size={16} /> Add Unit
            </button>
          )}
        </div>
      </div>

      {/* Tab navigation */}
      <div className="flex gap-1 bg-gray-100 p-1 rounded-lg w-fit max-w-full overflow-x-auto">
        {([
          { id: 'products',   label: 'Products',   icon: Package },
          { id: 'categories', label: 'Categories', icon: Tag },
          { id: 'brands',     label: 'Brands',     icon: Layers },
          { id: 'units',      label: 'Units',       icon: Ruler },
        ] as const).map(({ id, label, icon: Icon }) => (
          <button
            key={id}
            type="button"
            onClick={() => setActiveTab(id)}
            className={`flex flex-shrink-0 items-center gap-1.5 px-3 sm:px-4 py-2 rounded-md text-sm font-medium transition-colors ${
              activeTab === id
                ? 'bg-white text-blue-600 shadow-sm'
                : 'text-gray-500 hover:text-gray-700'
            }`}
          >
            {/* Icons drop on phones so all four tabs fit across the screen */}
            <Icon size={14} className="hidden sm:block" />
            {label}
          </button>
        ))}
      </div>

      {/* ── Products tab ─────────────────────────────────────────────────────── */}
      {activeTab === 'products' && <>
      {/* Summary cards */}
      <div className="grid grid-cols-2 xl:grid-cols-4 gap-4">
        {[
          { label: 'Total Items', value: totalItems, icon: Package, iconBg: 'bg-blue-50', iconColor: 'text-blue-600' },
          { label: 'Categories', value: totalCategories, icon: Tag, iconBg: 'bg-blue-50', iconColor: 'text-blue-600' },
          { label: 'Low Stock', value: lowStock, icon: AlertTriangle, iconBg: lowStock > 0 ? 'bg-orange-50' : 'bg-blue-50', iconColor: lowStock > 0 ? 'text-orange-600' : 'text-blue-600' },
          { label: 'Out of Stock', value: outOfStock, icon: AlertTriangle, iconBg: outOfStock > 0 ? 'bg-red-50' : 'bg-blue-50', iconColor: outOfStock > 0 ? 'text-red-600' : 'text-blue-600' },
        ].map(({ label, value, icon: Icon, iconBg, iconColor }) => (
          <div key={label} className="bg-white rounded-lg p-5 shadow-sm border border-gray-100 flex items-center gap-4">
            <div className={`w-10 h-10 rounded-md flex items-center justify-center ${iconBg}`}>
              <Icon size={18} className={iconColor} />
            </div>
            <div>
              <p className="text-2xl font-bold text-gray-900">{value}</p>
              <p className="text-sm text-gray-500">{label}</p>
            </div>
          </div>
        ))}
      </div>

      {isError && (
        <div className="flex items-center gap-3 bg-amber-50 border border-amber-200 rounded-lg px-4 py-3 text-sm text-amber-800">
          <AlertTriangle size={16} className="flex-shrink-0" />
          Unable to reach the server. Showing cached products where available.
        </div>
      )}

      {/* Products table */}
      <div className="bg-white rounded-lg shadow-sm border border-gray-100 overflow-hidden">
        <div className="flex items-center justify-between p-5 border-b border-gray-100">
          <div className="flex items-center gap-3 flex-wrap flex-1">
            <div className="relative max-w-xs flex-1">
              <Search size={15} className="absolute left-3.5 top-1/2 -translate-y-1/2 text-gray-400" />
              <input
                value={search}
                onChange={(e) => { setSearch(e.target.value); setPage(1); }}
                placeholder="Search items..."
                className="w-full pl-10 pr-4 py-2.5 border border-gray-200 rounded-md text-sm bg-gray-50 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 transition-colors"
              />
            </div>
            {isAdmin && (branchData as any[] || []).length > 1 && (
              <select
                value={branchId}
                onChange={(e) => { setBranchId(e.target.value); setPage(1); }}
                className="border border-gray-200 rounded-md px-3 py-2.5 text-sm bg-gray-50 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 transition-colors"
              >
                <option value="">All Branches</option>
                {(branchData as any[]).map((b: any) => (
                  <option key={b.id} value={b.id}>{b.name}</option>
                ))}
              </select>
            )}
          </div>
          {selectedIds.size > 0 && (
            <button
              type="button"
              onClick={() => {
                if (window.confirm(`Delete ${selectedIds.size} selected product${selectedIds.size !== 1 ? 's' : ''}?`)) {
                  bulkDeleteMut.mutate(Array.from(selectedIds));
                }
              }}
              disabled={bulkDeleteMut.isPending}
              className="flex items-center gap-1.5 px-3 py-2 bg-red-50 hover:bg-red-100 text-red-600 border border-red-200 rounded-md text-sm font-medium disabled:opacity-50 flex-shrink-0"
            >
              {bulkDeleteMut.isPending ? <Loader2 size={14} className="animate-spin" /> : <Trash2 size={14} />}
              Delete ({selectedIds.size})
            </button>
          )}
        </div>

        {isLoading ? (
          <div className="flex justify-center py-16"><Loader2 size={28} className="animate-spin text-blue-500" /></div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[900px]">
              <thead className="bg-slate-50">
                <tr>
                  <th className="px-5 py-3.5 text-left w-10">
                    <input
                      type="checkbox"
                      checked={products.length > 0 && products.every((p: any) => selectedIds.has(p.id))}
                      onChange={(e) => {
                        setSelectedIds((prev) => {
                          const next = new Set(prev);
                          products.forEach((p: any) => { if (e.target.checked) next.add(p.id); else next.delete(p.id); });
                          return next;
                        });
                      }}
                      className="w-4 h-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500"
                    />
                  </th>
                  {['Item', 'SKU', 'Category', 'Unit', 'Price', 'Stock', 'Status', ''].map(h => (
                    <th key={h} className="px-5 py-3.5 text-left text-xs font-semibold text-gray-500 uppercase tracking-wider">{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-50">
                {products.length === 0 ? (
                  <tr>
                    <td colSpan={9} className="text-center py-16 text-gray-400">
                      <Package size={40} className="mx-auto mb-3 text-gray-200" />
                      <p className="font-medium">No products found</p>
                      <p className="text-sm mt-1">Add your first item to get started</p>
                    </td>
                  </tr>
                ) : products.map((p: any) => {
                  const status = getStockStatus(p);
                  return (
                    <tr key={p.id} className="hover:bg-slate-50 transition-colors">
                      <td className="px-5 py-3.5">
                        <input
                          type="checkbox"
                          checked={selectedIds.has(p.id)}
                          onChange={(e) => {
                            setSelectedIds((prev) => {
                              const next = new Set(prev);
                              if (e.target.checked) next.add(p.id); else next.delete(p.id);
                              return next;
                            });
                          }}
                          className="w-4 h-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500"
                        />
                      </td>
                      <td className="px-5 py-3.5">
                        <div className="flex items-center gap-3">
                          <div
                            className={`w-9 h-9 rounded-md flex items-center justify-center text-lg flex-shrink-0 overflow-hidden ${!p.image && !p.color ? 'bg-blue-50' : ''}`}
                            style={!p.image && p.color ? { backgroundColor: `${p.color}22` } : undefined}
                          >
                            {p.image ? (
                              <img src={p.image} alt="" className="w-full h-full object-cover" />
                            ) : (
                              <Package size={16} style={p.color ? { color: p.color } : undefined} className={!p.color ? 'text-blue-400' : ''} />
                            )}
                          </div>
                          <div>
                            <div className="flex items-center gap-1.5">
                              <p className="text-sm font-semibold text-gray-900">{p.name}</p>
                              {showBranch && <BranchTag name={p.branch?.name} />}
                              {p.made_to_order && (
                                <span className="inline-flex items-center gap-1 text-[10px] font-semibold px-1.5 py-0.5 rounded-full bg-orange-100 text-orange-700" title="Assembled from its recipe when sold — see Production → Ingredients & Cost">
                                  <ChefHat size={10} /> Made on Order
                                </span>
                              )}
                              {p.not_for_sale && (
                                <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded-full bg-gray-100 text-gray-600 whitespace-nowrap" title="The shop uses it itself — it never shows on a till">
                                  Not for sale
                                </span>
                              )}
                            </div>
                            {p.barcode && <p className="text-xs text-gray-400">{p.barcode}</p>}
                          </div>
                        </div>
                      </td>
                      <td className="px-5 py-3.5">
                        <span className="text-xs font-mono text-gray-500 bg-gray-100 px-2 py-0.5 rounded-md">{p.sku}</span>
                      </td>
                      <td className="px-5 py-3.5">
                        {p.category?.name ? (
                          <span className="text-xs font-semibold text-blue-600 bg-blue-50 px-2.5 py-1 rounded-full">
                            {p.category.name}
                          </span>
                        ) : <span className="text-gray-300">"</span>}
                      </td>
                      <td className="px-5 py-3.5">
                        {p.unit?.abbreviation ? (
                          <span className="text-xs font-semibold text-gray-600 bg-gray-100 px-2 py-0.5 rounded-md" title={p.unit.name}>
                            {p.unit.abbreviation}
                          </span>
                        ) : <span className="text-gray-300">"</span>}
                      </td>
                      <td className="px-5 py-3.5">
                        <span className="text-sm font-bold text-gray-900">{p.not_for_sale ? '—' : formatCurrency(parseFloat(p.selling_price || 0))}</span>
                        <p className="text-xs text-gray-400">Cost: {formatCurrency(parseFloat(p.cost_price || 0))}</p>
                      </td>
                      <td className="px-5 py-3.5">
                        {p.track_stock === false ? (
                          <span className="text-sm text-gray-300">—</span>
                        ) : (
                          <>
                            <span className="text-sm font-bold text-gray-700">{p.total_stock ?? 0}</span>
                            <p className="text-xs text-gray-400">units</p>
                          </>
                        )}
                      </td>
                      <td className="px-5 py-3.5">
                        <span className={`text-xs font-semibold px-2.5 py-1 rounded-full ${status.cls}`}>
                          {status.label}
                        </span>
                      </td>
                      <td className="px-5 py-3.5 text-right">
                        {/* Made-to-order products carry no stock of their own (it's
                            derived from their recipe's ingredients — see the
                            Ingredients page instead), and untracked items don't
                            carry a meaningful quantity either. */}
                        <RowActionsMenu
                          actions={[
                            {
                              label: 'Add Stock',
                              icon: <PackagePlus size={14} />,
                              onClick: () => setAdjustFor({ product: p, mode: 'add' }),
                              hidden: p.made_to_order || p.track_stock === false,
                            },
                            {
                              label: 'Issue Stock',
                              icon: <PackageOpen size={14} />,
                              onClick: () => setIssueFirst({ kind: 'product', id: p.id, name: p.name, sku: p.sku, unit: p.unit?.abbreviation, inStock: Number(p.total_stock ?? 0) }),
                              hidden: !canIssue || p.made_to_order || p.track_stock === false,
                            },
                            {
                              label: 'Remove Stock (Wastage)',
                              icon: <PackageMinus size={14} />,
                              onClick: () => setAdjustFor({ product: p, mode: 'subtract' }),
                              hidden: p.made_to_order || p.track_stock === false,
                            },
                            {
                              label: 'Stock History',
                              icon: <History size={14} />,
                              onClick: () => setHistoryFor(p),
                              hidden: p.made_to_order || p.track_stock === false,
                            },
                            {
                              label: 'Edit',
                              icon: <Edit size={14} />,
                              onClick: () => setModal({ open: true, product: p }),
                            },
                            {
                              label: 'Recipe',
                              icon: <BookOpen size={14} />,
                              onClick: () => navigate(`/stock-production?tab=recipes&product=${p.id}`),
                              // Recipes are Core's (Stock Production); not on a Nexa site.
                              hidden: !hasPart('ingredients'),
                            },
                          ]}
                        />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        <Pagination page={page} lastPage={meta?.last_page ?? 1} from={meta?.from} to={meta?.to} total={meta?.total} onPageChange={setPage} />
      </div>

      </>} {/* end products tab */}

      {/* ── Categories tab ───────────────────────────────────────────────────── */}
      {activeTab === 'categories' && (
        <div className="bg-white rounded-lg shadow-sm border border-gray-100 overflow-hidden">
          {addingCat && (
            <div className="flex items-center gap-2 p-4 border-b border-blue-100 bg-blue-50">
              <input
                autoFocus
                value={catAdd}
                onChange={e => setCatAdd(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter' && catAdd.trim()) createCatMut.mutate({ name: catAdd.trim(), color: catAddColor, image: catAddImage, business_type: catAddType });
                  if (e.key === 'Escape') { setAddingCat(false); setCatAdd(''); setCatAddColor(undefined); setCatAddImage(undefined); setCatAddType('both'); }
                }}
                placeholder="Category name..."
                className="flex-1 border border-blue-300 rounded-md px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 bg-white"
              />
              <InlineColorPicker value={catAddColor} onChange={setCatAddColor} image={catAddImage} onImageChange={setCatAddImage} />
              <select
                value={catAddType}
                onChange={e => setCatAddType(e.target.value as 'restaurant' | 'supermarket' | 'both')}
                className="border border-blue-300 rounded-md px-2 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 bg-white"
                title="Which POS this category shows up in"
              >
                <option value="both">Both</option>
                <option value="restaurant">Restaurant</option>
                {SUPERMARKET_ENABLED && <option value="supermarket">Supermarket</option>}
              </select>
              <button
                type="button"
                disabled={!catAdd.trim() || createCatMut.isPending}
                onClick={() => createCatMut.mutate({ name: catAdd.trim(), color: catAddColor, image: catAddImage, business_type: catAddType })}
                className="px-4 py-2 bg-blue-600 text-white rounded-md text-sm font-medium hover:bg-blue-700 disabled:opacity-50 flex items-center gap-1.5"
              >
                {createCatMut.isPending ? <Loader2 size={14} className="animate-spin" /> : 'Save'}
              </button>
              <button type="button" onClick={() => { setAddingCat(false); setCatAdd(''); setCatAddColor(undefined); setCatAddImage(undefined); setCatAddType('both'); }} className="p-2 border border-gray-200 rounded-md text-gray-500 hover:bg-gray-50">
                <X size={14} />
              </button>
            </div>
          )}
          <div className="overflow-x-auto">
          <table className="w-full min-w-[640px]">
            <thead className="bg-slate-50">
              <tr>
                <th className="px-5 py-3.5 text-left text-xs font-semibold text-gray-500 uppercase tracking-wider">Category Name</th>
                <th className="px-5 py-3.5 text-left text-xs font-semibold text-gray-500 uppercase tracking-wider">Color / Image</th>
                <th className="px-5 py-3.5 text-left text-xs font-semibold text-gray-500 uppercase tracking-wider">Shows In</th>
                <th className="px-5 py-3.5 text-left text-xs font-semibold text-gray-500 uppercase tracking-wider">Products</th>
                <th className="px-5 py-3.5 text-left text-xs font-semibold text-gray-500 uppercase tracking-wider w-28">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-50">
              {!(categoriesAll as any[])?.length ? (
                <tr>
                  <td colSpan={5} className="text-center py-16 text-gray-400">
                    <Tag size={36} className="mx-auto mb-3 text-gray-200" />
                    <p className="font-medium">No categories yet</p>
                    <p className="text-sm mt-1">Click "Add Category" to create your first one</p>
                  </td>
                </tr>
              ) : (categoriesAll as any[]).map((c: any) => (
                <tr key={c.id} className="hover:bg-slate-50 transition-colors">
                  <td className="px-5 py-3.5">
                    {catEdit?.id === c.id ? (
                      <input
                        autoFocus
                        value={catEdit!.name}
                        onChange={e => setCatEdit({ ...catEdit!, name: e.target.value })}
                        onKeyDown={e => {
                          if (e.key === 'Enter' && catEdit!.name.trim()) updateCatMut.mutate({ id: c.id, name: catEdit!.name.trim(), color: catEdit!.color, image: catEdit!.image, business_type: catEdit!.business_type });
                          if (e.key === 'Escape') setCatEdit(null);
                        }}
                        className="border border-blue-300 rounded-md px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 w-full max-w-xs"
                      />
                    ) : (
                      <button
                        type="button"
                        onClick={() => setCatProductsFor(c)}
                        className="flex items-center gap-2.5 text-left hover:underline decoration-gray-300 underline-offset-2"
                        title={`View products in "${c.name}"`}
                      >
                        <span
                          className={`w-7 h-7 rounded-md flex items-center justify-center flex-shrink-0 overflow-hidden ${!c.color && !c.image ? 'bg-blue-50' : ''}`}
                          style={!c.image && c.color ? { backgroundColor: `${c.color}22` } : undefined}
                        >
                          {c.image ? (
                            <img src={c.image} alt="" className="w-full h-full object-cover" />
                          ) : (
                            <Tag size={13} style={c.color ? { color: c.color } : undefined} className={!c.color ? 'text-blue-500' : ''} />
                          )}
                        </span>
                        <span className="text-sm font-medium text-gray-900">{c.name}</span>
                      </button>
                    )}
                  </td>
                  <td className="px-5 py-3.5">
                    {catEdit?.id === c.id ? (
                      <InlineColorPicker
                        value={catEdit!.color}
                        onChange={(color) => setCatEdit((prev) => prev && { ...prev, color })}
                        image={catEdit!.image}
                        onImageChange={(image) => setCatEdit((prev) => prev && { ...prev, image })}
                      />
                    ) : c.image ? (
                      <span className="inline-flex items-center gap-1.5 text-xs text-gray-500">
                        <span className="w-5 h-5 rounded-full border border-gray-200 overflow-hidden flex-shrink-0"><img src={c.image} alt="" className="w-full h-full object-cover" /></span>
                        Image
                      </span>
                    ) : c.color ? (
                      <span className="inline-flex items-center gap-1.5 text-xs text-gray-500">
                        <span className="w-4 h-4 rounded-full border border-gray-200" style={{ backgroundColor: c.color }} />
                        {c.color}
                      </span>
                    ) : (
                      <span className="text-gray-300 text-xs">—</span>
                    )}
                  </td>
                  <td className="px-5 py-3.5">
                    {catEdit?.id === c.id ? (
                      <select
                        value={catEdit!.business_type ?? 'both'}
                        onChange={e => setCatEdit({ ...catEdit!, business_type: e.target.value as 'restaurant' | 'supermarket' | 'both' })}
                        className="border border-blue-300 rounded-md px-2 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                      >
                        <option value="both">Both</option>
                        <option value="restaurant">Restaurant</option>
                        {SUPERMARKET_ENABLED && <option value="supermarket">Supermarket</option>}
                      </select>
                    ) : (
                      <span className={`inline-block px-2 py-0.5 rounded-full text-xs font-medium capitalize ${
                        c.business_type === 'restaurant' ? 'bg-orange-100 text-orange-700'
                        : c.business_type === 'supermarket' ? 'bg-blue-100 text-blue-700'
                        : 'bg-gray-100 text-gray-500'
                      }`}>
                        {c.business_type ?? 'both'}
                      </span>
                    )}
                  </td>
                  <td className="px-5 py-3.5">
                    <button
                      type="button"
                      onClick={() => setCatProductsFor(c)}
                      className="inline-flex items-center gap-1.5 text-xs font-semibold text-blue-600 bg-blue-50 hover:bg-blue-100 rounded-full px-2.5 py-1 transition-colors"
                      title={`View products in "${c.name}"`}
                    >
                      {c.products_count ?? 0} {c.products_count === 1 ? 'product' : 'products'}
                    </button>
                  </td>
                  <td className="px-5 py-3.5">
                    {catEdit?.id === c.id ? (
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          disabled={!catEdit!.name.trim() || updateCatMut.isPending}
                          onClick={() => updateCatMut.mutate({ id: c.id, name: catEdit!.name.trim(), color: catEdit!.color, image: catEdit!.image, business_type: catEdit!.business_type })}
                          className="px-3 py-1.5 bg-blue-600 text-white rounded-md text-xs font-medium hover:bg-blue-700 disabled:opacity-50"
                        >
                          {updateCatMut.isPending ? <Loader2 size={12} className="animate-spin" /> : 'Save'}
                        </button>
                        <button type="button" onClick={() => setCatEdit(null)} className="p-1.5 border border-gray-200 rounded-md text-gray-500 hover:bg-gray-50">
                          <X size={12} />
                        </button>
                      </div>
                    ) : (
                      <RowActionsMenu
                        actions={[
                          {
                            label: 'Edit',
                            icon: <Edit size={14} />,
                            onClick: () => { setCatEdit({ id: c.id, name: c.name, color: c.color, image: c.image, business_type: c.business_type ?? 'both' }); setAddingCat(false); },
                          },
                          {
                            label: 'Delete',
                            icon: <Trash2 size={14} />,
                            danger: true,
                            onClick: () => { if (window.confirm(`Delete category "${c.name}"? Products in this category will be unassigned.`)) deleteCatMut.mutate(c.id); },
                          },
                        ]}
                      />
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          </div>
        </div>
      )}

      {/* ── Brands tab ───────────────────────────────────────────────────────── */}
      {activeTab === 'brands' && (
        <div className="bg-white rounded-lg shadow-sm border border-gray-100 overflow-x-auto">
          {addingBrand && (
            <div className="flex items-center gap-2 p-4 border-b border-blue-100 bg-blue-50">
              <input
                autoFocus
                value={brandAdd}
                onChange={e => setBrandAdd(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter' && brandAdd.trim()) createBrandMut.mutate(brandAdd.trim());
                  if (e.key === 'Escape') { setAddingBrand(false); setBrandAdd(''); }
                }}
                placeholder="Brand name..."
                className="flex-1 border border-blue-300 rounded-md px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 bg-white"
              />
              <button
                type="button"
                disabled={!brandAdd.trim() || createBrandMut.isPending}
                onClick={() => createBrandMut.mutate(brandAdd.trim())}
                className="px-4 py-2 bg-blue-600 text-white rounded-md text-sm font-medium hover:bg-blue-700 disabled:opacity-50 flex items-center gap-1.5"
              >
                {createBrandMut.isPending ? <Loader2 size={14} className="animate-spin" /> : 'Save'}
              </button>
              <button type="button" onClick={() => { setAddingBrand(false); setBrandAdd(''); }} className="p-2 border border-gray-200 rounded-md text-gray-500 hover:bg-gray-50">
                <X size={14} />
              </button>
            </div>
          )}
          <table className="w-full">
            <thead className="bg-slate-50">
              <tr>
                <th className="px-5 py-3.5 text-left text-xs font-semibold text-gray-500 uppercase tracking-wider">Brand Name</th>
                <th className="px-5 py-3.5 text-left text-xs font-semibold text-gray-500 uppercase tracking-wider w-28">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-50">
              {!(brandsAll as any[])?.length ? (
                <tr>
                  <td colSpan={2} className="text-center py-16 text-gray-400">
                    <Layers size={36} className="mx-auto mb-3 text-gray-200" />
                    <p className="font-medium">No brands yet</p>
                    <p className="text-sm mt-1">Click "Add Brand" to create your first one</p>
                  </td>
                </tr>
              ) : (brandsAll as any[]).map((b: any) => (
                <tr key={b.id} className="hover:bg-slate-50 transition-colors">
                  <td className="px-5 py-3.5">
                    {brandEdit?.id === b.id ? (
                      <input
                        autoFocus
                        value={brandEdit!.name}
                        onChange={e => setBrandEdit({ ...brandEdit!, name: e.target.value })}
                        onKeyDown={e => {
                          if (e.key === 'Enter' && brandEdit!.name.trim()) updateBrandMut.mutate({ id: b.id, name: brandEdit!.name.trim() });
                          if (e.key === 'Escape') setBrandEdit(null);
                        }}
                        className="border border-blue-300 rounded-md px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 w-full max-w-xs"
                      />
                    ) : (
                      <div className="flex items-center gap-2.5">
                        <span className="w-7 h-7 rounded-md bg-purple-50 flex items-center justify-center flex-shrink-0">
                          <Layers size={13} className="text-purple-500" />
                        </span>
                        <span className="text-sm font-medium text-gray-900">{b.name}</span>
                      </div>
                    )}
                  </td>
                  <td className="px-5 py-3.5">
                    {brandEdit?.id === b.id ? (
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          disabled={!brandEdit!.name.trim() || updateBrandMut.isPending}
                          onClick={() => updateBrandMut.mutate({ id: b.id, name: brandEdit!.name.trim() })}
                          className="px-3 py-1.5 bg-blue-600 text-white rounded-md text-xs font-medium hover:bg-blue-700 disabled:opacity-50"
                        >
                          {updateBrandMut.isPending ? <Loader2 size={12} className="animate-spin" /> : 'Save'}
                        </button>
                        <button type="button" onClick={() => setBrandEdit(null)} className="p-1.5 border border-gray-200 rounded-md text-gray-500 hover:bg-gray-50">
                          <X size={12} />
                        </button>
                      </div>
                    ) : (
                      <RowActionsMenu
                        actions={[
                          {
                            label: 'Edit',
                            icon: <Edit size={14} />,
                            onClick: () => { setBrandEdit({ id: b.id, name: b.name }); setAddingBrand(false); },
                          },
                          {
                            label: 'Delete',
                            icon: <Trash2 size={14} />,
                            danger: true,
                            onClick: () => { if (window.confirm(`Delete brand "${b.name}"? Products with this brand will be unassigned.`)) deleteBrandMut.mutate(b.id); },
                          },
                        ]}
                      />
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* ── Units tab ────────────────────────────────────────────────────────── */}
      {activeTab === 'units' && (
        <div className="bg-white rounded-lg shadow-sm border border-gray-100 overflow-x-auto">
          {addingUnit && (
            <div className="flex items-center gap-2 p-4 border-b border-blue-100 bg-blue-50">
              <input
                autoFocus
                value={unitAdd.name}
                onChange={e => setUnitAdd(u => ({ ...u, name: e.target.value }))}
                onKeyDown={e => { if (e.key === 'Escape') { setAddingUnit(false); setUnitAdd({ name: '', abbreviation: '' }); } }}
                placeholder="Unit name (e.g. Gram)..."
                className="flex-1 border border-blue-300 rounded-md px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 bg-white"
              />
              <input
                value={unitAdd.abbreviation}
                onChange={e => setUnitAdd(u => ({ ...u, abbreviation: e.target.value }))}
                onKeyDown={e => {
                  if (e.key === 'Enter' && unitAdd.name.trim() && unitAdd.abbreviation.trim()) createUnitMut.mutate(unitAdd);
                  if (e.key === 'Escape') { setAddingUnit(false); setUnitAdd({ name: '', abbreviation: '' }); }
                }}
                placeholder="Abbreviation (e.g. g)"
                className="w-40 border border-blue-300 rounded-md px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 bg-white"
              />
              <button
                type="button"
                disabled={!unitAdd.name.trim() || !unitAdd.abbreviation.trim() || createUnitMut.isPending}
                onClick={() => createUnitMut.mutate(unitAdd)}
                className="px-4 py-2 bg-blue-600 text-white rounded-md text-sm font-medium hover:bg-blue-700 disabled:opacity-50 flex items-center gap-1.5"
              >
                {createUnitMut.isPending ? <Loader2 size={14} className="animate-spin" /> : 'Save'}
              </button>
              <button type="button" onClick={() => { setAddingUnit(false); setUnitAdd({ name: '', abbreviation: '' }); }} className="p-2 border border-gray-200 rounded-md text-gray-500 hover:bg-gray-50">
                <X size={14} />
              </button>
            </div>
          )}
          <table className="w-full">
            <thead className="bg-slate-50">
              <tr>
                <th className="px-5 py-3.5 text-left text-xs font-semibold text-gray-500 uppercase tracking-wider">Unit Name</th>
                <th className="px-5 py-3.5 text-left text-xs font-semibold text-gray-500 uppercase tracking-wider">Abbreviation</th>
                <th className="px-5 py-3.5 text-left text-xs font-semibold text-gray-500 uppercase tracking-wider w-28">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-50">
              {!(unitsAll as any[])?.length ? (
                <tr>
                  <td colSpan={3} className="text-center py-16 text-gray-400">
                    <Ruler size={36} className="mx-auto mb-3 text-gray-200" />
                    <p className="font-medium">No units yet</p>
                    <p className="text-sm mt-1">Click "Add Unit" to create your first one</p>
                  </td>
                </tr>
              ) : (unitsAll as any[]).map((u: any) => (
                <tr key={u.id} className="hover:bg-slate-50 transition-colors">
                  <td className="px-5 py-3.5">
                    {unitEdit?.id === u.id ? (
                      <input
                        autoFocus
                        value={unitEdit!.name}
                        onChange={e => setUnitEdit({ ...unitEdit!, name: e.target.value })}
                        onKeyDown={e => {
                          if (e.key === 'Enter' && unitEdit!.name.trim() && unitEdit!.abbreviation.trim()) updateUnitMut.mutate(unitEdit!);
                          if (e.key === 'Escape') setUnitEdit(null);
                        }}
                        className="border border-blue-300 rounded-md px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 w-full max-w-xs"
                      />
                    ) : (
                      <div className="flex items-center gap-2.5">
                        <span className="w-7 h-7 rounded-md bg-blue-50 flex items-center justify-center flex-shrink-0">
                          <Ruler size={13} className="text-blue-500" />
                        </span>
                        <span className="text-sm font-medium text-gray-900">{u.name}</span>
                      </div>
                    )}
                  </td>
                  <td className="px-5 py-3.5">
                    {unitEdit?.id === u.id ? (
                      <input
                        value={unitEdit!.abbreviation}
                        onChange={e => setUnitEdit({ ...unitEdit!, abbreviation: e.target.value })}
                        onKeyDown={e => {
                          if (e.key === 'Enter' && unitEdit!.name.trim() && unitEdit!.abbreviation.trim()) updateUnitMut.mutate(unitEdit!);
                          if (e.key === 'Escape') setUnitEdit(null);
                        }}
                        className="border border-blue-300 rounded-md px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 w-32"
                      />
                    ) : (
                      <span className="text-xs font-mono text-gray-500 bg-gray-100 px-2 py-0.5 rounded-md">{u.abbreviation}</span>
                    )}
                  </td>
                  <td className="px-5 py-3.5">
                    {unitEdit?.id === u.id ? (
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          disabled={!unitEdit!.name.trim() || !unitEdit!.abbreviation.trim() || updateUnitMut.isPending}
                          onClick={() => updateUnitMut.mutate(unitEdit!)}
                          className="px-3 py-1.5 bg-blue-600 text-white rounded-md text-xs font-medium hover:bg-blue-700 disabled:opacity-50"
                        >
                          {updateUnitMut.isPending ? <Loader2 size={12} className="animate-spin" /> : 'Save'}
                        </button>
                        <button type="button" onClick={() => setUnitEdit(null)} className="p-1.5 border border-gray-200 rounded-md text-gray-500 hover:bg-gray-50">
                          <X size={12} />
                        </button>
                      </div>
                    ) : (
                      <RowActionsMenu
                        actions={[
                          {
                            label: 'Edit',
                            icon: <Edit size={14} />,
                            onClick: () => { setUnitEdit({ id: u.id, name: u.name, abbreviation: u.abbreviation }); setAddingUnit(false); },
                          },
                          {
                            label: 'Delete',
                            icon: <Trash2 size={14} />,
                            danger: true,
                            onClick: () => { if (window.confirm(`Delete unit "${u.name}"? Products using this unit will be unassigned.`)) deleteUnitMut.mutate(u.id); },
                          },
                        ]}
                      />
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {modal.open && <ProductModal product={modal.product} onClose={() => setModal({ open: false })} />}
      {adjustFor && <ProductStockAdjustModal product={adjustFor.product} mode={adjustFor.mode} onClose={() => setAdjustFor(null)} />}
      {issueFirst && <IssueStockModal first={issueFirst} onClose={() => setIssueFirst(null)} />}
      {historyFor && <ProductHistoryModal product={historyFor} onClose={() => setHistoryFor(null)} />}
      {catProductsFor && <CategoryProductsModal category={catProductsFor} onClose={() => setCatProductsFor(null)} />}
      {showImport && <InventoryImportModal onClose={() => setShowImport(false)} />}
    </div>
  );
}
