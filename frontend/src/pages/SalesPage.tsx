import { useEffect, useRef, useState } from 'react';
import { productFullName } from '../lib/edition';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { salesApi, settingsApi, branchesApi, refundsApi, productsApi } from '../api';
import RowActionsMenu from '../components/ui/RowActionsMenu';
import { Search, Eye, Loader2, Printer, Receipt, Undo2, X, Calendar, Download, FileText, FileSpreadsheet } from 'lucide-react';
import Pagination from '../components/ui/Pagination';
import { pageMeta } from '../lib/pageMeta';
import { useCurrencyStore } from '../stores/currencyStore';
import { useHardwareStore } from '../stores/hardwareStore';
import { useAuthStore } from '../stores/authStore';
import { buildReceiptDataFromSale, printReceipt, resolveReceiptPrintMode } from '../lib/hardware/printer';
import { companyLogo } from '../lib/companyLogo';
import { format } from 'date-fns';
import toast from 'react-hot-toast';
import jsPDF from 'jspdf';
import autoTable from 'jspdf-autotable';
import { exportToExcelMultiSheet } from '../utils/excel';
import { isWeighed, piecesAndKg, qtyText } from '../lib/weighed';

const STATUS_COLORS: Record<string, string> = {
  completed: 'bg-green-100 text-green-700',
  pending: 'bg-yellow-100 text-yellow-700',
  voided: 'bg-red-100 text-red-700',
  refunded: 'bg-blue-100 text-blue-700',
  partially_refunded: 'bg-purple-100 text-purple-700',
};

