import { useEffect, useMemo, useState } from 'react';
import { productFullName } from '../lib/edition';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useForm } from 'react-hook-form';
import api from '../lib/axios';
import { branchesApi, settingsApi } from '../api';
import toast from 'react-hot-toast';
import { offlineMutate } from '../lib/offlineMutation';
import { useCurrencyStore } from '../stores/currencyStore';
import { useAuthStore } from '../stores/authStore';
import { Building2, CheckCircle2, FileSpreadsheet, Info, Loader2, Printer } from 'lucide-react';
import jsPDF from 'jspdf';
import { piecesAndKg } from '../lib/weighed';
import autoTable from 'jspdf-autotable';
import {
  type CashCount, type DayEndReport, cashCount, dayStatus, downloadDayEndExcel, fetchDayEndReport, salesAfterRefunds,
} from '../lib/dayEndReport';
import { ConfirmCountDialog, CurrencyCount, ExchangeList, PaymentsByCurrency } from '../components/cash/CashByCurrency';
import { type Counts, countsPayload, inCurrency, ratesNote, totals, withCounts } from '../lib/cashByCurrency';

/** The summary is the report's figures without the lines, plus each fiscal till's day. */
type EodSummary = DayEndReport & { fiscal_days?: FiscalDayRow[] };

interface FiscalDayRow {
  register: string;
  provider: 'gofiscal' | 'zimra';
  /** closing: Day End asked, and it hasn't gone through yet — error says why. */
  status: 'open' | 'closing' | 'closed' | 'unknown';
  error: string | null;
}

const FISCAL_DAY_LABEL: Record<FiscalDayRow['status'], [string, string]> = {
  open:    ['Open', 'bg-green-100 text-green-700'],
  closing: ['Closing…', 'bg-yellow-100 text-yellow-700'],
  closed:  ['Closed', 'bg-gray-100 text-gray-600'],
  unknown: ['Not known yet', 'bg-gray-100 text-gray-500'],
};

/** Each fiscal till's ZIMRA fiscal day: Close Day closes it, and the first order after opens the next. */
function FiscalDays({ rows }: { rows: FiscalDayRow[] }) {
  return (
    <div className="bg-white rounded-md border border-gray-200 overflow-hidden">
      <div className="px-5 py-3 border-b border-gray-100 font-medium text-gray-700 text-sm">ZIMRA Fiscal Day</div>
      <ul className="divide-y divide-gray-100 text-sm">
        {rows.map((r) => (
          <li key={r.register} className="px-5 py-2 flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className="text-gray-700">{r.register}</span>
            <span className={`text-xs px-2 py-0.5 rounded-full font-medium ${FISCAL_DAY_LABEL[r.status][1]}`}>{FISCAL_DAY_LABEL[r.status][0]}</span>
            {r.status === 'closing' && r.error && <span className="text-xs text-gray-500">{r.error} Trying again by itself.</span>}
          </li>
        ))}
      </ul>
      <p className="px-5 py-2 border-t border-gray-100 text-[11px] text-gray-400">
        Close Day closes it on every till, and the first order after opens the next one. Both happen by themselves.
      </p>
    </div>
  );
}

type ApiError = { response?: { data?: { message?: string; errors?: Record<string, string[]> } } };

/** A closed day as the history list returns it (amounts in the base currency). */
interface EodRecord {
  id: number;
  report_date?: string;
  date?: string;
  branch_id?: number;
  total_sales: number | string;
  total_refunds: number | string;
  cash_sales?: number | string;
  card_sales?: number | string;
  mobile_money_sales?: number | string;
  difference?: number | string;
  status?: string;
  notes?: string | null;
}

interface FormData {
  date: string;
  notes: string;
  opening_cash: number;
}

