import { useState, useEffect, useRef } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { purchaseOrdersApi, suppliersApi, branchesApi, warehousesApi, settingsApi } from '../api';
import { Plus, Search, CheckCircle, Loader2, X, Truck, Eye, Printer, PackageCheck, FileText, Trash2, AlertTriangle } from 'lucide-react';
import Pagination from '../components/ui/Pagination';
import RowActionsMenu from '../components/ui/RowActionsMenu';
import { useForm } from 'react-hook-form';
import { z } from 'zod';
import { zodResolver } from '@hookform/resolvers/zod';
import toast from 'react-hot-toast';
import { offlineMutate } from '../lib/offlineMutation';
import { format } from 'date-fns';
import { costInCurrency, useCurrencyStore } from '../stores/currencyStore';
import { useAuthStore } from '../stores/authStore';
import { db } from '../lib/db';
import { productsNamedByPlu } from '../lib/barcode/embeddedBarcode';
import { fetchAllProducts, productMatchesSearch, PICKER_LIMIT } from '../lib/productSearch';
import jsPDF from 'jspdf';
import { companyLogo, drawPdfLogo } from '../lib/companyLogo';
import autoTable from 'jspdf-autotable';

const STATUS_COLORS: Record<string, string> = {
  draft: 'bg-gray-100 text-gray-600',
  pending: 'bg-yellow-100 text-yellow-700',
  pending_approval: 'bg-yellow-100 text-yellow-700',
  approved: 'bg-blue-100 text-blue-700',
  ordered: 'bg-purple-100 text-purple-700',
  received: 'bg-green-100 text-green-700',
  partially_received: 'bg-orange-100 text-orange-700',
  cancelled: 'bg-red-100 text-red-700',
};

const RECEIVABLE_STATUSES = ['approved', 'ordered', 'partially_received'];
// Goods have come in on these: they're part of the stock records, so they can't be deleted.
const RECEIVED_STATUSES = ['received', 'partially_received'];

const poSchema = z.object({
  supplier_id: z.coerce.number().min(1),
  branch_id: z.coerce.number().min(1),
  warehouse_id: z.coerce.number().min(1),
  order_date: z.string().min(1),
  expected_date: z.string().optional(),
  notes: z.string().optional(),
});

/** Pulls a human-readable message out of a Laravel validation (422) error, or falls back to the generic message. */
function extractErrorMessage(err: any): string {
  const data = err?.response?.data;
  if (data?.errors) {
    const first = Object.values(data.errors)[0];
    if (Array.isArray(first) && first.length) return String(first[0]);
  }
  return data?.message || err?.message || 'Something went wrong';
}

/** Searchable product picker for a PO line item — filters the already-loaded,
 *  branch-scoped `products` list client-side (no separate API call, and no
 *  risk of surfacing another branch's catalog the way a global product
 *  search would) by name, SKU, or barcode — or PLU code, typed or inside a
 *  scale label. */
function POProductPicker({ products, value, onSelect }: { products: any[] | undefined; value: string; onSelect: (id: string) => void }) {
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onClickOutside = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onClickOutside);
    return () => document.removeEventListener('mousedown', onClickOutside);
  }, []);

  const { data: storeSettings } = useQuery({
    queryKey: ['settings'],
    queryFn: () => settingsApi.get().then((r) => r.data?.data || {}),
    staleTime: 5 * 60 * 1000,
  });

  const selected = products?.find((p: any) => String(p.id) === value);
  const q = query.trim().toLowerCase();
  const pluMatches = productsNamedByPlu(q, storeSettings ?? {}, products ?? []);
  const matches = (products ?? []).filter((p: any) => productMatchesSearch(p, q) || pluMatches.has(p));
  const results = matches.slice(0, PICKER_LIMIT);

  return (
    <div ref={ref} className="relative sm:col-span-5">
      <div className="relative">
        <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-400 pointer-events-none" />
        <input
          type="text"
          value={open ? query : (selected?.name ?? '')}
          onChange={(e) => { setQuery(e.target.value); setOpen(true); }}
          onFocus={() => { setQuery(''); setOpen(true); }}
          placeholder="Search product by name, SKU, or barcode..."
          className="w-full border border-gray-300 rounded-lg pl-7 pr-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500"
        />
      </div>
      {open && (
        <div className="absolute z-20 top-full left-0 right-0 mt-1 bg-white border border-gray-200 rounded-lg shadow-lg max-h-56 overflow-y-auto">
          {results.length === 0 ? (
            <p className="px-3 py-2 text-xs text-gray-400">No matching products</p>
          ) : (
            results.map((p: any) => (
              <button
                key={p.id}
                type="button"
                onClick={() => { onSelect(String(p.id)); setQuery(''); setOpen(false); }}
                className="w-full text-left px-3 py-2 hover:bg-amber-50 border-b border-gray-50 last:border-b-0 flex items-center justify-between gap-2 text-sm"
              >
                <span className="truncate">{p.name}</span>
                <span className="text-xs text-gray-400 font-mono flex-shrink-0">{p.sku}</span>
              </button>
            ))
          )}
          {matches.length > results.length && (
            <p className="px-3 py-2 text-xs text-gray-400 text-center">+{matches.length - results.length} more — keep typing to narrow</p>
          )}
        </div>
      )}
    </div>
  );
}

