import { useMemo, useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import api from '../lib/axios';
import { useAuthStore } from '../stores/authStore';
import { Plus, X, ClipboardCheck, Check, AlertCircle, Download, CheckCircle2, Circle } from 'lucide-react';
import toast from 'react-hot-toast';
import { offlineMutate } from '../lib/offlineMutation';
import { settingsApi, branchesApi } from '../api';
import { fetchAllProducts } from '../lib/productSearch';
import jsPDF from 'jspdf';
import autoTable from 'jspdf-autotable';
import { useCurrencyStore } from '../stores/currencyStore';

const STATUS_COLORS: Record<string, string> = {
  draft: 'bg-gray-100 text-gray-600',
  in_progress: 'bg-blue-100 text-blue-700',
  completed: 'bg-emerald-100 text-emerald-700',
};

// A stocktake line counts either a product's stock row or an ingredient's —
// these read whichever relation is actually loaded on the item.
const itemName = (it: any): string => it.product?.name ?? it.ingredient?.name ?? '';
const itemSku = (it: any): string => it.product?.sku ?? it.ingredient?.sku ?? '';
const itemCategory = (it: any): string => it.product?.category?.name ?? '';
const itemUnit = (it: any): string => it.product?.unit?.abbreviation ?? it.ingredient?.unit?.abbreviation ?? it.ingredient?.stock_unit ?? '';
const isIngredientItem = (it: any): boolean => !it.product_id && !!it.ingredient_id;
/** A CSV field, quoted, with any quote inside doubled. */
const csvField = (v: unknown): string => `"${String(v ?? '').replace(/"/g, '""')}"`;
/** Text safe to put into the printed HTML sheet. */
const html = (v: unknown): string => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
const signedQty = (v: unknown): string => {
  if (v === null || v === undefined || v === '') return '-';
  const n = parseFloat(String(v));
  return (n > 0 ? '+' : '') + n;
};

export default function StocktakePage() {
  const { user } = useAuthStore();
  const { activeCurrency } = useCurrencyStore();
  const qc = useQueryClient();
  const [selected, setSelected] = useState<any>(null);
  const [countSheet, setCountSheet] = useState<Record<number, string>>({});
  const [filterStatus, setFilterStatus] = useState('');
  const [stockSheetModalOpen, setStockSheetModalOpen] = useState(false);
  const [includeQtyInSheet, setIncludeQtyInSheet] = useState(true);
  const [downloadingSheet, setDownloadingSheet] = useState(false);
  // A stocktake's count sheet: with quantities (expected, counted, variance) or
  // without — items only, with a blank column to write the count in (a blind count).
  const [countSheetFor, setCountSheetFor] = useState<{ id: number; reference?: string; detail?: unknown } | null>(null);
  const [countSheetWithQty, setCountSheetWithQty] = useState(true);
  const [preparingSheet, setPreparingSheet] = useState<'pdf' | 'csv' | 'print' | null>(null);
  const [newCountModalOpen, setNewCountModalOpen] = useState(false);
  const [newCountBranchId, setNewCountBranchId] = useState('');

  const { data, isLoading } = useQuery({
    queryKey: ['stocktakes', filterStatus],
    queryFn: () => api.get('/stocktakes', { params: { status: filterStatus || undefined } }).then(r => r.data?.data),
  });

  const { data: branchData } = useQuery({
    queryKey: ['branches'],
    queryFn: () => branchesApi.list().then(r => r.data?.data || []),
  });
  const branches: any[] = branchData || [];

  const { data: storeSettings } = useQuery({
    queryKey: ['settings'],
    queryFn: () => settingsApi.get().then(r => r.data?.data || {}),
    staleTime: 5 * 60 * 1000,
  });

  const { data: stocktakeDetail, isLoading: detailLoading } = useQuery({
    queryKey: ['stocktake', selected?.id],
    queryFn: async () => {
      const res = await api.get(`/stocktakes/${selected.id}`);
      const d = res.data?.data;
      const counts: Record<number, string> = {};
      d?.items?.forEach((it: any) => { counts[it.id] = it.counted_qty ?? ''; });
      setCountSheet(counts);
      return d;
    },
    enabled: !!selected?.id,
  });

  const createMutation = useMutation({
    mutationFn: (branchId: number | string) => offlineMutate(() => api.post('/stocktakes', { branch_id: branchId }), 'stocktakes', 'create', { branch_id: branchId }),
    onSuccess: (result) => {
      if (result.offline) toast.success('Stocktake queued offline — will sync when server is back');
      else { toast.success('Stocktake created!'); qc.invalidateQueries({ queryKey: ['stocktakes'] }); const d = (result as any).data?.data?.data; if (d) setSelected(d); }
      setNewCountModalOpen(false);
    },
    onError: (err: any) => toast.error(err?.response?.data?.message || 'Could not create stocktake'),
  });

  const openNewCountModal = () => {
    setNewCountBranchId(String(user?.branch?.id ?? branches[0]?.id ?? ''));
    setNewCountModalOpen(true);
  };

  const handleCreateStocktake = () => {
    if (!newCountBranchId) { toast.error('Select a branch first'); return; }
    createMutation.mutate(newCountBranchId);
  };

  const updateMutation = useMutation({
    mutationFn: ({ id, items }: any) => offlineMutate(() => api.put(`/stocktakes/${id}`, { items }), 'stocktakes', 'update', { items }, id),
    onSuccess: (result) => {
      if (result.offline) toast.success('Counts saved offline — will sync when server is back');
      else { toast.success('Counts saved!'); qc.invalidateQueries({ queryKey: ['stocktake', selected?.id] }); }
    },
    onError: (err: any) => toast.error(err?.response?.data?.message || 'Could not save counts'),
  });

  const completeMutation = useMutation({
    mutationFn: (id: number) => offlineMutate(() => api.post(`/stocktakes/${id}/complete`), 'stocktakes', 'complete', { _url: `/stocktakes/${id}/complete`, _method: 'POST' }, id),
    onSuccess: (result) => {
      if (result.offline) toast.success('Completion queued offline — will sync when server is back');
      else {
        toast.success('Stocktake completed - stock levels updated!');
        qc.invalidateQueries({ queryKey: ['stocktakes'] });
        qc.invalidateQueries({ queryKey: ['stocktake', selected?.id] });
        // Completing a count overwrites real stock quantities — refresh every
        // view that shows one, not just this stocktake's own record.
        qc.invalidateQueries({ queryKey: ['inventory'] });
        qc.invalidateQueries({ queryKey: ['inventory-low-count'] });
        qc.invalidateQueries({ queryKey: ['inventory-out-count'] });
        qc.invalidateQueries({ queryKey: ['pos-products'] });
        qc.invalidateQueries({ queryKey: ['products'] });
      }
    },
    onError: (err: any) => toast.error(err?.response?.data?.message || 'Could not complete stocktake'),
  });

  const stocktakes: any[] = data?.data ?? data ?? [];

  // A line counts as "entered" either from an unsaved keystroke in the sheet
  // or from a previously-saved counted_qty on the record itself.
  const isEntered = (it: any) => String(countSheet[it.id] ?? '').trim() !== '' || it.counted_qty !== null;

  // Computed client-side from whatever is currently typed so the cashier sees
  // the variance the instant they type a quantity, instead of only after a
  // round-trip to "Save Counts" (which used to be the only place it appeared).
  const getVariance = (it: any): number | null => {
    const raw = countSheet[it.id];
    if (raw !== undefined && String(raw).trim() !== '') {
      const n = parseFloat(raw);
      return Number.isNaN(n) ? null : n - parseFloat(it.expected_qty);
    }
    return it.variance ?? null;
  };

  const pendingUnsavedItems = () =>
    (stocktakeDetail?.items ?? [])
      .filter((it: any) => String(countSheet[it.id] ?? '').trim() !== '')
      .map((it: any) => ({ id: it.id, counted_qty: parseFloat(countSheet[it.id]) }));

  const handleSaveCounts = () => {
    if (!stocktakeDetail) return;
    // Only send lines the user actually entered a count for — staff count the
    // floor in batches, not all products in one sitting, so untouched rows
    // (still blank) must stay uncounted rather than being coerced to 0.
    const items = pendingUnsavedItems();
    if (items.length === 0) { toast.error('Enter at least one counted quantity first'); return; }
    updateMutation.mutate({ id: stocktakeDetail.id, items });
  };

  const handleComplete = async () => {
    if (!stocktakeDetail) return;
    // Auto-save any quantities still sitting unsaved in the sheet so
    // "Complete" always reflects what's on screen — previously, clicking
    // Complete without first clicking "Save Counts" silently skipped those
    // lines (no variance was ever computed for them).
    const items = pendingUnsavedItems();
    if (items.length > 0) {
      await updateMutation.mutateAsync({ id: stocktakeDetail.id, items });
    }
    completeMutation.mutate(stocktakeDetail.id);
  };

  // Stable ordering: only reshuffles on save/refetch (persisted data), never
  // mid-keystroke — biggest discrepancies surface first so it's obvious what
  // needs a re-check, already-counted-clean lines come next, and anything
  // still untouched sinks to the bottom.
  const sortedItems = useMemo(() => {
    const items: any[] = stocktakeDetail?.items ?? [];
    return [...items].sort((a, b) => {
      const aCounted = a.counted_qty !== null ? 1 : 0;
      const bCounted = b.counted_qty !== null ? 1 : 0;
      if (aCounted !== bCounted) return bCounted - aCounted;
      const aVar = Math.abs(a.variance ?? 0);
      const bVar = Math.abs(b.variance ?? 0);
      return bVar - aVar;
    });
  }, [stocktakeDetail]);

  const totalItems = stocktakeDetail?.items?.length ?? 0;
  const countedCount = stocktakeDetail?.items?.filter((it: any) => isEntered(it)).length ?? 0;
  const variances = stocktakeDetail?.items?.filter((it: any) => isEntered(it) && (getVariance(it) ?? 0) !== 0) ?? [];

  const downloadCsvForStocktake = (st: any, withQty: boolean) => {
    const ref = st.reference ?? 'stocktake';
    const date = new Date().toLocaleDateString();
    const rows = st.items ?? [];

    const csvLines = [
      `Stocktake Count Sheet${withQty ? '' : ' (blind count)'}`,
      `Reference: ${ref}`,
      `Date: ${date}`,
      `Branch: ${st.branch?.name ?? '-'}`,
      `Status: ${(st.status ?? '').replace('_', ' ')}`,
      ``,
      withQty
        ? `Item,SKU,Category,Type,Unit,Expected Qty,Counted Qty,Variance,Notes`
        : `#,Item,SKU,Category,Type,Unit,Counted Qty,Notes`,
      ...rows.map((it: any, i: number) => (withQty
        ? [csvField(itemName(it)), csvField(itemSku(it)), csvField(itemCategory(it)), isIngredientItem(it) ? 'Ingredient' : 'Product', csvField(itemUnit(it)),
            it.expected_qty ?? '', it.counted_qty ?? '', it.variance ?? '', '']
        : [i + 1, csvField(itemName(it)), csvField(itemSku(it)), csvField(itemCategory(it)), isIngredientItem(it) ? 'Ingredient' : 'Product', csvField(itemUnit(it)), '', '']
      ).join(',')),
    ];
    // A BOM so Excel opens names with accents (or "—") correctly.
    const blob = new Blob(['﻿' + csvLines.join('\r\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `count-sheet-${ref}-${withQty ? 'with-qty' : 'no-qty'}-${date.replace(/\//g, '-')}.csv`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
    toast.success('Count sheet downloaded');
  };

  const downloadPdfForStocktake = (st: any, withQty: boolean) => {
    const ref = st.reference ?? 'stocktake';
    const rows: any[] = st.items ?? [];
    const companyName = storeSettings?.company_name || 'Core POS';
    const generatedAt = new Date();
    const dateStr = generatedAt.toLocaleDateString();
    const timeStr = generatedAt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

    const doc = new jsPDF({ orientation: 'portrait', unit: 'pt', format: 'a4' });
    const pageWidth = doc.internal.pageSize.getWidth();
    const margin = 40;
    const VARIANCE_COL = 6;

    autoTable(doc, {
      head: withQty
        ? [['Item', 'SKU', 'Type', 'Unit', 'Expected', 'Counted', 'Variance']]
        : [['#', 'Item', 'SKU', 'Type', 'Unit', 'Counted Qty', 'Notes']],
      body: rows.map((it: any, i: number) => (withQty
        ? [itemName(it), itemSku(it), isIngredientItem(it) ? 'Ingredient' : 'Product', itemUnit(it), it.expected_qty ?? '', it.counted_qty ?? '-', signedQty(it.variance)]
        // Blind count: nothing that gives the system's quantity away — a blank to write the count in.
        : [String(i + 1), itemName(it), itemSku(it), isIngredientItem(it) ? 'Ingredient' : 'Product', itemUnit(it), '', ''])),
      startY: 108,
      margin: { left: margin, right: margin, bottom: 50 },
      theme: 'grid',
      styles: { font: 'helvetica', fontSize: 9, cellPadding: 6, lineColor: [225, 228, 232], lineWidth: 0.5 },
      headStyles: { fillColor: [30, 41, 59], textColor: 255, fontStyle: 'bold', halign: 'left' },
      alternateRowStyles: { fillColor: [248, 250, 252] },
      columnStyles: withQty
        ? {
            0: { cellWidth: 'auto' },
            1: { cellWidth: 90, font: 'courier', fontSize: 8 },
            2: { cellWidth: 55 },
            3: { cellWidth: 45, halign: 'center' },
            4: { cellWidth: 65, halign: 'right' },
            5: { cellWidth: 65, halign: 'right' },
            6: { cellWidth: 65, halign: 'right', fontStyle: 'bold' },
          }
        : {
            0: { cellWidth: 28, halign: 'right', textColor: [148, 163, 184] },
            1: { cellWidth: 'auto' },
            2: { cellWidth: 85, font: 'courier', fontSize: 8 },
            3: { cellWidth: 55 },
            4: { cellWidth: 40, halign: 'center' },
            5: { cellWidth: 75 },
            6: { cellWidth: 80 },
          },
      didParseCell: (data) => {
        // Highlight rows with a non-zero variance so discrepancies stand out on paper too.
        if (withQty && data.section === 'body' && data.column.index === VARIANCE_COL) {
          const raw = rows[data.row.index]?.variance;
          if (raw !== null && raw !== undefined && parseFloat(raw) !== 0) {
            data.cell.styles.textColor = parseFloat(raw) < 0 ? [220, 38, 38] : [5, 150, 105];
          }
        }
      },
      didDrawPage: () => {
        doc.setFillColor(30, 41, 59);
        doc.rect(0, 0, pageWidth, 70, 'F');
        doc.setTextColor(255, 255, 255);
        doc.setFont('helvetica', 'bold');
        doc.setFontSize(18);
        doc.text(companyName, margin, 32);
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(10);
        doc.setTextColor(203, 213, 225);
        doc.text(`Stocktake Count Sheet${withQty ? '' : ' (blind count)'}  ·  ${ref}  ·  ${(st.status ?? '').replace('_', ' ')}${st.branch?.name ? `  ·  ${st.branch.name}` : ''}`, margin, 50);

        doc.setFontSize(9);
        doc.text(`Generated: ${dateStr} ${timeStr}`, pageWidth - margin, 32, { align: 'right' });
        doc.text(`${rows.length} item${rows.length !== 1 ? 's' : ''}`, pageWidth - margin, 46, { align: 'right' });

        const pageCount = doc.getNumberOfPages();
        const pageHeight = doc.internal.pageSize.getHeight();
        doc.setDrawColor(225, 228, 232);
        doc.line(margin, pageHeight - 40, pageWidth - margin, pageHeight - 40);
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(8);
        doc.setTextColor(148, 163, 184);
        doc.text(`Page ${doc.getCurrentPageInfo().pageNumber} of ${pageCount}`, pageWidth - margin, pageHeight - 24, { align: 'right' });
        doc.text('Generated by Core POS — for internal stock-count use', margin, pageHeight - 24);
      },
    });

    doc.save(`count-sheet-${ref}-${withQty ? 'with-qty' : 'no-qty'}-${generatedAt.toISOString().slice(0, 10)}.pdf`);
    toast.success('Count sheet downloaded');
  };

  /** Makes the chosen count sheet — the stocktake's lines are fetched first when only its list row is to hand. */
  const runCountSheet = async (kind: 'pdf' | 'csv' | 'print') => {
    if (!countSheetFor) return;
    // The print window has to open straight from the click, before any wait,
    // or the browser blocks it as a pop-up.
    const win = kind === 'print' ? window.open('', '_blank') : null;
    if (kind === 'print' && !win) { toast.error('Pop-up blocked. Allow pop-ups and try again.'); return; }
    setPreparingSheet(kind);
    try {
      const st = countSheetFor.detail ?? (await api.get(`/stocktakes/${countSheetFor.id}`)).data?.data;
      if (!st) throw new Error('not found');
      if (kind === 'pdf') downloadPdfForStocktake(st, countSheetWithQty);
      else if (kind === 'csv') downloadCsvForStocktake(st, countSheetWithQty);
      else printCountSheet(st, countSheetWithQty, win as Window);
      setCountSheetFor(null);
    } catch {
      win?.close();
      toast.error('Could not prepare the count sheet — check the connection');
    } finally {
      setPreparingSheet(null);
    }
  };

  const downloadFullStockSheet = async () => {
    setDownloadingSheet(true);
    try {
      // Every product, not just the first 1000, so none is missing from the sheet.
      const [allProducts, ingredientsRes] = await Promise.all([
        fetchAllProducts(),
        api.get('/ingredients', { params: { per_page: 1000 } }),
      ]);
      const products: any[] = allProducts
        .map((p: any) => ({ name: p.name, sku: p.sku, category: p.category?.name ?? '-', unit: p.unit?.abbreviation ?? '', qty: p.total_stock ?? 0, type: 'Product' }));
      const ingredients: any[] = (ingredientsRes.data?.data?.data ?? ingredientsRes.data?.data ?? [])
        .map((i: any) => ({ name: i.name, sku: i.sku, category: '-', unit: i.unit?.abbreviation ?? i.stock_unit ?? '', qty: i.total_stock ?? 0, type: 'Ingredient' }));
      // Counted in the same physical walk-through as products, so they belong
      // on the same sheet rather than a separate export.
      const items = [...products, ...ingredients].sort((a, b) => (a.name ?? '').localeCompare(b.name ?? ''));

      const companyName = storeSettings?.company_name || 'Core POS';
      const branchName = user?.branch?.name ?? '';
      const generatedAt = new Date();
      const dateStr = generatedAt.toLocaleDateString();
      const timeStr = generatedAt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

      const doc = new jsPDF({ orientation: 'portrait', unit: 'pt', format: 'a4' });
      const pageWidth = doc.internal.pageSize.getWidth();
      const margin = 40;

      const head = includeQtyInSheet
        ? [['#', 'Item', 'SKU', 'Category', 'Type', 'Unit', 'Current Qty', 'Counted']]
        : [['#', 'Item', 'SKU', 'Category', 'Type', 'Unit', 'Counted Qty', 'Counted']];
      const body = items.map((it: any, i: number) => [
        String(i + 1),
        it.name ?? '',
        it.sku ?? '',
        it.category,
        it.type,
        it.unit ?? '',
        includeQtyInSheet ? String(it.qty ?? 0) : '',
        '', // Counted checkbox — drawn manually in didDrawCell below, ticked by hand once physically counted
      ]);
      const CHECKBOX_COL = 7;

      autoTable(doc, {
        head,
        body,
        startY: 108,
        margin: { left: margin, right: margin, bottom: 50 },
        theme: 'grid',
        styles: { font: 'helvetica', fontSize: 9, cellPadding: 6, lineColor: [225, 228, 232], lineWidth: 0.5 },
        headStyles: { fillColor: [30, 41, 59], textColor: 255, fontStyle: 'bold', halign: 'left' },
        alternateRowStyles: { fillColor: [248, 250, 252] },
        columnStyles: {
          0: { cellWidth: 28, halign: 'right', textColor: [148, 163, 184] },
          1: { cellWidth: 'auto' },
          2: { cellWidth: 90, font: 'courier', fontSize: 8 },
          3: { cellWidth: 80 },
          4: { cellWidth: 55 },
          5: { cellWidth: 45, halign: 'center' },
          6: { cellWidth: 65, halign: 'right', fontStyle: includeQtyInSheet ? 'bold' : 'normal' },
          7: { cellWidth: 50, halign: 'center' },
        },
        // Draw an empty tick-box square in the "Counted" column for the
        // physical counter to mark by hand once they've counted that line.
        didDrawCell: (data) => {
          if (data.section === 'body' && data.column.index === CHECKBOX_COL) {
            const size = 11;
            const x = data.cell.x + (data.cell.width - size) / 2;
            const y = data.cell.y + (data.cell.height - size) / 2;
            doc.setDrawColor(100, 116, 139);
            doc.setLineWidth(0.75);
            doc.rect(x, y, size, size);
          }
        },
        // Professional letterhead + footer, redrawn on every page
        didDrawPage: () => {
          // Header band
          doc.setFillColor(30, 41, 59);
          doc.rect(0, 0, pageWidth, 70, 'F');
          doc.setTextColor(255, 255, 255);
          doc.setFont('helvetica', 'bold');
          doc.setFontSize(18);
          doc.text(companyName, margin, 32);
          doc.setFont('helvetica', 'normal');
          doc.setFontSize(10);
          doc.setTextColor(203, 213, 225);
          doc.text('Stock Sheet' + (branchName ? `  ·  ${branchName}` : ''), margin, 50);

          doc.setFontSize(9);
          doc.text(`Generated: ${dateStr} ${timeStr}`, pageWidth - margin, 32, { align: 'right' });
          doc.text(`${items.length} item${items.length !== 1 ? 's' : ''} (${products.length} products, ${ingredients.length} ingredients)`, pageWidth - margin, 46, { align: 'right' });

          // Footer
          const pageCount = doc.getNumberOfPages();
          const pageHeight = doc.internal.pageSize.getHeight();
          doc.setDrawColor(225, 228, 232);
          doc.line(margin, pageHeight - 40, pageWidth - margin, pageHeight - 40);
          doc.setFont('helvetica', 'normal');
          doc.setFontSize(8);
          doc.setTextColor(148, 163, 184);
          doc.text(`Page ${doc.getCurrentPageInfo().pageNumber} of ${pageCount}`, pageWidth - margin, pageHeight - 24, { align: 'right' });
          doc.text('Generated by Core POS — for internal stock-count use', margin, pageHeight - 24);
        },
      });

      // Sign-off block on the final page: opening float, counter + checker
      // signatures (each with a date), and a comments box for the checker.
      const finalY = (doc as any).lastAutoTable?.finalY ?? 108;
      const pageHeight = doc.internal.pageSize.getHeight();
      const rowGap = 30;
      const commentsLabelGap = 18;
      const commentsBoxHeight = 54;
      const blockHeight = rowGap * 3 + commentsLabelGap + commentsBoxHeight;
      let y = Math.min(finalY + 30, pageHeight - 30 - blockHeight);

      doc.setDrawColor(100, 116, 139);
      doc.setTextColor(71, 85, 105);
      doc.setFontSize(9);

      // Row 0: Opening float — cash float the cashier starts the day with
      doc.line(margin, y, margin + 180, y);
      doc.text(`Opening Float (${activeCurrency?.symbol ?? '$'})`, margin, y + 12);
      doc.line(pageWidth - margin - 120, y, pageWidth - margin, y);
      doc.text('Date', pageWidth - margin - 120, y + 12);

      // Row 1: Counted by
      y += rowGap;
      doc.line(margin, y, margin + 180, y);
      doc.text('Counted by', margin, y + 12);
      doc.line(pageWidth - margin - 120, y, pageWidth - margin, y);
      doc.text('Date', pageWidth - margin - 120, y + 12);

      // Row 2: Checked by
      y += rowGap;
      doc.line(margin, y, margin + 180, y);
      doc.text('Checked by', margin, y + 12);
      doc.line(pageWidth - margin - 120, y, pageWidth - margin, y);
      doc.text('Date', pageWidth - margin - 120, y + 12);

      // Comments box — for the checker to note any discrepancies found
      y += rowGap + commentsLabelGap;
      doc.setFont('helvetica', 'bold');
      doc.text('Comments (Checker)', margin, y - 6);
      doc.setFont('helvetica', 'normal');
      doc.setDrawColor(203, 213, 225);
      doc.rect(margin, y, pageWidth - margin * 2, commentsBoxHeight);

      const filenameTag = includeQtyInSheet ? 'with-qty' : 'no-qty';
      doc.save(`stock-sheet-${filenameTag}-${generatedAt.toISOString().slice(0, 10)}.pdf`);
      toast.success('Stock sheet downloaded');
      setStockSheetModalOpen(false);
    } catch {
      toast.error('Failed to generate stock sheet');
    } finally {
      setDownloadingSheet(false);
    }
  };

  const printCountSheet = (st: any, withQty: boolean, win: Window) => {
    const ref = st.reference ?? 'stocktake';
    const date = new Date().toLocaleDateString();
    const rows: any[] = st.items ?? [];
    const cell = 'padding:6px 8px';
    // With quantities, a line already counted (saved counted_qty) shows its
    // real counted/variance values instead of a blank cell — the sheet doubles
    // as the walkthrough form (uncounted lines) and a printable results copy
    // (counted ones). Without, it is a blind count: no quantities at all, a
    // blank for every count.
    const rowsHtml = rows.map((it: any, idx: number) => {
      const lead = `
        <td style="${cell}">${idx + 1}</td>
        <td style="${cell}">${html(itemName(it))}</td>
        <td style="${cell}">${html(itemSku(it))}</td>
        <td style="${cell}">${html(itemCategory(it))}</td>
        <td style="${cell}">${isIngredientItem(it) ? 'Ingredient' : 'Product'}</td>
        <td style="${cell}">${html(itemUnit(it))}</td>`;
      if (!withQty) {
        return `<tr style="border-bottom:1px solid #e5e7eb">${lead}
        <td style="${cell};min-width:90px">&nbsp;</td>
        <td style="${cell};min-width:110px">&nbsp;</td></tr>`;
      }
      const counted = it.counted_qty !== null && it.counted_qty !== undefined;
      const variance = it.variance !== null && it.variance !== undefined ? parseFloat(it.variance) : null;
      const varianceColor = variance !== null && variance !== 0 ? (variance < 0 ? '#dc2626' : '#059669') : 'inherit';
      return `<tr style="border-bottom:1px solid #e5e7eb">${lead}
        <td style="${cell};text-align:center">${html(it.expected_qty ?? '')}</td>
        <td style="${cell};min-width:60px">${counted ? html(it.counted_qty) : '&nbsp;'}</td>
        <td style="${cell};min-width:60px;font-weight:bold;color:${varianceColor}">${variance !== null ? signedQty(variance) : '&nbsp;'}</td>
        <td style="${cell};min-width:80px">&nbsp;</td></tr>`;
    }).join('');
    const head = withQty
      ? '<th>#</th><th>Item</th><th>SKU</th><th>Category</th><th>Type</th><th>Unit</th><th>Expected</th><th>Counted</th><th>Variance</th><th>Notes</th>'
      : '<th>#</th><th>Item</th><th>SKU</th><th>Category</th><th>Type</th><th>Unit</th><th>Counted Qty</th><th>Notes</th>';
    const page = `<!DOCTYPE html><html><head><title>Count Sheet - ${html(ref)}</title>
      <style>body{font-family:Arial,sans-serif;font-size:12px}table{width:100%;border-collapse:collapse}th{background:#f3f4f6;padding:6px 8px;text-align:left;border-bottom:2px solid #d1d5db}@media print{button{display:none}}</style>
      </head><body>
      <h2 style="margin:0 0 4px">Stocktake Count Sheet${withQty ? '' : ' (blind count)'}</h2>
      <p style="margin:0 0 12px;color:#6b7280">Ref: ${html(ref)} &nbsp;|&nbsp; Date: ${date} &nbsp;|&nbsp; Branch: ${html(st.branch?.name ?? '-')}</p>
      <table>
        <thead><tr>${head}</tr></thead>
        <tbody>${rowsHtml}</tbody>
      </table>
      <p style="margin-top:24px;font-size:11px;color:#9ca3af">Counted by: _________________________ &nbsp;&nbsp; Date: _____________</p>
      </body></html>`;
    win.document.write(page);
    win.document.close();
    win.focus();
    win.print();
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">Stocktake / Cycle Count</h1>
          <p className="text-sm text-gray-500 mt-1">Count stock and reconcile variances</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button onClick={() => setStockSheetModalOpen(true)} className="flex items-center gap-2 px-4 py-2 bg-white border border-gray-200 text-gray-700 rounded-md text-sm font-semibold hover:bg-gray-50">
            <Download size={16} /> Stock Sheet
          </button>
          <button onClick={openNewCountModal} disabled={createMutation.isPending} className="flex items-center gap-2 px-4 py-2 bg-blue-600 text-white rounded-md text-sm font-semibold hover:bg-blue-700 disabled:opacity-50">
            <Plus size={16} /> Start New Count
          </button>
        </div>
      </div>

      <div className="flex flex-wrap gap-2">
        {['', 'draft', 'in_progress', 'completed'].map(s => (
          <button key={s} onClick={() => setFilterStatus(s)} className={`px-3 py-1.5 rounded-lg text-sm font-medium border capitalize ${filterStatus === s ? 'bg-gray-900 text-white border-gray-900' : 'border-gray-200 text-gray-600 hover:border-gray-400'}`}>{s || 'All'}</button>
        ))}
      </div>

      <div className="bg-white rounded-lg border border-gray-100 overflow-hidden">
        {isLoading ? <div className="p-8 text-center text-gray-400">Loading...</div> : stocktakes.length === 0 ? (
          <div className="p-8 text-center text-gray-400"><ClipboardCheck size={32} className="mx-auto mb-2" /><p>No stocktakes</p></div>
        ) : (
          <div className="overflow-x-auto">
          <table className="w-full min-w-[640px]">
            <thead className="bg-gray-50 border-b border-gray-100">
              <tr className="text-xs font-semibold text-gray-500 uppercase">
                <th className="text-left px-4 py-3">Reference</th>
                <th className="text-left px-4 py-3">Branch</th>
                <th className="text-left px-4 py-3">Status</th>
                <th className="text-left px-4 py-3">Date</th>
                <th className="px-4 py-3"></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-50">
              {stocktakes.map((st: any) => (
                <tr key={st.id} className="hover:bg-gray-50 cursor-pointer" onClick={() => setSelected(st)}>
                  <td className="px-4 py-3 font-mono text-sm">{st.reference}</td>
                  <td className="px-4 py-3 text-sm">{st.branch?.name ?? '-'}</td>
                  <td className="px-4 py-3"><span className={`px-2 py-1 rounded-full text-xs font-medium capitalize ${STATUS_COLORS[st.status]}`}>{st.status.replace('_',' ')}</span></td>
                  <td className="px-4 py-3 text-xs text-gray-400">{new Date(st.created_at).toLocaleDateString()}</td>
                  <td className="px-4 py-3 text-right">
                    <button
                      onClick={(e) => { e.stopPropagation(); setCountSheetFor({ id: st.id, reference: st.reference }); }}
                      title="Download or print this count sheet"
                      className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-semibold text-blue-700 bg-blue-50 hover:bg-blue-100 rounded-md border border-blue-200 transition-colors"
                    >
                      <Download size={12} /> Count sheet
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          </div>
        )}
      </div>

      {/* Start New Count modal — pick which branch to count */}
      {newCountModalOpen && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-lg shadow-2xl w-full max-w-sm p-6 space-y-4">
            <div className="flex items-center justify-between">
              <h2 className="font-bold text-gray-900">Start New Count</h2>
              <button onClick={() => setNewCountModalOpen(false)}><X size={18} className="text-gray-400" /></button>
            </div>
            <div>
              <label className="text-xs font-semibold text-gray-500 uppercase tracking-wider block mb-1.5">Branch</label>
              <select
                value={newCountBranchId}
                onChange={e => setNewCountBranchId(e.target.value)}
                className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
              >
                {branches.length === 0 && <option value="">No branches available</option>}
                {branches.map((b: any) => <option key={b.id} value={b.id}>{b.name}</option>)}
              </select>
              <p className="text-xs text-gray-400 mt-1.5">Every product and ingredient currently stocked at this branch will be added to the count sheet.</p>
            </div>
            <button
              onClick={handleCreateStocktake}
              disabled={createMutation.isPending || !newCountBranchId}
              className="w-full flex items-center justify-center gap-2 py-2.5 bg-blue-600 text-white rounded-md text-sm font-semibold hover:bg-blue-700 disabled:opacity-50"
            >
              <Plus size={14} /> {createMutation.isPending ? 'Creating...' : 'Create Stocktake'}
            </button>
          </div>
        </div>
      )}

      {/* Full Stock Sheet download modal */}
      {stockSheetModalOpen && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-lg shadow-2xl w-full max-w-sm p-6 space-y-4">
            <div className="flex items-center justify-between">
              <h2 className="font-bold text-gray-900">Download Stock Sheet</h2>
              <button onClick={() => setStockSheetModalOpen(false)}><X size={18} className="text-gray-400" /></button>
            </div>
            <p className="text-sm text-gray-500">Export all products and ingredients to a sheet for physical stocktaking.</p>
            <label className="flex items-center gap-2.5 cursor-pointer">
              <input
                type="checkbox"
                checked={includeQtyInSheet}
                onChange={e => setIncludeQtyInSheet(e.target.checked)}
                className="w-4 h-4 accent-blue-600"
              />
              <span className="text-sm text-gray-700">Include current quantities</span>
            </label>
            <p className="text-xs text-gray-400">
              {includeQtyInSheet
                ? 'The sheet will include the current system quantity next to each item.'
                : 'The sheet will list items only, with a blank column for the physical count.'}
            </p>
            <button
              onClick={downloadFullStockSheet}
              disabled={downloadingSheet}
              className="w-full flex items-center justify-center gap-2 py-2.5 bg-blue-600 text-white rounded-md text-sm font-semibold hover:bg-blue-700 disabled:opacity-50"
            >
              <Download size={14} /> {downloadingSheet ? 'Preparing...' : 'Download PDF'}
            </button>
          </div>
        </div>
      )}

      {/* A stocktake's count sheet — with or without quantities. Above the full-page detail view. */}
      {countSheetFor && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-[60] p-4">
          <div className="bg-white rounded-lg shadow-2xl w-full max-w-sm p-6 space-y-4" role="dialog" aria-modal="true" aria-labelledby="count-sheet-title">
            <div className="flex items-center justify-between">
              <h2 id="count-sheet-title" className="font-bold text-gray-900">Count Sheet{countSheetFor.reference ? ` — ${countSheetFor.reference}` : ''}</h2>
              <button onClick={() => setCountSheetFor(null)} aria-label="Close"><X size={18} className="text-gray-400" /></button>
            </div>
            <fieldset className="space-y-2">
              <legend className="sr-only">Quantities on the sheet</legend>
              {([
                [true, 'With quantities', 'Each item’s expected (system) quantity, what was counted, and the variance.'],
                [false, 'Without quantities', 'Items only, with a blank column to write the count in — for a blind count, so counters don’t see what the system expects.'],
              ] as [boolean, string, string][]).map(([value, label, hint]) => (
                <label key={label} className={`flex items-start gap-2.5 cursor-pointer rounded-md border px-3 py-2.5 ${countSheetWithQty === value ? 'border-blue-500 bg-blue-50' : 'border-gray-200 hover:border-gray-300'}`}>
                  <input type="radio" name="count-sheet-qty" checked={countSheetWithQty === value} onChange={() => setCountSheetWithQty(value)} className="mt-0.5 w-4 h-4 accent-blue-600" />
                  <span>
                    <span className="block text-sm font-semibold text-gray-900">{label}</span>
                    <span className="block text-xs text-gray-500 mt-0.5">{hint}</span>
                  </span>
                </label>
              ))}
            </fieldset>
            <div className="grid grid-cols-3 gap-2">
              {([['pdf', 'PDF'], ['csv', 'CSV'], ['print', 'Print']] as const).map(([kind, label]) => (
                <button
                  key={kind}
                  onClick={() => runCountSheet(kind)}
                  disabled={preparingSheet !== null}
                  className={`flex items-center justify-center gap-1.5 py-2.5 rounded-md text-sm font-semibold disabled:opacity-50 ${kind === 'pdf' ? 'bg-blue-600 text-white hover:bg-blue-700' : 'border border-gray-200 text-gray-700 hover:bg-gray-50'}`}
                >
                  <Download size={14} /> {preparingSheet === kind ? '…' : label}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* Stocktake Detail — full page for proper visibility while counting */}
      {selected && (
        <div className="fixed inset-0 bg-white z-50 flex flex-col">
          <div className="flex items-center justify-between px-6 py-4 border-b flex-shrink-0">
            <div>
              <h2 className="text-lg font-bold text-gray-900">{stocktakeDetail?.reference ?? selected.reference}</h2>
              {stocktakeDetail && <span className={`text-xs px-2 py-0.5 rounded-full font-medium capitalize ${STATUS_COLORS[stocktakeDetail.status]}`}>{stocktakeDetail.status.replace('_',' ')}</span>}
            </div>
            <div className="flex items-center gap-2">
              {stocktakeDetail && (
                <button
                  onClick={() => setCountSheetFor({ id: stocktakeDetail.id, reference: stocktakeDetail.reference, detail: stocktakeDetail })}
                  title="Download or print this count sheet"
                  className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-blue-700 bg-blue-50 hover:bg-blue-100 rounded-md border border-blue-200 transition-colors"
                >
                  <Download size={13} /> Count sheet
                </button>
              )}
              <button onClick={() => setSelected(null)}><X size={20} className="text-gray-400" /></button>
            </div>
          </div>
          <div className="flex-1 overflow-y-auto p-6">
            <div className="max-w-4xl mx-auto">
              {detailLoading ? <div className="text-center text-gray-400 py-8">Loading...</div> : (
                <div className="space-y-4">
                  <div className="flex items-center gap-4 bg-gray-50 border border-gray-100 rounded-md px-4 py-2.5">
                    <div className="flex items-center gap-1.5 text-sm">
                      <CheckCircle2 size={15} className="text-blue-600" />
                      <span className="font-semibold text-gray-900">{countedCount}</span>
                      <span className="text-gray-500">of {totalItems} counted</span>
                    </div>
                    <div className="w-px h-4 bg-gray-200" />
                    <div className="flex items-center gap-1.5 text-sm">
                      <AlertCircle size={15} className={variances.length > 0 ? 'text-amber-600' : 'text-gray-300'} />
                      <span className={`font-semibold ${variances.length > 0 ? 'text-amber-700' : 'text-gray-400'}`}>{variances.length}</span>
                      <span className="text-gray-500">variance{variances.length === 1 ? '' : 's'}</span>
                    </div>
                    <div className="flex-1" />
                    <div className="h-1.5 w-28 bg-gray-200 rounded-full overflow-hidden">
                      <div className="h-full bg-blue-600 rounded-full transition-all" style={{ width: `${totalItems ? (countedCount / totalItems) * 100 : 0}%` }} />
                    </div>
                  </div>
                  {variances.length > 0 && (
                    <div className="bg-amber-50 border border-amber-200 rounded-md p-3 flex items-start gap-2">
                      <AlertCircle size={16} className="text-amber-600 flex-shrink-0 mt-0.5" />
                      <p className="text-xs text-amber-700"><strong>{variances.length} variance{variances.length > 1 ? 's' : ''} found.</strong> Review before completing.</p>
                    </div>
                  )}
                  <div className="overflow-x-auto">
                  <table className="w-full min-w-[640px] text-sm">
                    <thead><tr className="text-xs text-gray-400 uppercase border-b">
                      <th className="text-left pb-2 w-6"></th>
                      <th className="text-left pb-2">Item</th>
                      <th className="text-right pb-2">Expected</th>
                      <th className="text-right pb-2">Counted</th>
                      <th className="text-right pb-2">Variance</th>
                    </tr></thead>
                    <tbody>
                      {sortedItems.map((it: any) => {
                        const entered = isEntered(it);
                        const variance = getVariance(it);
                        const hasVariance = entered && (variance ?? 0) !== 0;
                        return (
                        <tr key={it.id} className={`border-b border-gray-50 ${hasVariance ? 'bg-amber-50/50' : entered ? 'bg-emerald-50/30' : ''}`}>
                          <td className="py-2">
                            {entered
                              ? <CheckCircle2 size={14} className="text-emerald-600" />
                              : <Circle size={14} className="text-gray-200" />}
                          </td>
                          <td className={`py-2 ${entered ? 'text-gray-900' : 'text-gray-400'}`}>
                            {itemName(it) || <span className="italic text-gray-400">Unknown item (#{it.product_id ?? it.ingredient_id})</span>}
                            {isIngredientItem(it) && <span className="ml-1.5 text-[10px] font-semibold text-amber-600 bg-amber-50 px-1.5 py-0.5 rounded-full align-middle">Ingredient</span>}
                          </td>
                          <td className="py-2 text-right text-gray-500">
                            {it.expected_qty}
                            {itemUnit(it) && <span className="text-gray-400 text-xs ml-1">{itemUnit(it)}</span>}
                          </td>
                          <td className="py-2 text-right">
                            {stocktakeDetail.status === 'completed' ? (
                              <span className="font-semibold">{it.counted_qty ?? '-'}</span>
                            ) : (
                              <input
                                type="number"
                                min="0"
                                step="any"
                                inputMode="decimal"
                                value={countSheet[it.id] ?? ''}
                                onChange={e => setCountSheet(cs => ({...cs, [it.id]: e.target.value}))}
                                className="w-20 text-right border border-gray-200 rounded-lg px-2 py-1 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                                placeholder="0"
                              />
                            )}
                          </td>
                          <td className={`py-2 text-right font-semibold ${!entered ? 'text-gray-300' : (variance ?? 0) < 0 ? 'text-red-600' : (variance ?? 0) > 0 ? 'text-emerald-600' : 'text-gray-400'}`}>
                            {entered && variance !== null ? (variance > 0 ? '+' : '') + variance : '-'}
                          </td>
                        </tr>
                        );
                      })}
                    </tbody>
                  </table>
                  </div>
                </div>
              )}
            </div>
          </div>
          {stocktakeDetail?.status !== 'completed' && (
            <div className="flex gap-3 px-6 py-4 border-t flex-shrink-0">
              <div className="max-w-4xl mx-auto w-full flex gap-3">
                <button onClick={handleSaveCounts} disabled={updateMutation.isPending} className="flex-1 flex items-center justify-center gap-2 py-2.5 border-2 border-blue-200 text-blue-600 rounded-md text-sm font-semibold hover:bg-blue-50 disabled:opacity-50">
                  Save Counts
                </button>
                <button onClick={handleComplete} disabled={completeMutation.isPending || updateMutation.isPending} className="flex-1 flex items-center justify-center gap-2 py-2.5 bg-emerald-600 text-white rounded-md text-sm font-semibold hover:bg-emerald-700 disabled:opacity-50">
                  <Check size={14} /> Complete & Update Stock
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