/** Today in the browser's own time zone (toISOString would give the UTC date). */
function localToday(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

const signed = (n: number, format: (n: number) => string) => `${n >= 0 ? '+' : ''}${format(n)}`;

/** Builds and downloads a printable day-end (EOD) sheet as a PDF, from the same report as the Excel download. */
function downloadDayEndPdf(opts: { companyName: string; report: DayEndReport; cash: CashCount; format: (n: number) => string }) {
  const { companyName, report: r, cash, format } = opts;
  const branchName = r.branch?.name;
  const doc = new jsPDF({ orientation: 'portrait', unit: 'pt', format: 'a4' });
  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const margin = 40;
  const lastY = () => (doc as unknown as { lastAutoTable: { finalY: number } }).lastAutoTable.finalY;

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
  doc.text(branchName ? `Day End / EOD Report — ${branchName}` : 'Day End / EOD Report', margin, 50);
  doc.setFontSize(9);
  doc.text(`Date: ${r.date}`, pageWidth - margin, 32, { align: 'right' });
  doc.text(`Generated: ${new Date().toLocaleString()}`, pageWidth - margin, 46, { align: 'right' });

  const section = (title: string, y: number) => {
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(11);
    doc.setTextColor(30, 41, 59);
    doc.text(title, margin, y);
  };
  const pairs = (rows: [string, string][], startY: number) => autoTable(doc, {
    startY,
    margin: { left: margin, right: margin },
    body: rows,
    theme: 'plain',
    styles: { font: 'helvetica', fontSize: 10, cellPadding: 4 },
    columnStyles: { 0: { fontStyle: 'bold', textColor: [71, 85, 105], cellWidth: 240 }, 1: { textColor: [15, 23, 42], halign: 'right' } },
  });

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(9);
  doc.setTextColor(71, 85, 105);
  doc.text(dayStatus(r), margin, 88);

  pairs([
    ['Sales', format(r.total_sales)],
    ['Less: refunds', format(r.total_refunds)],
    ['Sales after refunds', format(salesAfterRefunds(r))],
    ['Transactions', String(r.total_transactions ?? 0)],
    ...(r.payment_breakdown ?? []).map((p): [string, string] => [`Paid by ${p.label.toLowerCase()}`, format(p.amount)]),
    ['Expenses', format(r.total_expenses ?? 0)],
    ['Salaries paid', format(r.total_salaries ?? 0)],
    ['Rent paid', format(r.total_rent_paid ?? 0)],
    ['Net revenue', format(r.net_revenue ?? 0)],
    ...(r.vat ? [['VAT total (inside the sales, after refunds)', format(r.vat.total)] as [string, string]] : []),
  ], 98);
  let y = lastY() + 20;

  section('Cash Count', y);
  pairs([
    ['Cash taken', format(r.cash_sales)],
    ['Less: refunds paid out in cash', format(r.refunds_in_cash)],
    ...(Number(r.refunds_as_points) > 0 ? [['Refunds given back as points (not cash)', format(r.refunds_as_points)] as [string, string]] : []),
    ['Expected cash (system)', format(cash.expected)],
    ['Actual cash counted', cash.actual != null ? format(cash.actual) : '-'],
    ['Variance', cash.variance != null ? signed(cash.variance, format) : '-'],
    ...(cash.expectedWhenClosed != null ? [
      ['Expected cash when the day was closed', format(cash.expectedWhenClosed)] as [string, string],
      ['Variance when the day was closed', cash.varianceWhenClosed != null ? signed(cash.varianceWhenClosed, format) : '-'] as [string, string],
    ] : []),
    ['Opening cash (next day)', cash.opening != null ? format(cash.opening) : '-'],
  ], y + 8);
  y = lastY() + 20;

  // Each currency in its own money, then all of them in USD.
  const lines = r.cash_by_currency ?? [];
  if (lines.length > 0) {
    section('Cash by Currency', y);
    const t = totals(lines);
    autoTable(doc, {
      startY: y + 8,
      margin: { left: margin, right: margin },
      head: [['Currency', 'Taken', 'Refunded', 'Exchanged', 'Paid out', 'Expected', 'Counted', 'Difference']],
      body: [
        ...lines.map((l) => [
          l.code,
          inCurrency(l.symbol, l.cash_in),
          inCurrency(l.symbol, l.refunds_out),
          l.exchanged_in || l.exchanged_out ? inCurrency(l.symbol, l.exchanged_in - l.exchanged_out) : '-',
          l.paid_out ? inCurrency(l.symbol, l.paid_out) : '-',
          inCurrency(l.symbol, l.expected),
          l.counted == null ? '-' : inCurrency(l.symbol, l.counted),
          l.variance == null ? '-' : inCurrency(l.symbol, l.variance),
        ]),
        ['All together (USD)', '', '', '', '', inCurrency('$', t.expected), t.counted == null ? '-' : inCurrency('$', t.counted), t.variance == null ? '-' : inCurrency('$', t.variance)],
      ],
      theme: 'grid',
      styles: { font: 'helvetica', fontSize: 8.5, cellPadding: 4 },
      headStyles: { fillColor: [30, 41, 59], textColor: 255, fontStyle: 'bold' },
      columnStyles: { 1: { halign: 'right' }, 2: { halign: 'right' }, 3: { halign: 'right' }, 4: { halign: 'right' }, 5: { halign: 'right' }, 6: { halign: 'right' }, 7: { halign: 'right' } },
    });
    y = lastY() + 8;
    const note = ratesNote(lines);
    if (note) {
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(8);
      doc.setTextColor(100, 116, 139);
      doc.text(`Added up at ${note}.`, margin, y + 6);
      y += 10;
    }
    y += 16;
  }

  if ((r.exchanges ?? []).length > 0) {
    section('Currency Exchanges (not sales)', y);
    autoTable(doc, {
      startY: y + 8,
      margin: { left: margin, right: margin },
      head: [['Time', 'Handed in', 'Given out', 'Rate', 'By']],
      body: r.exchanges.map((e) => [
        e.time ? new Date(e.time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '',
        `${Number(e.from_amount).toFixed(2)} ${e.from_currency}`,
        `${Number(e.to_amount).toFixed(2)} ${e.to_currency}`,
        String(e.rate),
        e.by ?? '-',
      ]),
      theme: 'grid',
      styles: { font: 'helvetica', fontSize: 8.5, cellPadding: 4 },
      headStyles: { fillColor: [30, 41, 59], textColor: 255, fontStyle: 'bold' },
      columnStyles: { 1: { halign: 'right' }, 2: { halign: 'right' }, 3: { halign: 'right' } },
    });
    y = lastY() + 20;
  }

  if (r.after_close) {
    doc.setFont('helvetica', 'italic');
    doc.setFontSize(9);
    doc.setTextColor(146, 64, 14);
    const note = `After the day was closed: ${r.after_close.transactions} sale${r.after_close.transactions === 1 ? '' : 's'} (${format(r.after_close.total)})`
      + (r.after_close.refunds > 0 ? ` and ${r.after_close.refunds} refund${r.after_close.refunds === 1 ? '' : 's'} (${format(r.after_close.refunds_amount)})` : '')
      + ' — not in the figures above.';
    const lines = doc.splitTextToSize(note, pageWidth - margin * 2);
    doc.text(lines, margin, y);
    y += lines.length * 12 + 10;
  }

  if ((r.cashier_breakdown ?? []).length > 0) {
    section('Cashier Breakdown', y);
    autoTable(doc, {
      startY: y + 8,
      margin: { left: margin, right: margin },
      head: [['Cashier', 'Transactions', 'Sales']],
      body: r.cashier_breakdown.map((c) => [c.cashier ?? c.username ?? '-', String(c.transactions), format(c.revenue)]),
      theme: 'grid',
      styles: { font: 'helvetica', fontSize: 9, cellPadding: 5 },
      headStyles: { fillColor: [30, 41, 59], textColor: 255, fontStyle: 'bold' },
      columnStyles: { 1: { halign: 'right' }, 2: { halign: 'right' } },
    });
    y = lastY() + 20;
  }

  // Each product's own quantity — the kg of Commercial Blade, not a lump of every sale's weights.
  if ((r.items ?? []).length > 0) {
    section('Products Sold', y);
    autoTable(doc, {
      startY: y + 8,
      margin: { left: margin, right: margin },
      head: [['Product', 'Quantity', 'Sold for']],
      body: (r.items ?? []).map((it) => [it.name, piecesAndKg(it.pieces ?? it.quantity, it.kg ?? 0), format(it.total)]),
      theme: 'grid',
      styles: { font: 'helvetica', fontSize: 9, cellPadding: 5 },
      headStyles: { fillColor: [30, 41, 59], textColor: 255, fontStyle: 'bold' },
      columnStyles: { 1: { halign: 'right' }, 2: { halign: 'right' } },
    });
    y = lastY() + 20;
  }

  if ((r.shift_ends ?? []).length > 0) {
    section('Shift End Reconciliation', y);
    autoTable(doc, {
      startY: y + 8,
      margin: { left: margin, right: margin },
      head: [['Cashier', 'Expected Cash', 'Declared Cash', 'Variance', 'Status']],
      body: r.shift_ends.map((s) => [
        s.user?.name ?? '-',
        format(Number(s.expected_cash)),
        format(Number(s.declared_cash)),
        signed(Number(s.variance), format),
        s.status,
      ]),
      theme: 'grid',
      styles: { font: 'helvetica', fontSize: 9, cellPadding: 5 },
      headStyles: { fillColor: [30, 41, 59], textColor: 255, fontStyle: 'bold' },
      columnStyles: { 1: { halign: 'right' }, 2: { halign: 'right' }, 3: { halign: 'right' } },
    });
    y = lastY() + 20;
  }

  if (cash.notes) {
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(9);
    doc.setTextColor(71, 85, 105);
    doc.text('Notes', margin, y);
    doc.setFont('helvetica', 'normal');
    const lines = doc.splitTextToSize(cash.notes, pageWidth - margin * 2);
    doc.text(lines, margin, y + 14);
    y += 14 + lines.length * 12;
  }

  // Sign-off block
  let signY = y + 30;
  if (signY > pageHeight - 60) { doc.addPage(); signY = 80; }
  doc.setDrawColor(100, 116, 139);
  doc.setTextColor(71, 85, 105);
  doc.setFontSize(9);
  doc.line(margin, signY, margin + 180, signY);
  doc.text('Prepared by (Cashier)', margin, signY + 12);
  doc.line(pageWidth - margin - 180, signY, pageWidth - margin, signY);
  doc.text('Verified by (Manager)', pageWidth - margin - 180, signY + 12);

  const branchSlug = branchName ? `${branchName.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-` : '';
  doc.save(`day-end-${branchSlug}${r.date}.pdf`);
}

export default function DayEndPage() {
  const { format, currencies, activeCurrency, toUsd } = useCurrencyStore();
  const { user } = useAuthStore();
  const isAdmin = useAuthStore((s) => s.hasRole('admin'));
  const qc = useQueryClient();
  const today = localToday();

  // The count, typed per currency in that currency's own money.
  const [counts, setCounts] = useState<Counts>({});
  const [confirming, setConfirming] = useState(false);
  const baseSymbol = currencies.find((c) => c.code === 'USD')?.symbol ?? '$';

  const { register, handleSubmit, watch, reset, getValues, formState: { errors } } = useForm<FormData>({
    defaultValues: { date: today, notes: '', opening_cash: 0 },
  });

  const selectedDate = watch('date');

  // Each branch closes its own day, from its own sales. An admin picks the
  // branch (their own, else the main one, to start with); everyone else is
  // locked to their own — the server enforces that too.
  const [branchId, setBranchId] = useState<string>(user?.branch?.id != null ? String(user.branch.id) : '');
  const { data: branches = [] } = useQuery<{ id: number; name: string; is_main?: boolean }[]>({
    queryKey: ['branches'],
    queryFn: () => branchesApi.list().then(r => r.data?.data || []),
    staleTime: 120000,
    enabled: isAdmin,
  });
  useEffect(() => {
    if (branchId || branches.length === 0) return;
    setBranchId(String((branches.find((b) => b.is_main) ?? branches[0]).id));
  }, [branches, branchId]);
  // A count typed for one branch mustn't be submitted for another
  useEffect(() => {
    setCounts({});
    reset({ date: getValues('date'), notes: '', opening_cash: 0 });
  }, [branchId, reset, getValues]);
  const branchParams = branchId ? { branch_id: Number(branchId) } : {};
  const branchReady = !isAdmin || branchId !== '';

  const { data: summary, isLoading } = useQuery({
    queryKey: ['eod-summary', selectedDate, branchId],
    queryFn: () => api.get('/end-of-day/summary', { params: { date: selectedDate, ...branchParams } }).then(r => r.data.data as EodSummary),
    enabled: branchReady,
    // While a fiscal day is closing, keep checking until it has.
    refetchInterval: (query) => (query.state.data?.fiscal_days ?? []).some((d) => d.status === 'closing') ? 10_000 : false,
  });

  const { data: storeSettings } = useQuery({
    queryKey: ['settings'],
    queryFn: () => settingsApi.get().then((r) => r.data?.data || {}),
    staleTime: 5 * 60 * 1000,
  });
  const companyName: string = storeSettings?.company_name || productFullName();

  const { data: historyData } = useQuery({
    queryKey: ['eod-history', branchId],
    queryFn: () => api.get('/end-of-day', { params: branchParams }).then(r => r.data.data),
    enabled: branchReady,
  });
  const branchName: string = summary?.branch?.name ?? branches.find((b) => String(b.id) === branchId)?.name ?? user?.branch?.name ?? '';

  const history: EodRecord[] = Array.isArray(historyData) ? historyData : historyData?.data ?? [];
  const closed = summary?.closed ?? null;
  // Live figures — each currency's difference is worked out (counted − expected), never typed;
  // the totals add the currencies up in USD.
  const drawer = useMemo(() => withCounts(summary?.cash_by_currency ?? [], counts), [summary, counts]);
  const drawerTotals = totals(drawer);
  const openingRaw = watch('opening_cash');
  const typedActual: number | undefined = drawerTotals.counted ?? undefined;
  const typedOpening = openingRaw !== undefined && String(openingRaw) !== '' && Number(openingRaw) !== 0 ? toUsd(Number(openingRaw)) : undefined;

  // Downloads read the day's full report, so a closed day prints as it was closed.
  const [downloading, setDownloading] = useState<string | null>(null);
  const download = async (kind: 'pdf' | 'excel', date: string, forBranch?: number | string | null) => {
    setDownloading(`${kind}:${date}`);
    try {
      const report = await fetchDayEndReport(date, forBranch ?? branchId);
      // A day not closed yet uses the count typed on this page so far.
      const typed = date === selectedDate && !report.closed ? { opening: typedOpening, actual: typedActual, notes: getValues('notes') || undefined } : {};
      const cash = cashCount(report, typed);
      if (kind === 'excel') {
        downloadDayEndExcel({ report, companyName, currencyCode: activeCurrency?.code ?? 'USD', rate: activeCurrency?.exchange_rate ?? 1, cash });
      } else {
        downloadDayEndPdf({ companyName, report, cash, format });
      }
    } catch {
      toast.error('Could not download the day end — check the connection to the server');
    } finally {
      setDownloading(null);
    }
  };

  const submitMutation = useMutation({
    mutationFn: (data: FormData) => {
      const payload = {
        ...branchParams,
        report_date:  data.date,
        opening_cash: toUsd(Number(data.opening_cash) || 0),
        // Each currency's count in its own money; the server adds them up.
        counts:       countsPayload(drawer, counts),
        notes:        data.notes,
      };
      // The desktop server answers only once the fiscal days have closed.
      return offlineMutate(() => api.post('/end-of-day', payload, { timeout: 58000 }), 'end_of_day', 'create', { _url: '/end-of-day', _method: 'POST', ...payload });
    },
    onSuccess: (result) => {
      setConfirming(false);
      setCounts({});
      if (result.offline) toast.success('End-of-day saved offline');
      else {
        const cleared = result?.data?.data?.cleared_orders ?? 0;
        const fiscal = (result?.data?.data?.fiscal_days ?? []).length > 0 ? ' The ZIMRA fiscal day is closing.' : '';
        toast.success(
          (cleared > 0
            ? `Day end submitted — ${cleared} open order${cleared !== 1 ? 's' : ''} cleared.`
            : 'Day end submitted successfully!') + fiscal
        );
        qc.invalidateQueries({ queryKey: ['eod-summary'] });
        qc.invalidateQueries({ queryKey: ['eod-history'] });
        // Held/open orders were cleared server-side — refresh anywhere they're shown
        qc.invalidateQueries({ queryKey: ['open-tables'] });
        qc.invalidateQueries({ queryKey: ['held-sales-dashboard'] });
      }
    },
    onError: (error) => {
      setConfirming(false);
      const data = (error as ApiError)?.response?.data;
      const msg = data?.errors ? Object.values(data.errors).flat().join(', ') : data?.message ?? 'Failed to submit day end. This day may already be closed.';
      toast.error(String(msg));
    },
  });

  // Read the count back before the day is closed.

  const Stat = ({ label, value, sub }: { label: string; value: string; sub?: string }) => (
    <div className="bg-white border border-gray-200 rounded-md p-4">
      <p className="text-xs text-gray-500 mb-1">{label}</p>
      <p className="text-lg font-bold text-gray-900">{value}</p>
      {sub && <p className="text-xs text-gray-400 mt-0.5">{sub}</p>}
    </div>
  );

  const DownloadButtons = ({ date, forBranch, compact }: { date: string; forBranch?: number | string | null; compact?: boolean }) => {
    const busy = (kind: string) => downloading === `${kind}:${date}`;
    const cls = compact
      ? 'p-1.5 text-gray-400 hover:text-gray-700 hover:bg-gray-100 rounded-lg disabled:opacity-50'
      : 'flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-gray-700 bg-gray-50 hover:bg-gray-100 rounded-md border border-gray-200 transition-colors disabled:opacity-50';
    return (
      <>
        <button type="button" onClick={() => download('pdf', date, forBranch)} disabled={!!downloading || !branchReady}
          title={`Download ${date} as PDF`} aria-label={`Download ${date} as PDF`} className={cls}>
          {busy('pdf') ? <Loader2 size={compact ? 14 : 13} className="animate-spin" /> : <Printer size={compact ? 14 : 13} />}{!compact && ' Print PDF'}
        </button>
        <button type="button" onClick={() => download('excel', date, forBranch)} disabled={!!downloading || !branchReady}
          title={`Download ${date} as Excel`} aria-label={`Download ${date} as Excel`}
          className={compact ? cls.replace('hover:text-gray-700', 'hover:text-emerald-700') : cls.replace('text-gray-700 bg-gray-50 hover:bg-gray-100', 'text-emerald-800 bg-emerald-50 hover:bg-emerald-100').replace('border-gray-200', 'border-emerald-200')}>
          {busy('excel') ? <Loader2 size={compact ? 14 : 13} className="animate-spin" /> : <FileSpreadsheet size={compact ? 14 : 13} />}{!compact && ' Excel'}
        </button>
      </>
    );
  };

  return (
    <div className="w-full space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">Day End &mdash; EOD</h1>
          {!isAdmin && branchName && (
            <p className="flex items-center gap-1.5 text-sm text-gray-500 mt-0.5"><Building2 size={14} />{branchName}</p>
          )}
        </div>
        <div className="flex items-center gap-2 flex-wrap sm:justify-end">
          {isAdmin && branches.length > 0 && (
            <label className="inline-flex items-center gap-2 border border-gray-300 bg-white rounded-lg px-3 py-1.5 text-sm">
              <Building2 size={14} className="text-gray-400" />
              <select value={branchId} onChange={(e) => setBranchId(e.target.value)} className="bg-transparent focus:outline-none" aria-label="Branch">
                {branches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
              </select>
            </label>
          )}
          {/* Label and date wrap as one, so "Date:" never sits alone at a line end on a phone. */}
          <label className="inline-flex items-center gap-2 text-sm text-gray-600">
            Date:
            <input
              type="date"
              {...register('date')}
              className="border border-gray-300 rounded-lg px-3 py-1.5 text-sm focus:ring-2 focus:ring-purple-500 focus:outline-none"
            />
          </label>
          <DownloadButtons date={selectedDate} />
        </div>
      </div>

      {closed && (
        <div className="flex gap-3 text-sm text-emerald-900 bg-emerald-50 border border-emerald-200 rounded-md px-4 py-3">
          <CheckCircle2 size={18} className="flex-shrink-0 mt-0.5 text-emerald-600" />
          <p>{dayStatus(summary!)}. The figures below are the day as it was closed.</p>
        </div>
      )}
      {summary?.after_close && (
        <div className="flex gap-3 text-sm text-amber-900 bg-amber-50 border border-amber-200 rounded-md px-4 py-3">
          <Info size={18} className="flex-shrink-0 mt-0.5 text-amber-600" />
          <p>
            After the day was closed, {summary.after_close.transactions} more sale{summary.after_close.transactions === 1 ? ' was' : 's were'} made
            ({format(summary.after_close.total)}){summary.after_close.refunds > 0 ? ` and ${summary.after_close.refunds} refund${summary.after_close.refunds === 1 ? '' : 's'} given (${format(summary.after_close.refunds_amount)})` : ''}.
            {' '}They aren't in these figures or the cash count.
          </p>
        </div>
      )}

      {/* Summary grid */}
      {isLoading ? (
        <div className="grid grid-cols-2 md:grid-cols-4 xl:grid-cols-6 gap-4">
          {Array.from({ length: 12 }).map((_, i) => (
            <div key={i} className="bg-gray-100 rounded-md h-20 animate-pulse" />
          ))}
        </div>
      ) : summary ? (
        <>
          <div className="grid grid-cols-2 md:grid-cols-4 xl:grid-cols-6 gap-4">
            <Stat label="Total Revenue"   value={format(salesAfterRefunds(summary))} sub={summary.total_refunds > 0 ? `After ${format(summary.total_refunds)} refunded` : undefined} />
            <Stat label="Transactions"    value={String(summary.total_transactions ?? 0)} />
            <Stat label="Cash Sales"      value={format(summary.cash_sales ?? 0)} />
            <Stat label="Card Sales"      value={format(summary.card_sales ?? 0)} />
            <Stat label="Mobile Money"    value={format(summary.mobile_money_sales ?? 0)} />
            <Stat label="Other Payments"  value={format(summary.other_sales ?? 0)} sub="Bank transfer and other" />
            {Number(summary.points_sales) > 0 && <Stat label="Paid with Points" value={format(summary.points_sales)} sub="Loyalty points — not money taken" />}
            <Stat label="Total Expenses"  value={format(summary.total_expenses ?? 0)} />
            <Stat label="Salaries Paid"   value={format(summary.total_salaries ?? 0)} />
            <Stat label="Rent Paid"       value={format(summary.total_rent_paid ?? 0)} />
            <Stat label="Total Refunds"   value={format(summary.total_refunds ?? 0)}
              sub={Number(summary.refunds_as_points) > 0 ? `${format(summary.refunds_in_cash)} in cash · ${format(summary.refunds_as_points)} as points` : undefined} />
            <Stat label="Net Revenue"     value={format(summary.net_revenue ?? 0)} sub="After expenses, salaries, rent & refunds" />
            {summary.vat && <Stat label="VAT Total" value={format(summary.vat.total)}
              sub={summary.vat.refunds > 0 ? `Inside the sales, after ${format(summary.vat.refunds)} on refunds` : 'Inside the sales'} />}
          </div>

          {/* The breakdowns two to a row on a wide screen; one left on its own takes the whole row. */}
          <div className="grid grid-cols-1 xl:grid-cols-2 gap-6 items-start xl:[&>*:last-child:nth-child(odd)]:col-span-2 empty:hidden">
          {/* Cashier Breakdown */}
          {(summary.cashier_breakdown?.length ?? 0) > 0 && (
            <div className="bg-white rounded-md border border-gray-200 overflow-x-auto">
              <div className="px-5 py-3 border-b border-gray-100 font-medium text-gray-700 text-sm">Cashier Breakdown</div>
              <table className="w-full text-sm">
                <thead className="bg-gray-50 text-xs text-gray-500 uppercase">
                  <tr>
                    <th className="px-4 py-2 text-left">Cashier</th>
                    <th className="px-4 py-2 text-right">Transactions</th>
                    <th className="px-4 py-2 text-right">Revenue</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {summary.cashier_breakdown.map((c, i) => (
                    <tr key={i}>
                      <td className="px-4 py-2">{c.cashier ?? c.username ?? '—'}</td>
                      <td className="px-4 py-2 text-right">{c.transactions}</td>
                      <td className="px-4 py-2 text-right font-medium">{format(c.revenue)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {/* Products Sold — each product's own quantity, weighed ones in kg */}
          {(summary.items?.length ?? 0) > 0 && (
            <div className="bg-white rounded-md border border-gray-200 overflow-hidden">
              <div className="px-5 py-3 border-b border-gray-100 font-medium text-gray-700 text-sm">
                Products Sold <span className="text-xs text-gray-400 font-normal">— each product's own quantity; weighed items in kg</span>
              </div>
              <div className="max-h-96 overflow-y-auto">
                <table className="w-full text-sm">
                  <thead className="bg-gray-50 text-xs text-gray-500 uppercase sticky top-0">
                    <tr>
                      <th className="px-4 py-2 text-left">Product</th>
                      <th className="px-4 py-2 text-right">Quantity</th>
                      <th className="px-4 py-2 text-right">Sold for</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100">
                    {(summary.items ?? []).map((it, i) => (
                      <tr key={i}>
                        <td className="px-4 py-2">{it.name}</td>
                        <td className="px-4 py-2 text-right font-semibold tabular-nums whitespace-nowrap">{piecesAndKg(it.pieces ?? it.quantity, it.kg ?? 0)}</td>
                        <td className="px-4 py-2 text-right">{format(it.total)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* Shift Ends */}
          {(summary.shift_ends?.length ?? 0) > 0 && (
            <div className="bg-white rounded-md border border-gray-200 overflow-hidden">
              <div className="px-5 py-3 border-b border-gray-100 font-medium text-gray-700 text-sm">Shift End Reconciliation</div>
              <div className="overflow-x-auto">
                <table className="w-full text-sm min-w-[640px]">
                  <thead className="bg-gray-50 text-xs text-gray-500 uppercase">
                    <tr>
                      <th className="px-4 py-2 text-left">Cashier</th>
                      <th className="px-4 py-2 text-right">Expected Cash</th>
                      <th className="px-4 py-2 text-right">Declared Cash</th>
                      <th className="px-4 py-2 text-right">Variance</th>
                      <th className="px-4 py-2 text-center">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100">
                    {summary.shift_ends.map((s, i) => (
                      <tr key={i}>
                        <td className="px-4 py-2">{s.user?.name ?? s.user?.username ?? '—'}</td>
                        <td className="px-4 py-2 text-right">{format(Number(s.expected_cash))}</td>
                        <td className="px-4 py-2 text-right">{format(Number(s.declared_cash))}</td>
                        <td className={`px-4 py-2 text-right font-medium ${Number(s.variance) >= 0 ? 'text-green-600' : 'text-red-600'}`}>
                          {signed(Number(s.variance), format)}
                        </td>
                        <td className="px-4 py-2 text-center">
                          <span className={`text-xs px-2 py-0.5 rounded-full font-medium ${s.status === 'approved' ? 'bg-green-100 text-green-700' : 'bg-yellow-100 text-yellow-700'}`}>
                            {s.status}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
          {(summary.payments_by_currency ?? []).length > 0 && (
            <div className="bg-white rounded-md border border-gray-200 overflow-hidden">
              <div className="px-5 py-3 border-b border-gray-100 font-medium text-gray-700 text-sm">Takings by Method and Currency</div>
              <PaymentsByCurrency rows={summary.payments_by_currency} currencies={currencies} baseSymbol={baseSymbol} />
            </div>
          )}

          {(summary.exchanges ?? []).length > 0 && (
            <div className="bg-white rounded-md border border-gray-200 overflow-hidden">
              <div className="px-5 py-3 border-b border-gray-100 font-medium text-gray-700 text-sm">
                Currency Exchanges <span className="text-xs text-gray-400 font-normal">— cash moved between currencies; not sales</span>
              </div>
              <ExchangeList rows={summary.exchanges} currencies={currencies} />
            </div>
          )}
          </div>
        </>
      ) : (
        <p className="text-gray-400">No data for this date.</p>
      )}

      {(summary?.fiscal_days?.length ?? 0) > 0 && <FiscalDays rows={summary!.fiscal_days!} />}

      {closed && summary ? (
        /* A closed day: the count as it was saved. */
        <div className="bg-white rounded-md border border-gray-200 p-6">
          <h2 className="font-semibold text-gray-700 mb-4">Cash Count{branchName ? ` — ${branchName}` : ''}</h2>
          {(() => {
            const cash = cashCount(summary, {});
            const counted = (summary.cash_by_currency ?? []).some((l) => l.counted != null);
            return (
              <div className="space-y-3 text-sm">
                {counted ? (
                  <CurrencyCount lines={summary.cash_by_currency} readOnly baseSymbol={baseSymbol} />
                ) : (
                  <div className="grid grid-cols-3 gap-3">
                    {([
                      ['Expected Cash (System)', format(cash.expected)],
                      ['Actual Cash Counted', cash.actual != null ? format(cash.actual) : '—'],
                      ['Variance', cash.variance != null ? signed(cash.variance, format) : '—'],
                    ] as [string, string][]).map(([label, value]) => (
                      <div key={label} className="bg-gray-50 border border-gray-200 rounded-lg px-3 py-2">
                        <p className="text-xs text-gray-500">{label}</p>
                        <p className="font-bold text-gray-900">{value}</p>
                      </div>
                    ))}
                  </div>
                )}
                <p className="text-gray-600"><span className="font-medium">Opening cash for the next day:</span> {cash.opening != null ? format(cash.opening) : '—'}</p>
                {cash.expectedWhenClosed != null && (
                  <p className="text-xs text-gray-500">
                    When the day was closed the system expected {format(cash.expectedWhenClosed)} (variance {cash.varianceWhenClosed != null ? signed(cash.varianceWhenClosed, format) : '—'}); a sale, refund or exchange for the day has reached the server since.
                  </p>
                )}
                {cash.notes && <p className="text-gray-600"><span className="font-medium">Notes:</span> {cash.notes}</p>}
              </div>
            );
          })()}
        </div>
      ) : (
      /* Submit EOD form */
      <div className="bg-white rounded-md border border-gray-200 p-6">
        <h2 className="font-semibold text-gray-700 mb-4">Submit End of Day{branchName ? ` — ${branchName}` : ''}</h2>
        <form onSubmit={handleSubmit(() => setConfirming(true))} className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
          {/* Wide screen: the count, with the opening cash and notes beside it. */}
          <div className="md:col-span-2 space-y-2 min-w-0">
            <p className="text-sm font-medium text-gray-700">Count the cash, one currency at a time <span className="text-red-500">*</span></p>
            {(summary?.unrecorded_currency_sales ?? 0) > 0 && (
              <p className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-md px-3 py-2">
                {summary!.unrecorded_currency_sales} sale{summary!.unrecorded_currency_sales === 1 ? ' was' : 's were'} made on a till that doesn't record its currency yet (an older app) — expected in USD.
              </p>
            )}
            <CurrencyCount lines={drawer} counts={counts} onCountsChange={setCounts} baseSymbol={baseSymbol} />
          </div>
          <div className="md:col-span-2 xl:col-span-1 grid grid-cols-1 md:grid-cols-2 xl:grid-cols-1 gap-4 content-start">
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">Opening Cash for Next Day ({activeCurrency?.code ?? 'USD'})</label>
            <input
              type="number" step="0.01" min="0"
              {...register('opening_cash', { min: { value: 0, message: 'Must be ≥ 0' } })}
              className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:ring-2 focus:ring-purple-500 focus:outline-none"
              placeholder="0.00"
            />
            {errors.opening_cash && <p className="text-red-500 text-xs mt-1">{errors.opening_cash.message}</p>}
          </div>
          <div className="md:col-span-2 xl:col-span-1">
            <label className="block text-sm font-medium text-gray-700 mb-1">Manager Notes</label>
            <input
              {...register('notes')}
              className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:ring-2 focus:ring-purple-500 focus:outline-none"
              placeholder="Optional remarks..."
            />
          </div>
          </div>
          <div className="md:col-span-2 xl:col-span-3">
            <button
              type="submit"
              disabled={submitMutation.isPending || !summary || drawerTotals.counted == null}
              className="bg-purple-600 hover:bg-purple-700 disabled:opacity-50 text-white font-medium px-8 py-2.5 rounded-lg text-sm transition-colors"
            >
              {submitMutation.isPending ? 'Submitting...' : drawerTotals.counted == null ? 'Count the cash to close the day' : 'Close Day'}
            </button>
          </div>
        </form>
        {submitMutation.isError && (
          <p className="text-red-500 text-sm mt-3">
            {(submitMutation.error as ApiError)?.response?.data?.message ?? 'Failed to submit. This day may already be closed.'}
          </p>
        )}
      </div>
      )}

      {/* History — reads from end_of_day table */}
      {history.length > 0 && (
        <div className="bg-white rounded-md border border-gray-200 overflow-hidden">
          <div className="px-5 py-3 border-b border-gray-100 font-medium text-gray-700 text-sm">
            End-of-Day Records{branchName ? ` — ${branchName}` : ''}
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-sm min-w-[1000px]">
              <thead className="bg-gray-50 text-xs text-gray-500 uppercase">
                <tr>
                  <th className="px-4 py-2 text-left">Date</th>
                  <th className="px-4 py-2 text-right">Total Sales</th>
                  <th className="px-4 py-2 text-right">Cash</th>
                  <th className="px-4 py-2 text-right">Card</th>
                  <th className="px-4 py-2 text-right">Mobile</th>
                  <th className="px-4 py-2 text-right">Variance</th>
                  <th className="px-4 py-2 text-center">Status</th>
                  <th className="px-4 py-2 text-left">Notes</th>
                  <th className="px-4 py-2 text-right">Download</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {history.map((h) => {
                  const date = String(h.report_date ?? h.date ?? '').slice(0, 10);
                  return (
                    <tr key={h.id}>
                      <td className="px-4 py-2 font-medium">{date}</td>
                      <td className="px-4 py-2 text-right">{format(salesAfterRefunds(h))}</td>
                      <td className="px-4 py-2 text-right text-emerald-700">{format(Number(h.cash_sales ?? 0))}</td>
                      <td className="px-4 py-2 text-right text-blue-700">{format(Number(h.card_sales ?? 0))}</td>
                      <td className="px-4 py-2 text-right text-purple-700">{format(Number(h.mobile_money_sales ?? 0))}</td>
                      <td className={`px-4 py-2 text-right font-semibold ${Number(h.difference ?? 0) >= 0 ? 'text-green-600' : 'text-red-600'}`}>
                        {signed(Number(h.difference ?? 0), format)}
                      </td>
                      <td className="px-4 py-2 text-center">
                        <span className={`text-xs px-2 py-0.5 rounded-full font-medium ${h.status === 'closed' || h.status === 'completed' ? 'bg-green-100 text-green-700' : 'bg-gray-100 text-gray-600'}`}>
                          {h.status ?? 'draft'}
                        </span>
                      </td>
                      <td className="px-4 py-2 text-gray-500 truncate max-w-xs">{h.notes ?? '—'}</td>
                      <td className="px-4 py-2 text-right whitespace-nowrap">
                        <DownloadButtons date={date} forBranch={h.branch_id ?? branchId} compact />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {confirming && (
        <ConfirmCountDialog
          title={`Close the day${branchName ? ` — ${branchName}` : ''}?`}
          intro={`Closing ${selectedDate} keeps these figures and this count for good, clears any open orders and closes the ZIMRA fiscal day. It can't be undone.`}
          lines={drawer}
          baseSymbol={baseSymbol}
          confirmLabel="Close the day"
          busy={submitMutation.isPending}
          onCancel={() => setConfirming(false)}
          onConfirm={handleSubmit((data) => submitMutation.mutate(data))}
        />
      )}
    </div>
  );
}