function POModal({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient();
  const { format: formatAmount, activeCurrency, toUsd } = useCurrencyStore();
  const rate = activeCurrency?.exchange_rate || 1;
  const user = useAuthStore((s) => s.user);
  // unit_cost here is in the user's currency (what's typed); it goes to the server in USD.
  const [items, setItems] = useState([{ product_id: '', quantity: 1, unit_cost: 0 }]);
  const { data: suppliers } = useQuery({
    queryKey: ['suppliers'],
    queryFn: async () => {
      try {
        const r = await suppliersApi.list({ per_page: 500 });
        return r.data?.data?.data || r.data?.data || [];
      } catch {
        return db.suppliers.toArray();
      }
    },
  });
  const { data: branches } = useQuery({
    queryKey: ['branches'],
    queryFn: async () => {
      try {
        const r = await branchesApi.list();
        return r.data?.data?.data ?? r.data?.data ?? [];
      } catch {
        return db.branches.toArray();
      }
    },
  });
  const { register, handleSubmit, watch, setValue, formState: { errors } } = useForm<z.infer<typeof poSchema>>({
    resolver: zodResolver(poSchema) as any,
    defaultValues: {
      branch_id: user?.branch?.id ?? undefined,
      order_date: format(new Date(), 'yyyy-MM-dd'),
    },
  });
  const branchId = watch('branch_id');
  // Products belong to the branch a PO is being raised for — each branch owns
  // its own catalog, so the line-item picker must only offer that branch's items.
  const { data: products } = useQuery({
    queryKey: ['products', 'po-select', branchId],
    queryFn: async () => {
      try {
        return await fetchAllProducts({ branch_id: branchId });
      } catch {
        // Local server briefly unreachable — fall back to the IndexedDB cache
        // useDBSync keeps warm, so a purchase order can still be built offline.
        return db.products.toArray();
      }
    },
    enabled: !!branchId,
  });
  const { data: warehouses } = useQuery({
    queryKey: ['warehouses', branchId],
    queryFn: () => warehousesApi.list({ branch_id: branchId }).then(r => r.data?.data || []),
    enabled: !!branchId,
  });

  // Once branches load, fall back to the first one if the user has no assigned branch
  useEffect(() => {
    if (!branchId && branches?.length) setValue('branch_id', branches[0].id as any);
  }, [branches, branchId, setValue]);

  // Once warehouses for the selected branch load, default to the branch's default warehouse (or the first)
  useEffect(() => {
    if (warehouses?.length) {
      const def = warehouses.find((w: any) => w.is_default) ?? warehouses[0];
      setValue('warehouse_id', def.id as any);
    }
  }, [warehouses, setValue]);

  const mutation = useMutation({
    mutationFn: (d: any) => {
      const payload = {
        ...d,
        items: items
          .filter((it) => it.product_id && it.quantity > 0)
          .map((it) => ({ product_id: Number(it.product_id), quantity: it.quantity, unit_cost: toUsd(it.unit_cost) })),
      };
      return offlineMutate(() => purchaseOrdersApi.create(payload), 'purchase_orders', 'create', payload);
    },
    onSuccess: (result) => {
      if (result.offline) toast.success('Purchase order saved offline - will sync when server is back');
      else { toast.success('Purchase order created'); qc.invalidateQueries({ queryKey: ['purchase-orders'] }); }
      onClose();
    },
    onError: (err: any) => toast.error(`Could not create purchase order: ${extractErrorMessage(err)}`),
  });
  const addItem = () => setItems([...items, { product_id: '', quantity: 1, unit_cost: 0 }]);
  const removeItem = (i: number) => setItems(items.filter((_, idx) => idx !== i));
  const updateItem = (i: number, field: string, val: any) => setItems(items.map((it, idx) => idx === i ? { ...it, [field]: val } : it));
  const selectProduct = (i: number, productId: string) => {
    const p = products?.find((pr: any) => String(pr.id) === productId);
    setItems(items.map((it, idx) => idx === i ? { ...it, product_id: productId, unit_cost: p?.cost_price ? costInCurrency(p.cost_price, rate) : it.unit_cost } : it));
  };
  // In the user's currency, like the costs it's made of; formatAmount takes USD.
  const total = items.reduce((s, i) => s + i.quantity * i.unit_cost, 0);
  const totalUsd = toUsd(total);
  const onSubmit = (d: any) => {
    if (!items.some((it) => it.product_id && it.quantity > 0)) {
      toast.error('Add at least one item with a product and quantity');
      return;
    }
    mutation.mutate(d);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
      <div className="bg-white rounded-lg w-full max-w-2xl shadow-2xl max-h-[90vh] overflow-y-auto">
        <div className="flex items-center justify-between p-6 border-b"><h2 className="text-lg font-bold">New Purchase Order</h2><button type="button" onClick={onClose}><X size={20} className="text-gray-400" /></button></div>
        <form onSubmit={handleSubmit(onSubmit)} className="p-6 space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div><label className="text-sm font-medium text-gray-700">Supplier *</label>
              <select {...register('supplier_id')} className="mt-1 w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500">
                <option value="">Select supplier...</option>{suppliers?.map((s: any) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </select>{errors.supplier_id && <p className="text-red-500 text-xs mt-1">Required</p>}</div>
            <div><label className="text-sm font-medium text-gray-700">Order Date *</label><input type="date" {...register('order_date')} className="mt-1 w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500" />{errors.order_date && <p className="text-red-500 text-xs mt-1">Required</p>}</div>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div><label className="text-sm font-medium text-gray-700">Branch *</label>
              <select {...register('branch_id')} className="mt-1 w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500">
                <option value="">Select branch...</option>{branches?.map((b: any) => <option key={b.id} value={b.id}>{b.name}</option>)}
              </select>{errors.branch_id && <p className="text-red-500 text-xs mt-1">Required</p>}</div>
            <div><label className="text-sm font-medium text-gray-700">Warehouse *</label>
              <select {...register('warehouse_id')} disabled={!branchId} className="mt-1 w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500 disabled:bg-gray-50">
                <option value="">Select warehouse...</option>{warehouses?.map((w: any) => <option key={w.id} value={w.id}>{w.name}</option>)}
              </select>{errors.warehouse_id && <p className="text-red-500 text-xs mt-1">Required</p>}</div>
            <div><label className="text-sm font-medium text-gray-700">Expected Date</label><input type="date" {...register('expected_date')} className="mt-1 w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500" /></div>
          </div>
          <div>
            <div className="flex items-center justify-between mb-2"><label className="text-sm font-semibold text-gray-700">Order Items</label><button type="button" onClick={addItem} className="text-xs text-amber-600 hover:text-amber-800 font-medium">+ Add Item</button></div>
            {/* Column headers */}
            <div className="hidden sm:grid sm:grid-cols-12 gap-2 mb-1 px-1">
              <span className="sm:col-span-5 text-xs font-semibold text-gray-500 uppercase tracking-wide">Product</span>
              <span className="sm:col-span-3 text-xs font-semibold text-gray-500 uppercase tracking-wide">Qty</span>
              <span className="sm:col-span-3 text-xs font-semibold text-gray-500 uppercase tracking-wide">Unit Cost ({activeCurrency?.symbol ?? '$'})</span>
              <span className="sm:col-span-1"></span>
            </div>
            {items.map((item, i) => (
              <div key={i} className="grid grid-cols-1 sm:grid-cols-12 gap-2 mb-2">
                <POProductPicker products={products} value={item.product_id} onSelect={(id) => selectProduct(i, id)} />
                {/* Selected on focus, so typing 10 over the 0 gives 10, not 010. */}
                <input type="number" min="0" step="any" inputMode="decimal" value={item.quantity} onFocus={(e) => e.target.select()} onChange={(e) => updateItem(i, 'quantity', +e.target.value)} placeholder="0" className="sm:col-span-3 border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500" />
                <div className="sm:col-span-3 relative">
                  <span className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 text-sm pointer-events-none">{activeCurrency?.symbol ?? '$'}</span>
                  <input type="number" step="any" min="0" inputMode="decimal" value={item.unit_cost} onFocus={(e) => e.target.select()} onChange={(e) => updateItem(i, 'unit_cost', +e.target.value)} placeholder="0.00" className="w-full border border-gray-300 rounded-lg pl-6 pr-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500" />
                </div>
                <button type="button" onClick={() => removeItem(i)} className="sm:col-span-1 flex items-center justify-center text-red-400 hover:text-red-600" title="Remove item"><X size={14} /></button>
              </div>
            ))}
            <div className="flex items-center justify-between mt-3 pt-2 border-t border-gray-100">
              <span className="text-xs text-gray-400">{items.length} item{items.length !== 1 ? 's' : ''}</span>
              <span className="text-sm font-semibold text-gray-700">Total: <span className="text-amber-600 text-base">{formatAmount(totalUsd)}</span></span>
            </div>
          </div>
          <div><label className="text-sm font-medium text-gray-700">Notes</label><textarea {...register('notes')} rows={2} className="mt-1 w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500 resize-none" /></div>
          <div className="flex gap-3 pt-2">
            <button type="button" onClick={onClose} className="flex-1 border border-gray-300 text-gray-700 py-2.5 rounded-md text-sm font-medium hover:bg-gray-50">Cancel</button>
            <button type="submit" disabled={mutation.isPending} className="flex-1 bg-amber-500 hover:bg-amber-600 text-gray-900 font-semibold py-2.5 rounded-md text-sm flex items-center justify-center gap-2 disabled:opacity-60">
              {mutation.isPending && <Loader2 size={14} className="animate-spin" />}Create PO
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

/**
 * Builds and downloads a print-ready PDF of a purchase order (letterhead, items
 * table, totals, sign-off block). `money` turns a stored (USD) amount into the
 * printed one, in the currency the user has chosen: the store's format.
 */
function downloadPurchaseOrderPdf(po: any, companyName: string, money: (usd: number) => string, logo?: string) {
  const doc = new jsPDF({ orientation: 'portrait', unit: 'pt', format: 'a4' });
  const pageWidth = doc.internal.pageSize.getWidth();
  const margin = 40;

  const items: any[] = po.items ?? [];
  const body = items.map((it: any, i: number) => [
    String(i + 1),
    it.product?.description ? `${it.product?.name ?? ''}\n${it.product.description}` : (it.product?.name ?? ''),
    it.product?.sku ?? '',
    it.quantity,
    money(Number(it.unit_cost)),
    money(Number(it.subtotal)),
  ]);

  autoTable(doc, {
    head: [['#', 'Product', 'SKU', 'Qty', 'Unit Cost', 'Subtotal']],
    body,
    startY: 165,
    margin: { left: margin, right: margin, bottom: 50 },
    theme: 'grid',
    styles: { font: 'helvetica', fontSize: 9, cellPadding: 6, lineColor: [225, 228, 232], lineWidth: 0.5 },
    headStyles: { fillColor: [30, 41, 59], textColor: 255, fontStyle: 'bold', halign: 'left' },
    alternateRowStyles: { fillColor: [248, 250, 252] },
    columnStyles: {
      0: { cellWidth: 28, halign: 'right', textColor: [148, 163, 184] },
      1: { cellWidth: 'auto' },
      2: { cellWidth: 90, font: 'courier', fontSize: 8 },
      3: { cellWidth: 55, halign: 'right' },
      4: { cellWidth: 80, halign: 'right' },
      5: { cellWidth: 80, halign: 'right', fontStyle: 'bold' },
    },
    didDrawPage: () => {
      // Header band
      doc.setFillColor(30, 41, 59);
      doc.rect(0, 0, pageWidth, 70, 'F');
      const logoWidth = drawPdfLogo(doc, logo, margin, 12, 110, 46);
      const titleX = logoWidth ? margin + logoWidth + 12 : margin;
      doc.setTextColor(255, 255, 255);
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(18);
      doc.text(companyName, titleX, 32);
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(10);
      doc.setTextColor(203, 213, 225);
      doc.text('Purchase Order', titleX, 50);
      doc.setFontSize(9);
      doc.text(po.reference ?? '', pageWidth - margin, 32, { align: 'right' });
      doc.text(`Status: ${(po.status ?? '').replace('_', ' ')}`, pageWidth - margin, 46, { align: 'right' });

      // Info block
      doc.setTextColor(71, 85, 105);
      doc.setFontSize(9);
      const infoY = 92;
      doc.setFont('helvetica', 'bold');
      doc.text('Supplier', margin, infoY);
      doc.text('Branch / Warehouse', margin + 220, infoY);
      doc.text('Order Date', pageWidth - margin - 150, infoY);
      doc.setFont('helvetica', 'normal');
      doc.text(po.supplier?.name ?? '-', margin, infoY + 14);
      doc.text(`${po.branch?.name ?? '-'} / ${po.warehouse?.name ?? '-'}`, margin + 220, infoY + 14);
      doc.text(po.order_date ? String(po.order_date).slice(0, 10) : '-', pageWidth - margin - 150, infoY + 14);
      if (po.expected_date) {
        doc.setFont('helvetica', 'bold');
        doc.text('Expected', pageWidth - margin - 150, infoY + 30);
        doc.setFont('helvetica', 'normal');
        doc.text(String(po.expected_date).slice(0, 10), pageWidth - margin - 150, infoY + 44);
      }

      // Footer
      const pageCount = doc.getNumberOfPages();
      const pageHeight = doc.internal.pageSize.getHeight();
      doc.setDrawColor(225, 228, 232);
      doc.line(margin, pageHeight - 40, pageWidth - margin, pageHeight - 40);
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(8);
      doc.setTextColor(148, 163, 184);
      doc.text(`Page ${doc.getCurrentPageInfo().pageNumber} of ${pageCount}`, pageWidth - margin, pageHeight - 24, { align: 'right' });
      doc.text('Generated by Core POS', margin, pageHeight - 24);
    },
  });

  const finalY = (doc as any).lastAutoTable?.finalY ?? 165;
  let y = finalY + 24;

  doc.setTextColor(30, 41, 59);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(11);
  doc.text(`Total: ${money(Number(po.total ?? 0))}`, pageWidth - margin, y, { align: 'right' });

  if (po.notes) {
    y += 22;
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(9);
    doc.setTextColor(71, 85, 105);
    doc.text('Notes', margin, y);
    doc.setFont('helvetica', 'normal');
    const noteLines = doc.splitTextToSize(String(po.notes), pageWidth - margin * 2);
    doc.text(noteLines, margin, y + 14);
    y += 14 + noteLines.length * 12;
  }

  // Sign-off block
  y += 30;
  const pageHeight = doc.internal.pageSize.getHeight();
  if (y > pageHeight - 80) y = pageHeight - 80;
  doc.setDrawColor(100, 116, 139);
  doc.setTextColor(71, 85, 105);
  doc.setFontSize(9);
  doc.line(margin, y, margin + 180, y);
  doc.text('Prepared by', margin, y + 12);
  doc.line(pageWidth - margin - 180, y, pageWidth - margin, y);
  doc.text('Approved by', pageWidth - margin - 180, y + 12);

  doc.save(`purchase-order-${po.reference ?? po.id}.pdf`);
}

function GoodsReceiptModal({ po, onClose }: { po: any; onClose: () => void }) {
  const qc = useQueryClient();
  const { format: formatAmount, activeCurrency, toUsd } = useCurrencyStore();
  const rate = activeCurrency?.exchange_rate || 1;
  const [receivedDate, setReceivedDate] = useState(format(new Date(), 'yyyy-MM-dd'));
  const [notes, setNotes] = useState('');
  const [invoiceNumber, setInvoiceNumber] = useState('');
  const [invoiceDate, setInvoiceDate] = useState('');
  const [invoiceAmount, setInvoiceAmount] = useState('');

  const initialLines = (po.items ?? [])
    .map((it: any) => {
      const outstanding = Math.max(0, Number(it.quantity) - Number(it.received_quantity ?? 0));
      return {
        purchase_order_item_id: it.id,
        product_id: it.product_id,
        product_variant_id: it.product_variant_id,
        product_name: it.product?.name ?? '',
        ordered_qty: Number(it.quantity),
        already_received: Number(it.received_quantity ?? 0),
        quantity: outstanding,
        // In the user's currency, as typed; back to USD on save.
        unit_cost: costInCurrency(it.unit_cost, rate),
        is_bulk: false,
        batch_number: '',
        expiry_date: '',
      };
    });
  const [lines, setLines] = useState<any[]>(initialLines);

  const updateLine = (i: number, field: string, val: any) =>
    setLines((ls) => ls.map((l, idx) => (idx === i ? { ...l, [field]: val } : l)));

  const mutation = useMutation({
    mutationFn: () => {
      const payload = {
        received_date: receivedDate,
        notes: notes || undefined,
        invoice_number: invoiceNumber || undefined,
        invoice_date: invoiceDate || undefined,
        invoice_amount: invoiceAmount ? toUsd(Number(invoiceAmount)) : undefined,
        items: lines
          .filter((l) => l.quantity > 0)
          .map((l) => ({
            purchase_order_item_id: l.purchase_order_item_id,
            product_id: l.product_id,
            product_variant_id: l.product_variant_id || undefined,
            quantity: l.quantity,
            is_bulk: l.is_bulk,
            unit_cost: toUsd(l.unit_cost),
            batch_number: l.batch_number || undefined,
            expiry_date: l.expiry_date || undefined,
          })),
      };
      return offlineMutate(
        () => purchaseOrdersApi.receive(po.id, payload),
        'purchase_orders',
        'receive',
        { _url: `/purchase-orders/${po.id}/receive`, _method: 'POST', ...payload },
        po.id
      );
    },
    onSuccess: (result) => {
      if (result.offline) toast.success('Goods receipt saved offline - will sync when server is back');
      else {
        toast.success('Goods received and stock updated');
        qc.invalidateQueries({ queryKey: ['purchase-orders'] });
        qc.invalidateQueries({ queryKey: ['purchase-order', po.id] });
        qc.invalidateQueries({ queryKey: ['inventory'] });
        qc.invalidateQueries({ queryKey: ['inventory-low-count'] });
        qc.invalidateQueries({ queryKey: ['inventory-out-count'] });
        qc.invalidateQueries({ queryKey: ['pos-products'] });
        qc.invalidateQueries({ queryKey: ['products'] });
      }
      onClose();
    },
    onError: (err: any) => toast.error(`Could not record goods receipt: ${extractErrorMessage(err)}`),
  });

  const onSubmit = () => {
    if (!lines.some((l) => l.quantity > 0)) {
      toast.error('Enter a received quantity for at least one item');
      return;
    }
    mutation.mutate();
  };

  const totalUsd = toUsd(lines.reduce((s, l) => s + l.quantity * l.unit_cost, 0));
  // The supplier's invoice against what's being received, both in the
  // currency typed in: a difference is VAT, a price change, or a typing slip.
  const invoiceTyped = invoiceAmount.trim() !== '' && isFinite(Number(invoiceAmount));
  const invoiceDiffUsd = invoiceTyped ? toUsd(Number(invoiceAmount)) - totalUsd : 0;
  const invoiceMatches = Math.abs(invoiceDiffUsd * rate) < 0.005;

  return (
    <div className="fixed inset-0 z-[70] flex items-center justify-center bg-black/60 p-4">
      <div className="bg-white rounded-lg w-full max-w-3xl shadow-2xl max-h-[90vh] flex flex-col">
        <div className="flex items-center justify-between p-6 border-b flex-shrink-0">
          <h2 className="text-lg font-bold flex items-center gap-2"><PackageCheck size={18} className="text-emerald-600" /> Goods Received — {po.reference}</h2>
          <button type="button" onClick={onClose}><X size={20} className="text-gray-400" /></button>
        </div>
        <div className="flex-1 overflow-y-auto p-6 space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="text-sm font-medium text-gray-700">Received Date *</label>
              <input type="date" value={receivedDate} onChange={(e) => setReceivedDate(e.target.value)} className="mt-1 w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500" />
            </div>
            <div>
              <label className="text-sm font-medium text-gray-700">Notes</label>
              <input value={notes} onChange={(e) => setNotes(e.target.value)} className="mt-1 w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500" placeholder="Optional" />
            </div>
          </div>

          <div className="border border-gray-200 rounded-lg p-4 bg-gray-50 space-y-3">
            <p className="text-sm font-semibold text-gray-700 flex items-center gap-1.5"><FileText size={14} className="text-gray-500" /> Supplier Invoice (optional)</p>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
              <div>
                <label className="text-xs font-medium text-gray-600">Invoice Number</label>
                <input value={invoiceNumber} onChange={(e) => setInvoiceNumber(e.target.value)} className="mt-1 w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500" placeholder="e.g. INV-00231" />
              </div>
              <div>
                <label className="text-xs font-medium text-gray-600">Invoice Date</label>
                <input type="date" value={invoiceDate} onChange={(e) => setInvoiceDate(e.target.value)} className="mt-1 w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500" />
              </div>
              <div>
                <label className="text-xs font-medium text-gray-600">Invoice Amount ({activeCurrency?.symbol ?? '$'})</label>
                <input type="number" step="0.01" min="0" value={invoiceAmount} onChange={(e) => setInvoiceAmount(e.target.value)} className="mt-1 w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500" placeholder="0.00" />
              </div>
            </div>
          </div>

          <div className="border rounded-lg overflow-hidden">
            <div className="overflow-x-auto">
            <table className="w-full text-sm min-w-[960px]">
              <thead className="bg-gray-50"><tr>
                <th className="px-3 py-2 text-left text-xs text-gray-500">Product</th>
                <th className="px-3 py-2 text-right text-xs text-gray-500">Ordered</th>
                <th className="px-3 py-2 text-right text-xs text-gray-500">Received</th>
                <th className="px-3 py-2 text-right text-xs text-gray-500 w-24">Receiving</th>
                <th className="px-3 py-2 text-center text-xs text-gray-500 w-36">Received As</th>
                <th className="px-3 py-2 text-right text-xs text-gray-500 w-28">Unit Cost ({activeCurrency?.symbol ?? '$'})</th>
                <th className="px-3 py-2 text-left text-xs text-gray-500 w-28">Batch #</th>
                <th className="px-3 py-2 text-left text-xs text-gray-500 w-36">Expiry</th>
              </tr></thead>
              <tbody className="divide-y divide-gray-100">
                {lines.map((l, i) => (
                  <tr key={l.purchase_order_item_id} className={l.already_received >= l.ordered_qty ? 'opacity-40' : ''}>
                    <td className="px-3 py-2">{l.product_name}</td>
                    <td className="px-3 py-2 text-right text-gray-500">{l.ordered_qty}</td>
                    <td className="px-3 py-2 text-right text-gray-500">{l.already_received}</td>
                    <td className="px-3 py-2">
                      <input type="number" min="0" step="any" inputMode="decimal" value={l.quantity} onChange={(e) => updateLine(i, 'quantity', +e.target.value)} className="w-full text-right border border-gray-200 rounded-lg px-2 py-1 text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500" />
                    </td>
                    <td className="px-3 py-2">
                      <div className="flex rounded-lg border border-gray-200 overflow-hidden text-xs font-semibold">
                        <button
                          type="button"
                          onClick={() => updateLine(i, 'is_bulk', false)}
                          className={`flex-1 px-2 py-1.5 transition-colors ${!l.is_bulk ? 'bg-emerald-600 text-white' : 'bg-white text-gray-500 hover:bg-gray-50'}`}
                        >
                          Singles
                        </button>
                        <button
                          type="button"
                          onClick={() => updateLine(i, 'is_bulk', true)}
                          className={`flex-1 px-2 py-1.5 transition-colors border-l border-gray-200 ${l.is_bulk ? 'bg-amber-600 text-white' : 'bg-white text-gray-500 hover:bg-gray-50'}`}
                        >
                          Bulk
                        </button>
                      </div>
                    </td>
                    <td className="px-3 py-2">
                      <input type="number" step="any" min="0" inputMode="decimal" value={l.unit_cost} onFocus={(e) => e.target.select()} onChange={(e) => updateLine(i, 'unit_cost', +e.target.value)} className="w-full text-right border border-gray-200 rounded-lg px-2 py-1 text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500" />
                    </td>
                    <td className="px-3 py-2">
                      <input value={l.batch_number} onChange={(e) => updateLine(i, 'batch_number', e.target.value)} className="w-full border border-gray-200 rounded-lg px-2 py-1 text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500" />
                    </td>
                    <td className="px-3 py-2">
                      <input type="date" value={l.expiry_date} onChange={(e) => updateLine(i, 'expiry_date', e.target.value)} className="w-full border border-gray-200 rounded-lg px-2 py-1 text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500" />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            </div>
          </div>

          <div className="flex justify-between text-base font-bold border-t pt-3">
            <span>Receiving Total</span><span className="text-emerald-600">{formatAmount(totalUsd)}</span>
          </div>
          {invoiceTyped && (
            <div role="status" className={`flex justify-between gap-3 text-sm rounded-lg px-3 py-2 ${invoiceMatches ? 'bg-emerald-50 text-emerald-800' : 'bg-amber-50 text-amber-800 border border-amber-200'}`}>
              <span className="flex items-center gap-1.5">
                {invoiceMatches ? <PackageCheck size={14} /> : <AlertTriangle size={14} />}
                {invoiceMatches
                  ? `Matches the invoice amount of ${formatAmount(toUsd(Number(invoiceAmount)))}`
                  : `Invoice ${formatAmount(toUsd(Number(invoiceAmount)))} is ${formatAmount(Math.abs(invoiceDiffUsd))} ${invoiceDiffUsd > 0 ? 'more' : 'less'} than the goods received`}
              </span>
              {!invoiceMatches && <span className="text-xs text-amber-700 text-right">Check the quantities and unit costs, or VAT on the invoice</span>}
            </div>
          )}
          <p className="text-xs text-gray-400">Currency: {activeCurrency?.symbol ?? '$'}. Stock will be added to {po.warehouse?.name ?? 'the PO warehouse'} on save.</p>
          <p className="text-xs text-amber-600">Lines marked "Bulk" arrive as sealed cases and will show up under Production → Break Bulk / Cases, waiting to be broken into individual units.</p>
        </div>
        <div className="p-6 border-t flex-shrink-0">
          <button
            type="button"
            onClick={onSubmit}
            disabled={mutation.isPending}
            className="w-full flex items-center justify-center gap-2 py-3 bg-emerald-600 hover:bg-emerald-700 text-white font-semibold rounded-lg text-sm disabled:opacity-50"
          >
            {mutation.isPending ? <Loader2 size={16} className="animate-spin" /> : <PackageCheck size={16} />}
            Confirm Goods Received
          </button>
        </div>
      </div>
    </div>
  );
}

function PODetailModal({ id, onClose, onReceive }: { id: number; onClose: () => void; onReceive: (po: any) => void }) {
  const { format: formatAmount } = useCurrencyStore();
  const { data: storeSettings } = useQuery({
    queryKey: ['settings'],
    queryFn: () => settingsApi.get().then((r) => r.data?.data || {}),
    staleTime: 5 * 60 * 1000,
  });
  const { data: po, isLoading } = useQuery({
    queryKey: ['purchase-order', id],
    queryFn: () => purchaseOrdersApi.get(id).then((r) => r.data?.data),
  });

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
      <div className="bg-white rounded-lg w-full max-w-2xl shadow-2xl max-h-[90vh] flex flex-col">
        <div className="flex items-center justify-between p-6 border-b flex-shrink-0">
          <h2 className="text-lg font-bold">{po?.reference ?? 'Purchase Order'}</h2>
          <div className="flex items-center gap-2">
            {po && (
              <button
                type="button"
                onClick={() => downloadPurchaseOrderPdf(po, storeSettings?.company_name || 'Core POS', formatAmount, companyLogo(storeSettings))}
                className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-gray-700 bg-gray-50 hover:bg-gray-100 rounded-md border border-gray-200 transition-colors"
              >
                <Printer size={13} /> Print PDF
              </button>
            )}
            {po && RECEIVABLE_STATUSES.includes(po.status) && (
              <button
                type="button"
                onClick={() => onReceive(po)}
                className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-emerald-700 bg-emerald-50 hover:bg-emerald-100 rounded-md border border-emerald-200 transition-colors"
              >
                <PackageCheck size={13} /> Receive Goods
              </button>
            )}
            <button type="button" onClick={onClose}><X size={20} className="text-gray-400" /></button>
          </div>
        </div>
        <div className="flex-1 overflow-y-auto p-6">
          {isLoading || !po ? (
            <div className="flex justify-center py-12"><Loader2 size={28} className="animate-spin text-amber-500" /></div>
          ) : (
            <div className="space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-sm">
                <div><span className="text-gray-500">Supplier:</span> <span className="font-medium">{po.supplier?.name ?? '-'}</span></div>
                <div><span className="text-gray-500">Status:</span> <span className={`inline-flex px-2 py-0.5 rounded-full text-xs font-medium capitalize ${STATUS_COLORS[po.status] || 'bg-gray-100 text-gray-600'}`}>{po.status?.replace('_', ' ')}</span></div>
                <div><span className="text-gray-500">Branch:</span> <span className="font-medium">{po.branch?.name ?? '-'}</span></div>
                <div><span className="text-gray-500">Warehouse:</span> <span className="font-medium">{po.warehouse?.name ?? '-'}</span></div>
                <div><span className="text-gray-500">Order Date:</span> <span className="font-medium">{po.order_date ? format(new Date(po.order_date), 'dd MMM yyyy') : '-'}</span></div>
                <div><span className="text-gray-500">Expected:</span> <span className="font-medium">{po.expected_date ? format(new Date(po.expected_date), 'dd MMM yyyy') : '-'}</span></div>
              </div>

              <div className="border rounded-lg overflow-hidden">
                <div className="overflow-x-auto">
                <table className="w-full text-sm min-w-[560px]">
                  <thead className="bg-gray-50"><tr>
                    <th className="px-3 py-2 text-left text-xs text-gray-500">Product</th>
                    <th className="px-3 py-2 text-right text-xs text-gray-500">Qty</th>
                    <th className="px-3 py-2 text-right text-xs text-gray-500">Received</th>
                    <th className="px-3 py-2 text-right text-xs text-gray-500">Unit Cost</th>
                    <th className="px-3 py-2 text-right text-xs text-gray-500">Subtotal</th>
                  </tr></thead>
                  <tbody className="divide-y divide-gray-100">
                    {(po.items ?? []).map((it: any) => (
                      <tr key={it.id}>
                        <td className="px-3 py-2">{it.product?.name}</td>
                        <td className="px-3 py-2 text-right">{it.quantity}</td>
                        <td className="px-3 py-2 text-right">{it.received_quantity ?? 0}</td>
                        <td className="px-3 py-2 text-right">{formatAmount(parseFloat(it.unit_cost))}</td>
                        <td className="px-3 py-2 text-right">{formatAmount(parseFloat(it.subtotal))}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                </div>
              </div>

              <div className="flex justify-between text-base font-bold border-t pt-3">
                <span>Total</span><span className="text-amber-600">{formatAmount(parseFloat(po.total || 0))}</span>
              </div>

              {po.goods_receipts && po.goods_receipts.length > 0 && (
                <div>
                  <h3 className="font-semibold text-gray-700 mb-2 text-sm">Goods Receipts (GRV)</h3>
                  <div className="border rounded-lg overflow-hidden">
                    <div className="overflow-x-auto">
                    <table className="w-full text-sm min-w-[720px]">
                      <thead className="bg-gray-50"><tr>
                        <th className="px-3 py-2 text-left text-xs text-gray-500">Reference</th>
                        <th className="px-3 py-2 text-left text-xs text-gray-500">Date</th>
                        <th className="px-3 py-2 text-left text-xs text-gray-500">Received By</th>
                        <th className="px-3 py-2 text-left text-xs text-gray-500">Invoice #</th>
                        <th className="px-3 py-2 text-right text-xs text-gray-500">Invoice Amount</th>
                        <th className="px-3 py-2 text-right text-xs text-gray-500">Lines</th>
                      </tr></thead>
                      <tbody className="divide-y divide-gray-100">
                        {po.goods_receipts.map((gr: any) => (
                          <tr key={gr.id}>
                            <td className="px-3 py-2 font-mono">{gr.reference}</td>
                            <td className="px-3 py-2">{gr.received_date ? format(new Date(gr.received_date), 'dd MMM yyyy') : '-'}</td>
                            <td className="px-3 py-2">{gr.receiver?.name ?? '-'}</td>
                            <td className="px-3 py-2">{gr.invoice_number ?? '-'}</td>
                            <td className="px-3 py-2 text-right">{gr.invoice_amount ? formatAmount(parseFloat(gr.invoice_amount)) : '-'}</td>
                            <td className="px-3 py-2 text-right">{gr.items?.length ?? 0}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export default function PurchasesPage() {
  const [search, setSearch] = useState('');
  const [branchId, setBranchId] = useState('');
  const [page, setPage] = useState(1);
  const [showModal, setShowModal] = useState(false);
  const [viewingId, setViewingId] = useState<number | null>(null);
  const [receivingPO, setReceivingPO] = useState<any>(null);
  const qc = useQueryClient();
  const { format: formatAmount } = useCurrencyStore();

  const { data: branchData } = useQuery({ queryKey: ['branches'], queryFn: () => branchesApi.list().then(r => r.data?.data || []), staleTime: 120000 });
  const { data, isLoading } = useQuery({
    queryKey: ['purchase-orders', search, branchId, page],
    queryFn: () => purchaseOrdersApi.list({ search, page, per_page: 20, ...(branchId ? { branch_id: Number(branchId) } : {}) }).then(r => r.data?.data),
  });
  const approveMutation = useMutation({
    mutationFn: (id: number) => offlineMutate(() => purchaseOrdersApi.approve(id), 'purchase_orders', 'approve', { _url: `/purchase-orders/${id}/approve`, _method: 'POST' }, id),
    onSuccess: (result) => {
      if (result.offline) toast.success('Approval saved offline - will sync when server is back');
      else { toast.success('PO approved'); qc.invalidateQueries({ queryKey: ['purchase-orders'] }); }
    },
  });

  const canDelete = useAuthStore((s) => s.hasRole('admin') || s.hasPermission('manage_purchase_orders'));
  const deleteMutation = useMutation({
    mutationFn: (po: { id: number; reference: string }) => purchaseOrdersApi.delete(po.id),
    onSuccess: (_, po) => {
      toast.success(`${po.reference} deleted`);
      // The last one on a later page: back to the page before.
      if (orders.length === 1 && page > 1) setPage(page - 1);
      qc.invalidateQueries({ queryKey: ['purchase-orders'] });
    },
    onError: (e: any) => {
      toast.error(e.response?.data?.message ?? 'The server didn’t answer, so nothing was deleted.', { duration: 6000 });
      qc.invalidateQueries({ queryKey: ['purchase-orders'] });
    },
  });
  const confirmDelete = (o: any) => {
    if (RECEIVED_STATUSES.includes(o.status)) {
      toast.error(`${o.reference} can’t be deleted: goods have been received on it, so it’s part of your stock records.`, { duration: 6000 });
      return;
    }
    if (confirm(`Delete purchase order ${o.reference}${o.supplier?.name ? ` (${o.supplier.name})` : ''} for ${formatAmount(parseFloat(o.total || 0))}?\n\nThis can’t be undone.`)) deleteMutation.mutate(o);
  };

  const orders = data?.data || [];
  const meta = data?.meta ?? data; // the server sends the paging beside the rows

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div><h1 className="text-2xl font-bold text-gray-900">Purchase Orders</h1><p className="text-gray-500 text-sm">Manage stock replenishment orders</p></div>
        <button type="button" onClick={() => setShowModal(true)} className="flex items-center gap-2 bg-amber-500 hover:bg-amber-600 text-gray-900 font-semibold px-4 py-2.5 rounded-md text-sm"><Plus size={16} /> New PO</button>
      </div>
      <div className="bg-white rounded-md shadow-sm border border-gray-100 overflow-hidden">
        <div className="p-4 border-b border-gray-100 flex flex-wrap gap-3 items-center">
          <div className="relative flex-1 max-w-sm"><Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" /><input value={search} onChange={(e) => { setSearch(e.target.value); setPage(1); }} placeholder="Reference, supplier or product..." className="w-full pl-9 pr-4 py-2 border border-gray-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-amber-500" /></div>
          {(branchData as any[] || []).length > 1 && (
            <select value={branchId} onChange={(e) => { setBranchId(e.target.value); setPage(1); }} className="border border-gray-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500">
              <option value="">All Branches</option>
              {(branchData as any[]).map((b: any) => <option key={b.id} value={b.id}>{b.name}</option>)}
            </select>
          )}
        </div>
        {isLoading ? <div className="flex justify-center py-12"><Loader2 size={28} className="animate-spin text-amber-500" /></div> : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[800px]">
              <thead className="bg-gray-50"><tr>{['Reference', 'Date', 'Supplier', 'Items', 'Total', 'Status', 'Actions'].map(h => <th key={h} className="px-4 py-3 text-left text-xs font-semibold text-gray-500 uppercase tracking-wider">{h}</th>)}</tr></thead>
              <tbody className="divide-y divide-gray-100">
                {orders.length === 0 ? <tr><td colSpan={7} className="text-center py-12 text-gray-400"><Truck size={32} className="mx-auto mb-2" /><p>No purchase orders</p></td></tr>
                  : orders.map((o: any) => (
                    <tr key={o.id} className="hover:bg-gray-50">
                      <td className="px-4 py-3 text-sm font-mono font-medium text-gray-900">{o.reference}</td>
                      <td className="px-4 py-3 text-sm text-gray-600">{format(new Date(o.created_at), 'dd MMM yyyy')}</td>
                      <td className="px-4 py-3 text-sm text-gray-600">{o.supplier?.name}</td>
                      <td className="px-4 py-3 text-sm text-gray-600">{o.items_count || o.items?.length || '-'}</td>
                      <td className="px-4 py-3 text-sm font-semibold text-amber-600">{formatAmount(parseFloat(o.total || 0))}</td>
                      <td className="px-4 py-3"><span className={`inline-flex px-2 py-0.5 rounded-full text-xs font-medium capitalize ${STATUS_COLORS[o.status] || 'bg-gray-100 text-gray-600'}`}>{o.status?.replace('_', ' ')}</span></td>
                      <td className="px-4 py-3 text-right">
                        <RowActionsMenu
                          actions={[
                            { label: 'View / Print', icon: <Eye size={14} />, onClick: () => setViewingId(o.id) },
                            {
                              label: 'Approve',
                              icon: <CheckCircle size={14} />,
                              hidden: !(o.status === 'draft' || o.status === 'pending' || o.status === 'pending_approval'),
                              onClick: () => { if (confirm('Approve this PO?')) approveMutation.mutate(o.id); },
                            },
                            {
                              label: 'Receive Goods',
                              icon: <PackageCheck size={14} />,
                              hidden: !RECEIVABLE_STATUSES.includes(o.status),
                              onClick: () => setViewingId(o.id),
                            },
                            {
                              label: 'Delete',
                              icon: <Trash2 size={14} />,
                              danger: true,
                              hidden: !canDelete,
                              disabled: deleteMutation.isPending,
                              onClick: () => confirmDelete(o),
                            },
                          ]}
                        />
                      </td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
        )}
        <Pagination page={page} lastPage={meta?.last_page ?? 1} from={meta?.from} to={meta?.to} total={meta?.total} onPageChange={setPage} />
      </div>
      {showModal && <POModal onClose={() => setShowModal(false)} />}
      {viewingId != null && (
        <PODetailModal
          id={viewingId}
          onClose={() => setViewingId(null)}
          onReceive={(po) => setReceivingPO(po)}
        />
      )}
      {receivingPO && (
        <GoodsReceiptModal
          po={receivingPO}
          onClose={() => { setReceivingPO(null); setViewingId(null); }}
        />
      )}
    </div>
  );
}