function RefundModal({ sale, onClose, formatAmount }: { sale: any; onClose: () => void; formatAmount: (v: number) => string }) {
  const qc = useQueryClient();
  const [qtys, setQtys] = useState<Record<number, string>>({});
  const [restock, setRestock] = useState(true);
  const [reason, setReason] = useState('');

  const { data: priorRefunds = [] } = useQuery({
    queryKey: ['refunds', sale.id],
    queryFn: () => refundsApi.list({ sale_id: sale.id }).then((r) => r.data?.data?.data ?? r.data?.data ?? []),
  });

  const items: any[] = sale.items ?? [];
  const alreadyRefundedBySaleItem: Record<number, number> = {};
  for (const refund of priorRefunds as any[]) {
    for (const ri of refund.items ?? []) {
      alreadyRefundedBySaleItem[ri.sale_item_id] = (alreadyRefundedBySaleItem[ri.sale_item_id] ?? 0) + parseFloat(ri.quantity);
    }
  }
  const refundableFor = (item: any) => Math.max(0, parseFloat(item.quantity) - (alreadyRefundedBySaleItem[item.id] ?? 0));

  const refundMutation = useMutation({
    mutationFn: () => {
      const selected = items
        .map((item) => ({ sale_item_id: item.id, quantity: parseFloat(qtys[item.id] || '0'), restock }))
        .filter((i) => i.quantity > 0);
      return refundsApi.create({ sale_id: sale.id, reason: reason || undefined, items: selected });
    },
    onSuccess: (r) => {
      // Points the sale was paid with went back onto the customer's balance —
      // that part of the refund isn't handed back as money.
      const loyalty = r.data?.data?.loyalty;
      const refunded = parseFloat(r.data?.data?.amount ?? '0') || 0;
      if (loyalty?.points_returned > 0) {
        toast.success(
          `Refund processed. ${Number(loyalty.points_returned).toLocaleString()} points (${formatAmount(loyalty.value_returned)}) went back to the customer's balance — pay back ${formatAmount(Math.max(0, refunded - loyalty.value_returned))}.`,
          { duration: 10000 },
        );
      } else {
        toast.success(loyalty?.points_taken_back > 0 ? `Refund processed — ${Number(loyalty.points_taken_back).toLocaleString()} loyalty points taken back` : 'Refund processed');
      }
      qc.invalidateQueries({ queryKey: ['sales'] });
      qc.invalidateQueries({ queryKey: ['sale', sale.id] });
      // A restocked refund puts stock back — refresh every view that shows a
      // quantity, not just this sale's own record.
      qc.invalidateQueries({ queryKey: ['inventory'] });
      qc.invalidateQueries({ queryKey: ['inventory-low-count'] });
      qc.invalidateQueries({ queryKey: ['inventory-out-count'] });
      qc.invalidateQueries({ queryKey: ['pos-products'] });
      qc.invalidateQueries({ queryKey: ['products'] });
      onClose();
    },
    onError: (e: any) => toast.error(e.response?.data?.message ?? 'Refund failed — check the local server is reachable'),
  });

  const totalRefund = items.reduce((s, item) => {
    const q = parseFloat(qtys[item.id] || '0');
    return s + (q > 0 ? (parseFloat(item.total) / parseFloat(item.quantity)) * q : 0);
  }, 0);

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 p-4">
      <div className="bg-white rounded-lg w-full max-w-lg shadow-2xl max-h-[85vh] flex flex-col">
        <div className="flex items-center justify-between p-6 border-b flex-shrink-0">
          <h2 className="text-lg font-bold flex items-center gap-2"><Undo2 size={18} className="text-red-500" /> Refund — {sale.reference}</h2>
          <button type="button" onClick={onClose}><X size={20} className="text-gray-400" /></button>
        </div>
        <div className="flex-1 overflow-y-auto p-6 space-y-4">
          <div className="border rounded-lg overflow-hidden">
            <div className="overflow-x-auto">
            <table className="w-full text-sm min-w-[480px]">
              <thead className="bg-gray-50"><tr>
                <th className="px-3 py-2 text-left text-xs text-gray-500">Product</th>
                <th className="px-3 py-2 text-right text-xs text-gray-500">Sold</th>
                <th className="px-3 py-2 text-right text-xs text-gray-500">Refundable</th>
                <th className="px-3 py-2 text-right text-xs text-gray-500 w-24">Refund Qty</th>
              </tr></thead>
              <tbody className="divide-y divide-gray-100">
                {items.map((item) => {
                  const max = refundableFor(item);
                  return (
                    <tr key={item.id} className={max === 0 ? 'opacity-40' : ''}>
                      <td className="px-3 py-2">{item.product?.name}</td>
                      <td className="px-3 py-2 text-right text-gray-500 whitespace-nowrap">{qtyText(parseFloat(item.quantity) || 0, isWeighed(item))}</td>
                      <td className="px-3 py-2 text-right text-gray-500">{max}</td>
                      <td className="px-3 py-2 text-right">
                        <input
                          type="number"
                          min={0}
                          max={max}
                          step="0.001"
                          disabled={max === 0}
                          value={qtys[item.id] ?? ''}
                          onChange={(e) => setQtys((q) => ({ ...q, [item.id]: e.target.value }))}
                          className="w-20 text-right border border-gray-200 rounded px-2 py-1 text-sm focus:outline-none focus:ring-1 focus:ring-red-500 disabled:bg-gray-50"
                        />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            </div>
          </div>
          <label className="flex items-center gap-2.5 cursor-pointer">
            <input type="checkbox" checked={restock} onChange={(e) => setRestock(e.target.checked)} className="w-4 h-4 accent-red-600" />
            <span className="text-sm text-gray-700">Return items to stock</span>
          </label>
          <div>
            <label className="text-sm font-medium text-gray-700">Reason (optional)</label>
            <textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={2} className="mt-1 w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-red-500 resize-none" />
          </div>
          <div className="flex justify-between text-base font-bold border-t pt-3">
            <span>Refund Total</span><span className="text-red-600">{formatAmount(totalRefund)}</span>
          </div>
        </div>
        <div className="p-6 border-t flex-shrink-0">
          <button
            type="button"
            onClick={() => refundMutation.mutate()}
            disabled={refundMutation.isPending || totalRefund <= 0}
            className="w-full flex items-center justify-center gap-2 py-3 bg-red-600 hover:bg-red-700 text-white font-semibold rounded-lg text-sm disabled:opacity-50"
          >
            {refundMutation.isPending ? <Loader2 size={16} className="animate-spin" /> : <Undo2 size={16} />}
            Process Refund
          </button>
        </div>
      </div>
    </div>
  );
}

export default function SalesPage() {
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [perPage, setPerPage] = useState(50);
  const [branchId, setBranchId] = useState('');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  // Product picker: narrows to one exact product (the search box can match several).
  const [product, setProduct] = useState<{ id: number; name: string } | null>(null);
  const [productQuery, setProductQuery] = useState('');
  const [showProductPicker, setShowProductPicker] = useState(false);
  const productPickerRef = useRef<HTMLDivElement>(null);
  const [selectedSale, setSelectedSale] = useState<any>(null);
  const [refundSale, setRefundSale] = useState<any>(null);
  const [openMenuId, setOpenMenuId] = useState<number | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [showExportMenu, setShowExportMenu] = useState(false);
  // The Products sold table above the list: each product's own quantity and kg for the period.
  const [showProductsSold, setShowProductsSold] = useState(true);
  const [exporting, setExporting] = useState(false);
  const exportMenuRef = useRef<HTMLDivElement>(null);
  const { hasPermission, hasRole } = useAuthStore();
  const canRefund = hasPermission('process_refunds') || hasRole('admin');
  const hw = useHardwareStore();
  const { activeCurrency, format: formatAmount } = useCurrencyStore();
  const currency = activeCurrency?.symbol ?? '$';

  const { data: storeSettings } = useQuery({
    queryKey: ['settings'],
    queryFn: () => settingsApi.get().then(r => r.data?.data || {}),
    staleTime: 5 * 60 * 1000,
  });

  const { data: branchData } = useQuery({
    queryKey: ['branches'],
    queryFn: () => branchesApi.list().then(r => r.data?.data || []),
    staleTime: 120000,
  });

  // Shared by the paginated list query and the "export everything currently
  // filtered" actions below, so the two never drift apart.
  const salesFilterParams = (extra: Record<string, unknown> = {}) => ({
    search,
    ...(branchId ? { branch_id: Number(branchId) } : {}),
    ...(dateFrom ? { date_from: dateFrom } : {}),
    ...(dateTo ? { date_to: dateTo } : {}),
    // Date pickers mean this browser's calendar days, not UTC ones.
    tz: Intl.DateTimeFormat().resolvedOptions().timeZone || undefined,
    // No dates picked: the day that's still open, so the list starts again after each Day End.
    ...(!dateFrom && !dateTo ? { since_day_end: 1 } : {}),
    ...(product ? { product_id: product.id } : {}),
    ...extra,
  });

  const { data, isLoading, isPlaceholderData } = useQuery({
    queryKey: ['sales', search, page, perPage, branchId, dateFrom, dateTo, product?.id],
    queryFn: () => salesApi.list(salesFilterParams({ page, per_page: perPage })).then(r => ({ ...r.data?.data, summary: r.data?.summary })),
    // Keep the current page on screen while the next one loads, and pick up
    // sales rung up on other tills while this page is left open.
    placeholderData: keepPreviousData,
    refetchInterval: 30000,
  });

  const { data: productFound, isFetching: productsLoading } = useQuery({
    queryKey: ['sales-product-picker', productQuery],
    queryFn: () => productsApi.list({ search: productQuery, per_page: 50 })
      .then(r => ({ rows: (r.data?.data?.data ?? []) as any[], total: Number(r.data?.data?.total ?? 0) })),
    enabled: showProductPicker,
    staleTime: 30000,
  });
  const productOptions = productFound?.rows ?? [];
  const moreProductOptions = Math.max(0, (productFound?.total ?? 0) - productOptions.length);

  useEffect(() => {
    if (!showProductPicker) return;
    const onClickOutside = (e: MouseEvent) => {
      if (productPickerRef.current && !productPickerRef.current.contains(e.target as Node)) setShowProductPicker(false);
    };
    document.addEventListener('mousedown', onClickOutside);
    return () => document.removeEventListener('mousedown', onClickOutside);
  }, [showProductPicker]);

  const pickProduct = (p: { id: number; name: string } | null) => {
    setProduct(p);
    setProductQuery('');
    setShowProductPicker(false);
    setPage(1);
  };

  // Close the row's "..." actions menu, or the export menu, on an outside click.
  useEffect(() => {
    if (openMenuId === null && !showExportMenu) return;
    const onClickOutside = (e: MouseEvent) => {
      if (openMenuId !== null && menuRef.current && !menuRef.current.contains(e.target as Node)) setOpenMenuId(null);
      if (showExportMenu && exportMenuRef.current && !exportMenuRef.current.contains(e.target as Node)) setShowExportMenu(false);
    };
    document.addEventListener('mousedown', onClickOutside);
    return () => document.removeEventListener('mousedown', onClickOutside);
  }, [openMenuId, showExportMenu]);

  const branchName = branchId ? (branchData as any[] || []).find((b: any) => String(b.id) === branchId)?.name : null;
  const dayEndAt: string | null = data?.summary?.day_end_at ?? null;
  const sinceDayEndLabel = data?.summary?.each_branch
    ? "Since each branch's last Day End"
    : dayEndAt ? `Since Day End, ${format(new Date(dayEndAt), 'EEE d MMM HH:mm')}` : 'No Day End run yet — every sale';
  const dateRangeLabel = dateFrom || dateTo ? `${dateFrom || 'earliest'} to ${dateTo || 'today'}` : sinceDayEndLabel;
  const focusLabel = product ? `Product: ${product.name}` : search ? `Search: "${search}"` : '';

  // Pulls every sale matching the current filters (not just the visible page)
  // so an export reflects what the user has filtered for, not one page of it.
  const fetchAllFilteredSales = async (): Promise<any[]> => {
    const res = await salesApi.list(salesFilterParams({ page: 1, per_page: 5000 })).then(r => r.data?.data);
    return res?.data || [];
  };

  // When the search matched products (e.g. "hunters"), rows and exports show
  // just those products' lines — their quantity and money, not the whole basket.
  const productIds: number[] = data?.summary?.product_ids ?? [];
  const productFocus = productIds.length > 0;
  const shownItems = (s: any): any[] => {
    const items: any[] = s.items || [];
    return productFocus ? items.filter((it: any) => productIds.includes(Number(it.product_id))) : items;
  };
  const round3 = (n: number) => Math.round(n * 1000) / 1000;

  // A line's own quantity: "2.000 kg" weighed, "2" by the piece. Each product
  // keeps its own — a sale's lines are never added up into one lump of mixed
  // weights (2 kg chicken + 1 kg blade + 2 kg super blade is not "5").
  const lineQty = (it: any): string => qtyText(parseFloat(it.quantity) || 0, isWeighed(it));
  const lineTotal = (s: any): number =>
    shownItems(s).reduce((sum: number, it: any) => sum + (parseFloat(it.total) || 0), 0);

  // One row per product on each sale, with its own quantity and unit, so a
  // spreadsheet can add up the kg of any one product.
  const exportHead = ['Reference', 'Date', 'Product', 'Qty', 'Unit', 'Unit Price', 'Line Total', 'Customer', 'Cashier', 'Sale Total', 'Status'];

  const saleExportRows = (s: any): any[][] => {
    const date = format(new Date(s.created_at), 'dd MMM yyyy HH:mm');
    const who = [s.customer?.name || 'Walk-in', s.cashier?.name || '', formatAmount(parseFloat(s.total)), s.status];
    const items = shownItems(s);
    if (items.length === 0) return [[s.reference, date, `${s.items_count || 0} items`, '', '', '', '', ...who]];
    return items.map((it: any) => [
      s.reference, date, it.product?.name ?? '', round3(parseFloat(it.quantity) || 0), isWeighed(it) ? 'kg' : 'pcs',
      formatAmount(parseFloat(it.label_price ?? it.unit_price)), formatAmount(parseFloat(it.total)), ...who,
    ]);
  };

  // Each product's own total for the period: pieces, and kg weighed.
  const productQty = (p: any): string => piecesAndKg(p.pieces ?? p.quantity, p.kg ?? 0);
  const productSummaryLine = (): string =>
    (data?.summary?.products ?? []).map((p: any) => `${p.name}: ${productQty(p)} sold (${formatAmount(p.amount)})`).join('  ·  ');

  const handleExportExcel = async () => {
    setShowExportMenu(false);
    setExporting(true);
    try {
      const sales = await fetchAllFilteredSales();
      const products: any[] = data?.summary?.products ?? [];
      exportToExcelMultiSheet(
        [
          {
            name: 'Sales',
            rows: [
              ...(productFocus ? [[focusLabel, dateRangeLabel, productSummaryLine()], []] : []),
              exportHead,
              ...sales.flatMap(saleExportRows),
            ],
          },
          ...(products.length > 0 ? [{
            name: 'Products sold',
            rows: [
              ['Product', 'SKU', 'Pieces', 'Weight (kg)', 'Sold for', 'Sales', 'Refunded'],
              ...products.map((p: any) => [p.name, p.sku ?? '', p.pieces || '', p.kg || '', formatAmount(p.amount), p.sales, p.refunded_qty || '']),
              [],
              [dateRangeLabel],
            ],
          }] : []),
        ],
        `sales-history-${format(new Date(), 'yyyy-MM-dd')}`
      );
      toast.success(`Exported ${sales.length} sale${sales.length !== 1 ? 's' : ''}`);
    } catch {
      toast.error('Could not export sales — check the local server is reachable');
    } finally {
      setExporting(false);
    }
  };

  const handleExportPdf = async () => {
    setShowExportMenu(false);
    setExporting(true);
    try {
      const sales = await fetchAllFilteredSales();
      const companyName = storeSettings?.company_name || productFullName();
      const generatedAt = new Date();

      const doc = new jsPDF({ orientation: 'landscape', unit: 'pt', format: 'a4' });
      const pageWidth = doc.internal.pageSize.getWidth();
      const margin = 40;

      // The dark header and the page footer, on every page of both tables.
      const drawPage = () => {
        doc.setFillColor(30, 41, 59);
        doc.rect(0, 0, pageWidth, 70, 'F');
        doc.setTextColor(255, 255, 255);
        doc.setFont('helvetica', 'bold');
        doc.setFontSize(18);
        doc.text(companyName, margin, 32);
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(10);
        doc.setTextColor(203, 213, 225);
        doc.text(`Sales History Report  ·  ${dateRangeLabel}${branchName ? `  ·  ${branchName}` : ''}${focusLabel ? `  ·  ${focusLabel}` : ''}`, margin, 50);
        if (productFocus) {
          doc.setFont('helvetica', 'bold');
          doc.setTextColor(255, 255, 255);
          doc.text(productSummaryLine(), margin, 63);
          doc.setFont('helvetica', 'normal');
          doc.setTextColor(203, 213, 225);
        }

        doc.setFontSize(9);
        doc.text(`Generated: ${generatedAt.toLocaleDateString()} ${generatedAt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`, pageWidth - margin, 32, { align: 'right' });
        doc.text(`${sales.length} sale${sales.length !== 1 ? 's' : ''}`, pageWidth - margin, 46, { align: 'right' });

        const pageCount = doc.getNumberOfPages();
        const pageHeight = doc.internal.pageSize.getHeight();
        doc.setDrawColor(225, 228, 232);
        doc.line(margin, pageHeight - 40, pageWidth - margin, pageHeight - 40);
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(8);
        doc.setTextColor(148, 163, 184);
        doc.text(`Page ${doc.getCurrentPageInfo().pageNumber} of ${pageCount}`, pageWidth - margin, pageHeight - 24, { align: 'right' });
        doc.text(`Generated by ${productFullName()}`, margin, pageHeight - 24);
      };
      const tableLook = {
        margin: { left: margin, right: margin, top: 90, bottom: 50 },
        theme: 'grid' as const,
        styles: { font: 'helvetica', fontSize: 9, cellPadding: 6, lineColor: [225, 228, 232] as [number, number, number], lineWidth: 0.5 },
        headStyles: { fillColor: [30, 41, 59] as [number, number, number], textColor: 255, fontStyle: 'bold' as const, halign: 'left' as const },
        alternateRowStyles: { fillColor: [248, 250, 252] as [number, number, number] },
      };
      autoTable(doc, {
        ...tableLook,
        head: [exportHead],
        body: sales.flatMap(saleExportRows),
        startY: 90,
        columnStyles: {
          0: { cellWidth: 90, font: 'courier', fontSize: 8 },
          3: { cellWidth: 45, halign: 'right', fontStyle: 'bold' },
          4: { cellWidth: 30 },
          5: { halign: 'right' },
          6: { halign: 'right', fontStyle: 'bold' },
          9: { halign: 'right' },
        },
        didDrawPage: drawPage,
      });

      // Each product's own total for the period — the kg of each, never one lump.
      const products: any[] = data?.summary?.products ?? [];
      if (products.length > 0) {
        autoTable(doc, {
          ...tableLook,
          head: [['Products sold', 'Pieces', 'Weight (kg)', 'Sold for', 'Sales']],
          body: products.map((p: any) => [p.name, p.pieces ? round3(p.pieces) : '', p.kg ? Number(p.kg).toFixed(3) : '', formatAmount(p.amount), p.sales]),
          startY: ((doc as any).lastAutoTable?.finalY ?? 90) + 24,
          columnStyles: { 1: { halign: 'right' }, 2: { halign: 'right', fontStyle: 'bold' }, 3: { halign: 'right' }, 4: { halign: 'right' } },
          didDrawPage: drawPage,
        });
      }

      doc.save(`sales-history-${format(generatedAt, 'yyyy-MM-dd')}.pdf`);
      toast.success(`Exported ${sales.length} sale${sales.length !== 1 ? 's' : ''}`);
    } catch {
      toast.error('Could not export sales — check the local server is reachable');
    } finally {
      setExporting(false);
    }
  };

  const { data: saleDetail } = useQuery({
    queryKey: ['sale', selectedSale?.id],
    queryFn: () => salesApi.get(selectedSale.id).then(r => r.data?.data),
    enabled: !!selectedSale?.id,
  });

  const reprintMutation = useMutation({
    mutationFn: async (saleId: number) => {
      const sale = (await salesApi.receipt(saleId)).data?.data;
      await printReceipt(
        buildReceiptDataFromSale(sale, {
          settings: storeSettings,
          currency,
          currencyCode: activeCurrency?.code ?? 'USD',
          currencyRate: activeCurrency?.exchange_rate ?? 1,
          storeName: storeSettings?.company_name,
          storeAddress: storeSettings?.company_address,
          storePhone: storeSettings?.company_phone,
          logo: companyLogo(storeSettings),
          vatNumber: storeSettings?.company_vat_number,
          tinNumber: storeSettings?.company_tin_number,
          deviceId: storeSettings?.fiscal_device_id || undefined,
          fiscalDay: storeSettings?.fiscal_day || undefined,
          recGn: storeSettings?.fiscal_rec_gn || undefined,
          rec68: storeSettings?.fiscal_rec_68 || undefined,
        }),
        resolveReceiptPrintMode(hw.printerMode),
        hw.receiptPrinters
      );
      return sale;
    },
    onSuccess: (sale) => {
      toast.success(`Receipt ${sale?.reference ?? ''} sent to printer`);
    },
    onError: (error: any) => {
      toast.error(error?.response?.data?.message ?? error?.message ?? 'Could not reprint receipt');
    },
  });

  const sales = data?.data || [];
  const meta = pageMeta(data);
  const summary = data?.summary;

  // Past the last page — e.g. a Day End ran while this was open on page 3 and
  // the list started again — go to the last page there is, rather than sit
  // on an empty one. (Adjusted while rendering, as React recommends over an effect.)
  if (meta && !isPlaceholderData && page > Math.max(1, meta.last_page)) {
    setPage(Math.max(1, meta.last_page));
  }

  const changePage = (p: number) => {
    setPage(p);
    document.querySelector('.app-workspace')?.scrollTo({ top: 0, behavior: 'smooth' });
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">Sales History</h1>
          <p className="text-gray-500 text-sm">
            {dateFrom || dateTo ? 'View and manage all transactions' : 'The sales since the last Day End — pick dates to see earlier ones'}
          </p>
        </div>
        <div className="relative" ref={exportMenuRef}>
          <button
            type="button"
            onClick={() => setShowExportMenu((v) => !v)}
            disabled={exporting}
            className="flex items-center gap-2 bg-gray-900 hover:bg-gray-800 text-white font-semibold px-4 py-2.5 rounded-md text-sm disabled:opacity-60"
          >
            {exporting ? <Loader2 size={16} className="animate-spin" /> : <Download size={16} />}
            Export
          </button>
          {showExportMenu && (
            <div className="absolute z-20 right-0 top-full mt-1 w-48 bg-white border border-gray-200 rounded-lg shadow-lg py-1">
              <button
                type="button"
                onClick={handleExportPdf}
                className="w-full flex items-center gap-2 px-3 py-2 text-sm text-gray-700 hover:bg-gray-50"
              >
                <FileText size={14} className="text-gray-400" /> Download as PDF
              </button>
              <button
                type="button"
                onClick={handleExportExcel}
                className="w-full flex items-center gap-2 px-3 py-2 text-sm text-gray-700 hover:bg-gray-50"
              >
                <FileSpreadsheet size={14} className="text-gray-400" /> Download as Excel
              </button>
            </div>
          )}
        </div>
      </div>

      <div className="bg-white rounded-md shadow-sm border border-gray-100 overflow-hidden">
        {/* Phones: search and product filter take the full width, the dates wrap. */}
        <div className="p-4 border-b border-gray-100 flex flex-wrap gap-3 items-center">
          <div className="relative w-full sm:w-auto">
            <Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
            <input
              value={search}
              onChange={(e) => { setSearch(e.target.value); setPage(1); }}
              placeholder="Search product, SKU, barcode or reference..."
              className="pl-9 pr-4 py-2 border border-gray-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-amber-500 w-full sm:w-80"
            />
          </div>
          <div className="relative w-full sm:w-auto" ref={productPickerRef}>
            {product ? (
              <div className="flex items-center gap-2 pl-3 pr-2 py-2 border border-amber-300 bg-amber-50 rounded-lg text-sm">
                <span className="font-medium text-gray-800 max-w-56 truncate">{product.name}</span>
                <button type="button" onClick={() => pickProduct(null)} className="text-gray-400 hover:text-gray-600" aria-label="Clear product">
                  <X size={14} />
                </button>
              </div>
            ) : (
              <input
                value={productQuery}
                onChange={(e) => { setProductQuery(e.target.value); setShowProductPicker(true); }}
                onFocus={() => setShowProductPicker(true)}
                placeholder="Filter by product..."
                className="px-3 py-2 border border-gray-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-amber-500 w-full sm:w-56"
              />
            )}
            {showProductPicker && !product && (
              <div className="absolute z-20 left-0 top-full mt-1 w-full sm:w-72 max-h-72 overflow-y-auto bg-white border border-gray-200 rounded-lg shadow-lg py-1">
                {productsLoading && (productOptions as any[]).length === 0 ? (
                  <div className="px-3 py-2 text-sm text-gray-400">Loading...</div>
                ) : (productOptions as any[]).length === 0 ? (
                  <div className="px-3 py-2 text-sm text-gray-400">No products found</div>
                ) : (productOptions as any[]).map((p: any) => (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => pickProduct({ id: p.id, name: p.name })}
                    className="w-full text-left px-3 py-2 text-sm text-gray-700 hover:bg-amber-50"
                  >
                    {p.name}
                    {p.sku && <span className="text-gray-400 text-xs"> ({p.sku})</span>}
                  </button>
                ))}
                {moreProductOptions > 0 && (
                  <p className="px-3 py-2 text-xs text-gray-400 text-center">+{moreProductOptions} more — keep typing to narrow</p>
                )}
              </div>
            )}
          </div>
          <select
            value={branchId}
            onChange={(e) => { setBranchId(e.target.value); setPage(1); }}
            className="border border-gray-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500"
          >
            <option value="">All Branches</option>
            {(branchData as any[] || []).map((b: any) => (
              <option key={b.id} value={b.id}>{b.name}</option>
            ))}
          </select>
          <div className="flex flex-wrap items-center gap-1.5 w-full sm:w-auto">
            <Calendar size={14} className="text-gray-400" />
            <input
              type="date"
              value={dateFrom}
              onChange={(e) => { setDateFrom(e.target.value); setPage(1); }}
              className="flex-1 sm:flex-none min-w-[8rem] border border-gray-200 rounded-lg px-2.5 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500"
            />
            <span className="text-gray-400 text-sm">to</span>
            <input
              type="date"
              value={dateTo}
              onChange={(e) => { setDateTo(e.target.value); setPage(1); }}
              className="flex-1 sm:flex-none min-w-[8rem] border border-gray-200 rounded-lg px-2.5 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500"
            />
            {(dateFrom || dateTo) && (
              <button
                type="button"
                onClick={() => { setDateFrom(''); setDateTo(''); setPage(1); }}
                className="text-xs text-gray-400 hover:text-gray-600 px-1"
              >
                Clear
              </button>
            )}
          </div>
        </div>

        {/* Total of every sale matching the filters above, across all pages */}
        {summary && (
          <div className="px-4 py-3 border-b border-gray-100 bg-amber-50/60 flex flex-wrap items-baseline gap-x-6 gap-y-1">
            <div>
              <span className="text-xs font-semibold text-gray-500 uppercase tracking-wide">Total Sales</span>
              <span className="ml-2 text-xl font-bold text-gray-900 tabular-nums">{formatAmount(summary.total)}</span>
              {summary.refunded > 0 && <span className="ml-2 text-sm text-red-600">after {formatAmount(summary.refunded)} refunded</span>}
            </div>
            <span className="text-sm text-gray-600">{summary.count} sale{summary.count === 1 ? '' : 's'} · {dateRangeLabel}</span>
            {productFocus && (summary.products ?? []).length === 0 && (
              <span className="text-sm text-gray-500">No units of the matching product{productIds.length === 1 ? '' : 's'} sold in this period</span>
            )}
            {(summary.voided_count > 0 || summary.open_count > 0) && (
              <span className="text-xs text-gray-400">
                Not included: {[summary.voided_count > 0 && `${summary.voided_count} voided`, summary.open_count > 0 && `${summary.open_count} open tab${summary.open_count === 1 ? '' : 's'}`].filter(Boolean).join(', ')}
              </span>
            )}
          </div>
        )}
        {summary?.products?.length > 0 && (productFocus ? (
          <div className="px-4 py-3 border-b border-gray-100 bg-white">
            <p className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-2">Sold in this period · {dateRangeLabel}</p>
            <div className="flex flex-wrap gap-2">
              {summary.products.map((p: any) => (
                <div
                  key={p.product_id}
                  onClick={summary.products.length > 1 ? () => pickProduct({ id: p.product_id, name: p.name }) : undefined}
                  title={summary.products.length > 1 ? 'Show only this product' : undefined}
                  className={`border border-amber-200 bg-amber-50 rounded-lg px-3 py-2 ${summary.products.length > 1 ? 'cursor-pointer hover:border-amber-400' : ''}`}
                >
                  <div className="text-sm font-semibold text-gray-900">{p.name}{p.sku && <span className="text-gray-400 font-normal"> ({p.sku})</span>}</div>
                  <div className="text-sm text-gray-700 mt-0.5">
                    <span className="text-lg font-bold text-gray-900 tabular-nums">{productQty(p)}</span> sold
                    <span className="mx-1.5 text-gray-300">·</span>{formatAmount(p.amount)}
                    <span className="mx-1.5 text-gray-300">·</span>{p.sales} sale{p.sales === 1 ? '' : 's'}
                  </div>
                  {p.refunded_qty > 0 && (
                    <div className="text-xs text-red-600 mt-0.5">{p.refunded_qty} refunded ({formatAmount(p.refunded_amount)}) · net {round3(p.quantity - p.refunded_qty)}</div>
                  )}
                </div>
              ))}
            </div>
          </div>
        ) : (
          // Every product sold in the period with its own total — "how many kg
          // of Commercial Blade today" — never the sales' mixed weights added up.
          <div className="border-b border-gray-100 bg-white">
            <button type="button" onClick={() => setShowProductsSold((v) => !v)}
              className="w-full px-4 py-2.5 flex items-center justify-between gap-3 text-left hover:bg-gray-50">
              <span className="text-xs font-semibold text-gray-500 uppercase tracking-wide">
                Products sold · {dateRangeLabel}
                <span className="ml-2 normal-case font-normal text-gray-400">each product's own quantity</span>
              </span>
              <span className="text-xs font-medium text-amber-600 whitespace-nowrap">{showProductsSold ? 'Hide' : `Show ${summary.products.length}`}</span>
            </button>
            {showProductsSold && (
              <div className="max-h-72 overflow-y-auto border-t border-gray-100">
                <table className="w-full text-sm">
                  <thead className="bg-gray-50 text-xs text-gray-500 uppercase sticky top-0">
                    <tr>
                      <th className="px-4 py-2 text-left font-semibold">Product</th>
                      <th className="px-4 py-2 text-right font-semibold">Quantity</th>
                      <th className="px-4 py-2 text-right font-semibold">Sold for</th>
                      <th className="px-4 py-2 text-right font-semibold">Sales</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100">
                    {summary.products.map((p: any) => (
                      <tr key={p.product_id} onClick={() => pickProduct({ id: p.product_id, name: p.name })}
                        title="Show only this product's sales" className="cursor-pointer hover:bg-amber-50">
                        <td className="px-4 py-1.5 text-gray-900">{p.name}{p.sku && <span className="text-gray-400"> ({p.sku})</span>}</td>
                        <td className="px-4 py-1.5 text-right font-semibold text-gray-900 tabular-nums whitespace-nowrap">
                          {productQty(p)}
                          {p.refunded_qty > 0 && <span className="block text-xs font-normal text-red-600">{round3(p.refunded_qty)} refunded</span>}
                        </td>
                        <td className="px-4 py-1.5 text-right tabular-nums">{formatAmount(p.amount)}</td>
                        <td className="px-4 py-1.5 text-right text-gray-500 tabular-nums">{p.sales}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        ))}

        {isLoading ? (
          <div className="flex justify-center py-12"><Loader2 size={28} className="animate-spin text-amber-500" /></div>
        ) : (
          <div className={`overflow-x-auto transition-opacity ${isPlaceholderData ? 'opacity-50' : ''}`}>
            <table className="w-full min-w-[900px]">
              <thead className="bg-gray-50">
                <tr>
                  {(productFocus
                    ? ['Product', 'Line Total', 'Date', 'Customer', 'Cashier', 'Sale Total', 'Status', '']
                    : ['Items', 'Date', 'Customer', 'Cashier', 'Total', 'Status', '']).map(h => (
                    <th key={h} className="px-4 py-3 text-left text-xs font-semibold text-gray-500 uppercase tracking-wider">{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {sales.length === 0 ? (
                  <tr><td colSpan={productFocus ? 8 : 7} className="text-center py-12 text-gray-400"><Receipt size={32} className="mx-auto mb-2" /><p>{dateFrom || dateTo ? 'No sales found' : 'No sales since the last Day End'}</p></td></tr>
                ) : sales.map((s: any) => {
                  const items: any[] = shownItems(s);
                  const itemCount = productFocus ? items.length : (s.items_count || items.length || 0);
                  // Each product on its own line with its own quantity — a long basket shows its first few.
                  const listed = items.slice(0, 5);
                  const extraCount = items.length - listed.length;
                  const otherItems = productFocus ? (s.items_count || (s.items || []).length) - items.length : 0;
                  return (
                  <tr key={s.id} className="hover:bg-gray-50 transition-colors">
                    <td className="px-4 py-3 text-sm text-gray-900">
                      {listed.length > 0 ? (
                        <div className="space-y-0.5 min-w-[13rem] max-w-sm">
                          {listed.map((it: any, n: number) => (
                            <div key={it.id ?? n} className="flex items-baseline justify-between gap-3">
                              <span className="truncate">{it.product?.name ?? 'Item no longer listed'}</span>
                              <span className="font-semibold text-gray-700 tabular-nums whitespace-nowrap">{lineQty(it)}</span>
                            </div>
                          ))}
                          {extraCount > 0 && (
                            <button type="button" onClick={() => setSelectedSale(s)} className="text-xs text-amber-600 hover:underline">
                              +{extraCount} more
                            </button>
                          )}
                        </div>
                      ) : (
                        <span className="text-gray-400">{itemCount} items</span>
                      )}
                      {otherItems > 0 && <div className="text-xs text-gray-400">+ {otherItems} other item{otherItems === 1 ? '' : 's'} on this sale</div>}
                    </td>
                    {productFocus && <td className="px-4 py-3 text-sm font-semibold text-gray-900 tabular-nums">{formatAmount(lineTotal(s))}</td>}
                    <td className="px-4 py-3 text-sm text-gray-600">{format(new Date(s.created_at), 'dd MMM yyyy HH:mm')}</td>
                    <td className="px-4 py-3 text-sm text-gray-600">{s.customer?.name || 'Walk-in'}</td>
                    <td className="px-4 py-3 text-sm text-gray-600">{s.cashier?.name}</td>
                    <td className="px-4 py-3 text-sm font-semibold text-amber-600">{formatAmount(parseFloat(s.total))}</td>
                    <td className="px-4 py-3">
                      <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium capitalize ${STATUS_COLORS[s.status] || 'bg-gray-100 text-gray-600'}`}>
                        {s.status}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-right">
                      <RowActionsMenu actions={[
                        { label: 'View Details', icon: <Eye size={14} />, onClick: () => setSelectedSale(s) },
                        {
                          label: 'Reprint Receipt',
                          icon: reprintMutation.isPending && reprintMutation.variables === s.id ? <Loader2 size={14} className="animate-spin" /> : <Printer size={14} />,
                          onClick: () => reprintMutation.mutate(s.id),
                          disabled: reprintMutation.isPending && reprintMutation.variables === s.id,
                        },
                      ]} />
                    </td>
                  </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        <Pagination
          page={page} lastPage={meta?.last_page ?? 1} from={meta?.from} to={meta?.to} total={meta?.total}
          onPageChange={changePage}
          perPage={perPage} onPerPageChange={(n) => { setPerPage(n); setPage(1); }}
        />
      </div>

      {/* Sale Detail Modal */}
      {selectedSale && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
          <div className="bg-white rounded-lg w-full max-w-lg shadow-2xl max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between p-6 border-b">
              <h2 className="text-lg font-bold">Sale Detail — {selectedSale.reference}</h2>
              <button type="button" onClick={() => setSelectedSale(null)} className="text-gray-400 hover:text-gray-600">-</button>
            </div>
            <div className="p-6 space-y-4">
              {saleDetail ? (
                <>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-sm">
                    <div><span className="text-gray-500">Date:</span> <span className="font-medium">{format(new Date(saleDetail.created_at), 'dd MMM yyyy HH:mm')}</span></div>
                    <div><span className="text-gray-500">Status:</span> <span className={`inline-flex px-2 py-0.5 rounded-full text-xs font-medium capitalize ${STATUS_COLORS[saleDetail.status]}`}>{saleDetail.status}</span></div>
                    <div><span className="text-gray-500">Customer:</span> <span className="font-medium">{saleDetail.customer?.name || 'Walk-in'}</span></div>
                    <div><span className="text-gray-500">Cashier:</span> <span className="font-medium">{saleDetail.cashier?.name}</span></div>
                  </div>
                  <div>
                    <h3 className="font-semibold text-gray-700 mb-2">Items</h3>
                    <div className="border rounded-lg overflow-hidden">
                      <div className="overflow-x-auto">
                      <table className="w-full text-sm min-w-[480px]">
                        <thead className="bg-gray-50"><tr><th className="px-3 py-2 text-left text-xs text-gray-500">Product</th><th className="px-3 py-2 text-right text-xs text-gray-500">Qty</th><th className="px-3 py-2 text-right text-xs text-gray-500">Price</th><th className="px-3 py-2 text-right text-xs text-gray-500">Total</th></tr></thead>
                        <tbody className="divide-y divide-gray-100">
                          {saleDetail.items?.map((item: any) => (
                            <tr key={item.id}><td className="px-3 py-2">{item.product?.name}</td><td className="px-3 py-2 text-right whitespace-nowrap">{lineQty(item)}</td><td className="px-3 py-2 text-right">{formatAmount(parseFloat(item.label_price ?? item.unit_price))}</td><td className="px-3 py-2 text-right font-medium">{formatAmount(parseFloat(item.total))}</td></tr>
                          ))}
                        </tbody>
                      </table>
                      </div>
                    </div>
                  </div>
                  <div className="space-y-1 text-sm">
                    <div className="flex justify-between"><span className="text-gray-500">Subtotal</span><span>{formatAmount(parseFloat(saleDetail.subtotal))}</span></div>
                    <div className="flex justify-between"><span className="text-gray-500">Tax</span><span>{formatAmount(parseFloat(saleDetail.tax_amount))}</span></div>
                    <div className="flex justify-between text-base font-bold border-t pt-2"><span>Total</span><span className="text-amber-600">{formatAmount(parseFloat(saleDetail.total))}</span></div>
                  </div>
                  <div className="pt-2 flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => reprintMutation.mutate(selectedSale.id)}
                      disabled={reprintMutation.isPending && reprintMutation.variables === selectedSale.id}
                      className="inline-flex items-center gap-2 px-4 py-2 bg-gray-900 text-white text-sm rounded-lg hover:bg-gray-800 disabled:opacity-50"
                    >
                      {reprintMutation.isPending && reprintMutation.variables === selectedSale.id ? <Loader2 size={14} className="animate-spin" /> : <Printer size={14} />}
                      Reprint Bill
                    </button>
                    {canRefund && ['completed', 'partially_refunded'].includes(saleDetail.status) && (
                      <button
                        type="button"
                        onClick={() => setRefundSale(saleDetail)}
                        className="inline-flex items-center gap-2 px-4 py-2 border-2 border-red-200 text-red-600 text-sm rounded-lg hover:bg-red-50"
                      >
                        <Undo2 size={14} />
                        Refund
                      </button>
                    )}
                  </div>
                </>
              ) : (
                <div className="flex justify-center py-8"><Loader2 size={24} className="animate-spin text-amber-500" /></div>
              )}
            </div>
          </div>
        </div>
      )}

      {refundSale && (
        <RefundModal sale={refundSale} onClose={() => setRefundSale(null)} formatAmount={formatAmount} />
      )}
    </div>
  );
}
