import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import api from '../lib/axios';
import toast from 'react-hot-toast';
import { offlineMutate } from '../lib/offlineMutation';
import { db } from '../lib/db';
import { useAuthStore } from '../stores/authStore';
import { routeAllowed } from '../lib/edition';
import { useCurrencyStore } from '../stores/currencyStore';
import RowActionsMenu from '../components/ui/RowActionsMenu';
import jsPDF from 'jspdf';
import autoTable from 'jspdf-autotable';
import { ArrowLeft, ArrowLeftRight, Banknote, Download, Eye, KeyRound, Loader2, LockOpen, Pencil, RotateCcw, Trash2, X } from 'lucide-react';
import { ConfirmCountDialog, CurrencyCount, ExchangeList, PaymentsByCurrency } from '../components/cash/CashByCurrency';
import { frontOfHousePath } from '../lib/landing';
import {
  type Counts, type CurrencyLine, type ExchangeRow, type PaymentByCurrency, countsPayload, inCurrency, ratesNote, totals, withCounts,
} from '../lib/cashByCurrency';

interface SaleSummaryItem {
  id: number;
  reference: string;
  completed_at: string;
  total: number;
  items_count: number;
  currency?: string | null;
  payments: { method: string; amount: number; currency?: string | null }[];
}

interface ShiftSummary {
  shift_start: string;
  total_sales: number;
  total_refunds?: number;
  total_transactions: number;
  cash_sales: number;
  card_sales: number;
  mobile_money_sales: number;
  other_sales: number;
  expected_cash: number;
  cash_by_currency?: CurrencyLine[];
  payments_by_currency?: PaymentByCurrency[];
  exchanges?: ExchangeRow[];
  unrecorded_currency_sales?: number;
  sales: SaleSummaryItem[];
}

interface ShiftEndRecord {
  id: number;
  /** Whose drawer it was. */
  user_id?: number;
  shift_end: string;
  shift_start: string;
  total_sales: number | string;
  total_transactions: number;
  declared_cash: number | string;
  expected_cash: number | string;
  variance: number | string;
  status: string;
  notes: string | null;
  currency_counts?: CurrencyLine[] | null;
  /** The manager whose password opened a cashier's cash-up. */
  opened_by?: { name: string } | number | null;
  approved_at?: string | null;
  approved_by?: { name: string } | number | null;
  reopened_at?: string | null;
  reopened_by?: { name: string } | number | null;
  reopen_reason?: string | null;
  user?: { name: string; username: string };
  branch?: { name: string };
}

type ApiError = { response?: { data?: { message?: string; errors?: Record<string, string[]> } } };
const errorText = (e: unknown, fallback: string) => {
  const data = (e as ApiError)?.response?.data;
  return Object.values(data?.errors ?? {})[0]?.[0] || data?.message || fallback;
};
const personName = (p: { name: string } | number | null | undefined) => (p && typeof p === 'object' ? p.name : null);

/** A manager's password opened this cashier's cash-up: who, and the pass that goes in with the count. */
interface CashUpOpening { manager: string; pass: string }

/**
 * Typed text hidden as dots without being a password box, where the browser
 * can: a password box makes the browser offer to save the manager's password
 * on the cashier's till, for anyone there to fill in later.
 */
const DOTS = typeof CSS !== 'undefined' && CSS.supports?.('-webkit-text-security', 'disc');

/** A cashier's cash-up opens once a manager has entered their password on the till (POST /shift-end/open). */
function ManagerPasswordGate({ onOpened }: { onOpened: (opening: CashUpOpening) => void }) {
  const user = useAuthStore((s) => s.user);
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const open = useMutation({
    mutationFn: () => api.post('/shift-end/open', { password }).then((r) => r.data.data as { manager: { name: string }; pass: string }),
    onSuccess: (d) => {
      setPassword('');
      toast.success(`Cash-up opened by ${d.manager.name}`);
      onOpened({ manager: d.manager.name, pass: d.pass });
    },
    onError: (e) => {
      setPassword('');
      const status = (e as { response?: { status?: number } }).response?.status;
      setError(
        !status ? "Can't reach the server, where the manager's password is checked. Check the connection and try again."
          : status === 429 ? 'Too many tries. Wait a minute, then try again.'
          : errorText(e, "That password didn't work."),
      );
    },
  });
  const submit = () => { if (password && !open.isPending) open.mutate(); };

  return (
    <div className="w-full max-w-md mx-auto mt-8 sm:mt-16">
      <div className="bg-white rounded-lg border border-gray-200 shadow-sm p-6 sm:p-8 space-y-5">
        <div className="text-center">
          <div className="w-14 h-14 mx-auto rounded-full bg-amber-50 flex items-center justify-center">
            <KeyRound size={26} className="text-amber-600" />
          </div>
          <h1 className="mt-4 text-xl font-bold text-gray-900">Cashup</h1>
          <p className="mt-1 text-sm text-gray-500">A manager needs to enter their password to open your cash-up{user?.name ? `, ${user.name}` : ''}.</p>
        </div>
        <div>
          <label htmlFor="manager-password" className="block text-sm font-medium text-gray-700 mb-1">Manager's password</label>
          <input
            id="manager-password"
            type={DOTS ? 'text' : 'password'}
            style={DOTS ? ({ WebkitTextSecurity: 'disc' } as React.CSSProperties) : undefined}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            data-lpignore="true"
            data-1p-ignore
            autoFocus
            value={password}
            onChange={(e) => { setPassword(e.target.value); setError(''); }}
            onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); submit(); } }}
            aria-invalid={!!error}
            aria-describedby={error ? 'manager-password-error' : undefined}
            className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-base focus:ring-2 focus:ring-blue-500 focus:outline-none"
          />
          {error && <p id="manager-password-error" role="alert" className="mt-1.5 text-sm text-red-600">{error}</p>}
        </div>
        <button
          type="button"
          onClick={submit}
          disabled={!password || open.isPending}
          className="w-full flex items-center justify-center gap-2 bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white font-semibold py-3 rounded-lg text-sm transition-colors"
        >
          {open.isPending ? <Loader2 size={16} className="animate-spin" /> : <LockOpen size={16} />} Start cash-up
        </button>
        {user && <Link to={frontOfHousePath(user)} className="block text-center text-sm text-gray-500 hover:text-gray-700">Back to the till</Link>}
      </div>
    </div>
  );
}

const METHOD_LABEL: Record<string, string> = {
  cash: 'Cash',
  card: 'Card',
  mobile_money: 'Mobile Money',
  bank_transfer: 'Bank transfer',
  loyalty_points: 'Points',
};

/** The drawer as one USD line — for a summary worked out offline, or a cash-up from before currencies were counted. */
function usdOnly(expected: number): CurrencyLine[] {
  return [{ code: 'USD', symbol: '$', rate: 1, cash_in: expected, refunds_out: 0, exchanged_out: 0, exchanged_in: 0, expected, counted: null, variance: null, expected_base: expected, counted_base: null, variance_base: null }];
}

export default function ShiftEndPage() {
  const { hasRole, hasPermission, user } = useAuthStore();
  const { format, currencies } = useCurrencyStore();
  const qc = useQueryClient();
  const [submitted, setSubmitted] = useState(false);

  const isCashier = hasRole('cashier');
  const canApprove = hasRole('admin') || hasPermission('approve_cash_ups');
  const isManager = hasRole('admin') || hasRole('manager') || canApprove;
  // Currency exchange is Core's (lib/edition.ts).
  const canExchange = (hasRole('admin') || hasPermission('convert_currency')) && routeAllowed('/currency-exchange');
  const baseSymbol = currencies.find((c) => c.code === 'USD')?.symbol ?? '$';
  // A cashier's cash-up is opened by a manager's password; it closes again
  // once submitted, or on leaving the page. A manager's own needs none.
  const needsManager = isCashier && !isManager;
  const [opening, setOpening] = useState<CashUpOpening | null>(null);
  const unlocked = !needsManager || !!opening;
  // An admin or manager who sells at the till counts their own drawer too,
  // from Start cash-up above the cash-ups they approve.
  const canSell = hasRole('admin') || hasPermission('create_sales');
  const [ownCashUp, setOwnCashUp] = useState(false);
  const counting = isCashier || ownCashUp;

  const [counts, setCounts] = useState<Counts>({});
  const [notes, setNotes] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [viewing, setViewing] = useState<ShiftEndRecord | null>(null);
  const [editing, setEditing] = useState<ShiftEndRecord | null>(null);
  const [reopening, setReopening] = useState<ShiftEndRecord | null>(null);

  // Load shift summary (cashiers only)
  const { data: summary, isLoading: loadingSummary, refetch: refetchSummary } = useQuery({
    queryKey: ['shift-summary'],
    queryFn: async () => {
      try {
        return await api.get('/shift-end/summary').then(r => r.data.data as ShiftSummary);
      } catch {
        // API unavailable — compute shift summary from today's local IndexedDB sales
        const userId = user?.id ?? 0;
        const todayStart = new Date();
        todayStart.setHours(0, 0, 0, 0);
        const todayStr = todayStart.toISOString();

        const todaySales = await db.sales
          .filter(s => s.cashier_id === userId && s.status === 'completed' && s.created_at >= todayStr)
          .toArray();

        const sumPayments = (method: string) =>
          todaySales.flatMap(s => s.payments ?? []).filter(p => p.method === method).reduce((sum, p) => sum + p.amount, 0);

        const cash_sales         = sumPayments('cash');
        const card_sales         = sumPayments('card');
        const mobile_money_sales = sumPayments('mobile_money');
        const other_sales = todaySales
          .flatMap(s => s.payments ?? [])
          .filter(p => !['cash', 'card', 'mobile_money'].includes(p.method))
          .reduce((sum, p) => sum + p.amount, 0);
        const total_sales = todaySales.reduce((sum, s) => sum + s.total, 0);

        const sorted = [...todaySales].sort((a, b) => a.created_at.localeCompare(b.created_at));

        return {
          shift_start: sorted.length > 0 ? sorted[0].created_at : new Date().toISOString(),
          total_sales,
          total_transactions: todaySales.length,
          cash_sales,
          card_sales,
          mobile_money_sales,
          other_sales,
          expected_cash: cash_sales,
          sales: todaySales
            .sort((a, b) => b.created_at.localeCompare(a.created_at))
            .map(s => ({
              id: Math.abs(s.id),
              reference: s.reference,
              completed_at: s.completed_at ?? s.created_at,
              total: s.total,
              items_count: s.items_count,
              payments: s.payments ?? [],
            })),
        } as ShiftSummary;
      }
    },
    enabled: counting && unlocked,
    refetchInterval: 30000, // auto-refresh every 30s
  });

  // The drawer, currency by currency, with what has been counted so far.
  const drawer = useMemo(
    () => withCounts(summary?.cash_by_currency?.length ? summary.cash_by_currency : usdOnly(Number(summary?.expected_cash ?? 0)), counts),
    [summary, counts],
  );
  const drawerTotals = totals(drawer);

  // Load history
  const { data: historyData } = useQuery({
    queryKey: ['shift-history'],
    queryFn: () => api.get('/shift-end').then(r => r.data.data),
    enabled: unlocked,
  });

  const history: ShiftEndRecord[] = Array.isArray(historyData)
    ? historyData
    : (historyData as { data?: ShiftEndRecord[] })?.data ?? [];

  // A manager's list holds every cashier's cash-ups; "My Previous Shifts" is only their own.
  const myHistory = history.filter((s) => s.user_id == null || s.user_id === user?.id);

  const refreshHistory = () => qc.invalidateQueries({ queryKey: ['shift-history'] });

  const submitMutation = useMutation({
    mutationFn: (data: { counts: Record<string, number>; notes: string; manager_pass?: string }) => offlineMutate(() => api.post('/shift-end', data), 'shift_end', 'create', { _url: '/shift-end', _method: 'POST', ...data }),
    onSuccess: (result) => {
      if (result.offline) toast.success('Shift end saved offline - will sync when server is back');
      else { qc.invalidateQueries({ queryKey: ['shift-summary'] }); refreshHistory(); qc.invalidateQueries({ queryKey: ['my-sales'] }); }
      setConfirming(false);
      setCounts({});
      setNotes('');
      setOpening(null);
      setSubmitted(true);
    },
    onError: (e) => toast.error(errorText(e, 'Failed to submit. Please try again.')),
  });

  const approveMutation = useMutation({
    mutationFn: (id: number) => offlineMutate(() => api.patch(`/shift-end/${id}/approve`), 'shift_end', 'approve', { _url: `/shift-end/${id}/approve`, _method: 'PATCH' }, id),
    onSuccess: (result) => {
      if (result.offline) toast.success('Approval saved offline - will sync when server is back');
      else { toast.success('Cash-up approved'); refreshHistory(); }
    },
    onError: (e) => toast.error(errorText(e, 'Failed to approve')),
  });

  const rejectMutation = useMutation({
    mutationFn: (id: number) => api.patch(`/shift-end/${id}/reject`),
    onSuccess: () => { toast.success('Cash-up rejected'); refreshHistory(); },
    onError: (e) => toast.error(errorText(e, 'Failed to reject')),
  });

  const deleteMutation = useMutation({
    mutationFn: (id: number) => api.delete(`/shift-end/${id}`),
    onSuccess: () => { toast.success('Cash-up deleted'); refreshHistory(); },
    onError: (e) => toast.error(errorText(e, 'Failed to delete')),
  });

  const downloadCashupPdf = () => {
    if (!summary) return;
    const now = new Date();
    const doc = new jsPDF({ orientation: 'portrait', unit: 'pt', format: 'a4' });
    const pageWidth = doc.internal.pageSize.getWidth();
    const margin = 40;
    const lastY = () => (doc as unknown as { lastAutoTable: { finalY: number } }).lastAutoTable.finalY;
    let y = 40;

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(18);
    doc.setTextColor(30, 41, 59);
    doc.text('Cashup Report', margin, y);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(10);
    doc.setTextColor(100, 116, 139);
    y += 20;
    doc.text(`Cashier: ${user?.name ?? ''}`, margin, y);
    doc.text(`Generated: ${now.toLocaleDateString()} ${now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`, pageWidth - margin, y, { align: 'right' });
    y += 14;
    doc.text(`Shift started: ${new Date(summary.shift_start).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}`, margin, y);
    y += 20;

    autoTable(doc, {
      startY: y,
      margin: { left: margin, right: margin },
      head: [['Summary', 'Amount']],
      body: [
        ['Total Revenue', format(summary.total_sales ?? 0)],
        ['Transactions', String(summary.total_transactions ?? 0)],
        ['Cash Sales', format(summary.cash_sales ?? 0)],
        ['Card Sales', format(summary.card_sales ?? 0)],
        ['Mobile Money', format(summary.mobile_money_sales ?? 0)],
        ['Other Payments', format(summary.other_sales ?? 0)],
        ['Refunds', format(summary.total_refunds ?? 0)],
      ],
      theme: 'grid',
      styles: { font: 'helvetica', fontSize: 10, cellPadding: 6 },
      headStyles: { fillColor: [30, 41, 59], textColor: 255, fontStyle: 'bold' },
      columnStyles: { 1: { halign: 'right', fontStyle: 'bold' } },
    });
    y = lastY() + 22;

    const section = (title: string) => {
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(11);
      doc.setTextColor(30, 41, 59);
      doc.text(title, margin, y);
      y += 8;
    };
    section('Cash in the drawer, by currency');
    autoTable(doc, {
      startY: y,
      margin: { left: margin, right: margin },
      head: [['Currency', 'Expected', 'Counted', 'Difference']],
      body: [
        ...drawer.map((l) => [l.code, inCurrency(l.symbol, l.expected), l.counted == null ? '-' : inCurrency(l.symbol, l.counted), l.variance == null ? '-' : inCurrency(l.symbol, l.variance)]),
        [`All together (USD)`, inCurrency(baseSymbol, drawerTotals.expected), drawerTotals.counted == null ? '-' : inCurrency(baseSymbol, drawerTotals.counted), drawerTotals.variance == null ? '-' : inCurrency(baseSymbol, drawerTotals.variance)],
      ],
      theme: 'grid',
      styles: { font: 'helvetica', fontSize: 9, cellPadding: 5 },
      headStyles: { fillColor: [241, 245, 249], textColor: [30, 41, 59], fontStyle: 'bold' },
      columnStyles: { 1: { halign: 'right' }, 2: { halign: 'right' }, 3: { halign: 'right' } },
    });
    y = lastY() + 8;
    const note = ratesNote(drawer);
    if (note) { doc.setFont('helvetica', 'normal'); doc.setFontSize(8); doc.setTextColor(100, 116, 139); doc.text(`Added up at ${note}`, margin, y + 6); y += 14; }
    y += 14;

    if ((summary.exchanges ?? []).length > 0) {
      section('Currency exchanges');
      autoTable(doc, {
        startY: y,
        margin: { left: margin, right: margin },
        head: [['Time', 'Handed in', 'Given out', 'Rate']],
        body: summary.exchanges!.map((e) => [e.time ? new Date(e.time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '', `${e.from_amount.toFixed(2)} ${e.from_currency}`, `${e.to_amount.toFixed(2)} ${e.to_currency}`, String(e.rate)]),
        theme: 'grid',
        styles: { font: 'helvetica', fontSize: 9, cellPadding: 5 },
        headStyles: { fillColor: [241, 245, 249], textColor: [30, 41, 59], fontStyle: 'bold' },
        columnStyles: { 1: { halign: 'right' }, 2: { halign: 'right' }, 3: { halign: 'right' } },
      });
      y = lastY() + 22;
    }

    if (summary.sales && summary.sales.length > 0) {
      section('Sales This Shift');
      autoTable(doc, {
        startY: y,
        margin: { left: margin, right: margin, bottom: 50 },
        head: [['Ref', 'Time', 'Items', 'Payment', 'Total']],
        body: summary.sales.map((s) => [
          s.reference,
          new Date(s.completed_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
          String(s.items_count),
          s.payments.map((p) => `${METHOD_LABEL[p.method] ?? p.method}${p.currency ? ` (${p.currency})` : ''}`).join(', '),
          format(s.total),
        ]),
        theme: 'striped',
        styles: { font: 'helvetica', fontSize: 8, cellPadding: 5 },
        headStyles: { fillColor: [241, 245, 249], textColor: [30, 41, 59], fontStyle: 'bold' },
        columnStyles: { 4: { halign: 'right' } },
        didDrawPage: () => {
          const pageHeight = doc.internal.pageSize.getHeight();
          doc.setFontSize(8);
          doc.setTextColor(148, 163, 184);
          doc.text(`Page ${doc.getCurrentPageInfo().pageNumber} of ${doc.getNumberOfPages()}`, pageWidth - margin, pageHeight - 20, { align: 'right' });
        },
      });
    }

    doc.save(`cashup-${(user?.name ?? 'shift').replace(/\s+/g, '-').toLowerCase()}-${now.toISOString().slice(0, 10)}.pdf`);
    toast.success('Cashup report downloaded');
  };

  const statusBadge = (status: string) => {
    const styles: Record<string, string> = {
      pending:  'bg-yellow-100 text-yellow-800',
      approved: 'bg-green-100 text-green-800',
      rejected: 'bg-red-100 text-red-800',
    };
    return (
      <span className={`px-2 py-0.5 rounded-full text-xs font-medium ${styles[status] ?? 'bg-gray-100 text-gray-600'}`}>
        {status.charAt(0).toUpperCase() + status.slice(1)}
      </span>
    );
  };

  const recordActions = (s: ShiftEndRecord, own: boolean) => [
    { label: 'View', icon: <Eye size={14} />, onClick: () => setViewing(s) },
    { label: 'Correct the count', icon: <Pencil size={14} />, hidden: s.status !== 'pending' || (!own && !isManager), onClick: () => setEditing(s) },
    { label: 'Reopen', icon: <RotateCcw size={14} />, hidden: s.status === 'pending' || !canApprove, onClick: () => setReopening(s) },
    {
      label: 'Delete',
      icon: <Trash2 size={14} />,
      danger: true,
      hidden: s.status !== 'pending',
      disabled: deleteMutation.isPending,
      onClick: () => { if (window.confirm('Delete this cash-up? The shift can be closed again afterwards.')) deleteMutation.mutate(s.id); },
    },
  ];

  // --- Success screen ---
  if (counting && submitted) {
    return (
      <div className="w-full sm:p-6 max-w-lg mx-auto mt-20 text-center">
        <div className="w-16 h-16 bg-green-100 rounded-full flex items-center justify-center mx-auto mb-4">
          <svg className="w-8 h-8 text-green-600" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
          </svg>
        </div>
        <h2 className="text-xl font-bold text-gray-900 mb-2">Shift Closed!</h2>
        <p className="text-gray-500 text-sm mb-6">Your shift has been submitted and is awaiting manager approval.</p>
        {isCashier ? (
          <button
            onClick={() => { setSubmitted(false); if (unlocked) refetchSummary(); }}
            className="bg-blue-600 hover:bg-blue-700 text-white text-sm font-medium px-6 py-2 rounded-lg"
          >
            Start New Shift
          </button>
        ) : (
          <button
            onClick={() => { setSubmitted(false); setOwnCashUp(false); }}
            className="bg-blue-600 hover:bg-blue-700 text-white text-sm font-medium px-6 py-2 rounded-lg"
          >
            Back to the cash-ups
          </button>
        )}
        {user && <Link to={frontOfHousePath(user)} className="mt-4 block text-sm text-gray-500 hover:text-gray-700">Back to the till</Link>}
      </div>
    );
  }

  if (!unlocked) return <ManagerPasswordGate onOpened={setOpening} />;

  const varianceCell = (v: number | string) => (
    <span className={Number(v) >= 0 ? 'text-green-600' : 'text-red-600'}>{Number(v) >= 0 ? '+' : ''}{format(Number(v))}</span>
  );

  return (
    <div className="w-full space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">Shift End</h1>
          <p className="text-gray-500 text-sm mt-0.5">
            {counting
              ? `Close your shift and count your cash, currency by currency — ${user?.name ?? ''}${opening ? ` · opened by ${opening.manager}` : ''}`
              : 'Manage and approve cashier shift closures'}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          {canExchange && (
            <Link to="/currency-exchange" className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-gray-700 bg-white hover:bg-gray-50 rounded-md border border-gray-200">
              <ArrowLeftRight size={13} /> Exchange currency
            </Link>
          )}
          {!isCashier && canSell && (
            ownCashUp ? (
              <button type="button" onClick={() => setOwnCashUp(false)} className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-gray-700 bg-gray-100 hover:bg-gray-200 rounded-md">
                <ArrowLeft size={13} /> Back to the cash-ups
              </button>
            ) : (
              <button type="button" onClick={() => setOwnCashUp(true)} className="flex items-center gap-2 px-4 py-2 text-sm font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded-md shadow-sm">
                <Banknote size={16} /> Start cash-up
              </button>
            )
          )}
          {counting && summary && (
            <>
              <button
                onClick={downloadCashupPdf}
                className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-blue-700 bg-blue-50 hover:bg-blue-100 rounded-md border border-blue-200 transition-colors"
                title="Download this shift's cashup report as a PDF"
              >
                <Download size={13} /> Download PDF
              </button>
              <button onClick={() => refetchSummary()} className="text-xs text-blue-600 hover:underline">Refresh</button>
            </>
          )}
        </div>
      </div>

      {/* --- CASHIER VIEW (also an admin's or manager's own drawer) --- */}
      {counting && (
        <>
          {/* Top stat cards */}
          <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
            {loadingSummary
              ? Array.from({ length: 4 }).map((_, i) => <div key={i} className="bg-gray-100 rounded-md h-20 animate-pulse" />)
              : [
                  ['Total Revenue', format(summary?.total_sales ?? 0), 'text-blue-700', 'bg-blue-50 border-blue-100'],
                  ['Transactions',  String(summary?.total_transactions ?? 0), 'text-gray-900', 'bg-white border-gray-200'],
                  ['Cash in Drawer (USD)', inCurrency(baseSymbol, drawerTotals.expected), 'text-green-700', 'bg-green-50 border-green-100'],
                  ['Shift Started', summary?.shift_start ? new Date(summary.shift_start).toLocaleTimeString([], {hour:'2-digit', minute:'2-digit'}) : '—', 'text-gray-600', 'bg-white border-gray-200'],
                ].map(([label, value, textCls, bgCls]) => (
                  <div key={label} className={`rounded-md border p-4 ${bgCls}`}>
                    <p className="text-xs text-gray-500 mb-1">{label}</p>
                    <p className={`text-lg font-bold ${textCls}`}>{value}</p>
                  </div>
                ))}
          </div>

          {/* Wide screen: the shift's takings and sales on the left, the count beside them. */}
          <div className="grid grid-cols-1 xl:grid-cols-2 gap-6 items-start [&>*:first-child:empty]:hidden xl:[&>*:first-child:empty+*]:col-span-2">
          <div className="space-y-6 min-w-0">
          {/* Payment breakdown */}
          {summary && (
            <div className="bg-white rounded-md border border-gray-200 p-4 space-y-4">
              <h2 className="text-sm font-semibold text-gray-700">Payment Breakdown</h2>
              <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                {[
                  ['Cash',         summary.cash_sales,         'bg-emerald-50 text-emerald-700'],
                  ['Card',         summary.card_sales,         'bg-blue-50 text-blue-700'],
                  ['Mobile Money', summary.mobile_money_sales, 'bg-purple-50 text-purple-700'],
                  ['Other',        summary.other_sales,        'bg-gray-50 text-gray-700'],
                ].map(([label, amount, cls]) => (
                  <div key={label as string} className={`rounded-lg p-3 ${cls}`}>
                    <p className="text-xs font-medium opacity-70">{label as string}</p>
                    <p className="text-base font-bold mt-0.5">{format(amount as number)}</p>
                  </div>
                ))}
              </div>
              {(summary.payments_by_currency ?? []).length > 0 && (
                <div className="border-t border-gray-100 pt-3">
                  <p className="text-xs font-semibold text-gray-500 uppercase mb-2">By method and currency</p>
                  <PaymentsByCurrency rows={summary.payments_by_currency!} currencies={currencies} baseSymbol={baseSymbol} />
                </div>
              )}
            </div>
          )}

          {(summary?.exchanges ?? []).length > 0 && (
            <div className="bg-white rounded-md border border-gray-200 overflow-hidden">
              <div className="px-5 py-3 border-b border-gray-100 font-semibold text-gray-800 text-sm">Currency exchanges in your drawer</div>
              <ExchangeList rows={summary!.exchanges!} currencies={currencies} />
            </div>
          )}

          {/* Sales list */}
          {summary?.sales && summary.sales.length > 0 && (
            <div className="bg-white rounded-md border border-gray-200 overflow-hidden">
              <div className="px-5 py-3 border-b border-gray-100 flex items-center justify-between">
                <h2 className="font-semibold text-gray-800 text-sm">
                  Sales This Shift
                  <span className="ml-2 bg-gray-100 text-gray-600 text-xs px-2 py-0.5 rounded-full font-normal">{summary.sales.length}</span>
                </h2>
              </div>
              <div className="overflow-x-auto max-h-72 overflow-y-auto">
                <table className="w-full text-sm min-w-[640px]">
                  <thead className="bg-gray-50 text-xs text-gray-500 uppercase sticky top-0">
                    <tr>
                      <th className="px-4 py-2 text-left">Ref</th>
                      <th className="px-4 py-2 text-left">Time</th>
                      <th className="px-4 py-2 text-right">Items</th>
                      <th className="px-4 py-2 text-left">Payment</th>
                      <th className="px-4 py-2 text-right">Total</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100">
                    {summary.sales.map((sale) => (
                      <tr key={sale.id} className="hover:bg-gray-50">
                        <td className="px-4 py-2.5 font-mono text-xs text-gray-700">{sale.reference}</td>
                        <td className="px-4 py-2.5 text-gray-500 text-xs">
                          {new Date(sale.completed_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                        </td>
                        <td className="px-4 py-2.5 text-right text-gray-600">{sale.items_count}</td>
                        <td className="px-4 py-2.5">
                          <div className="flex flex-wrap gap-1">
                            {sale.payments.map((p, i) => (
                              <span key={i} className="text-xs bg-gray-100 text-gray-700 px-1.5 py-0.5 rounded">
                                {METHOD_LABEL[p.method] ?? p.method}{p.currency ? ` · ${p.currency}` : ''}
                              </span>
                            ))}
                          </div>
                        </td>
                        <td className="px-4 py-2.5 text-right font-medium text-gray-900">{format(sale.total)}</td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot className="bg-gray-50 border-t border-gray-200">
                    {(summary.total_refunds ?? 0) > 0 && (
                      <tr>
                        <td colSpan={4} className="px-4 py-2.5 font-semibold text-gray-700 text-right">Refunds</td>
                        <td className="px-4 py-2.5 text-right font-medium text-red-600">-{format(summary.total_refunds ?? 0)}</td>
                      </tr>
                    )}
                    <tr>
                      <td colSpan={4} className="px-4 py-2.5 font-semibold text-gray-700 text-right">Total</td>
                      <td className="px-4 py-2.5 text-right font-bold text-gray-900">{format(summary.total_sales)}</td>
                    </tr>
                  </tfoot>
                </table>
              </div>
            </div>
          )}

          {summary?.sales?.length === 0 && (
            <div className="bg-white rounded-md border border-gray-200 p-10 text-center text-gray-400">
              No sales recorded for this shift yet.
            </div>
          )}
          </div>

          {/* Count each currency & close shift */}
          <div className="bg-white rounded-md border border-gray-200 p-6 space-y-4 min-w-0">
            <div>
              <h2 className="font-semibold text-gray-800 mb-1">Close Shift</h2>
              <p className="text-sm text-gray-500">Count the cash in your drawer one currency at a time and enter each amount in that currency.</p>
            </div>
            {(summary?.unrecorded_currency_sales ?? 0) > 0 && (
              <p className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-md px-3 py-2">
                {summary!.unrecorded_currency_sales} sale{summary!.unrecorded_currency_sales === 1 ? ' was' : 's were'} made on a till that doesn't record its currency yet (an older app) — {summary!.unrecorded_currency_sales === 1 ? 'it is' : 'they are'} expected in USD.
              </p>
            )}
            <CurrencyCount lines={drawer} counts={counts} onCountsChange={setCounts} keypad baseSymbol={baseSymbol} />
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">Notes (optional)</label>
              <textarea
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                rows={2}
                className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:ring-2 focus:ring-blue-500 focus:outline-none resize-none"
                placeholder="Any remarks about a difference..."
              />
            </div>
            <button
              type="button"
              onClick={() => setConfirming(true)}
              disabled={!summary || drawerTotals.counted == null}
              className="w-full bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white font-semibold py-2.5 rounded-lg text-sm transition-colors"
            >
              {drawerTotals.counted == null ? 'Count your cash to close the shift' : 'Close Shift & Submit'}
            </button>
          </div>
          </div>

          {/* Cashier's own past shifts */}
          {myHistory.length > 0 && (
            <div className="bg-white rounded-md border border-gray-200 overflow-hidden">
              <div className="px-5 py-3 border-b border-gray-100 font-semibold text-gray-700 text-sm">My Previous Shifts</div>
              <div className="overflow-x-auto">
                <table className="w-full text-sm min-w-[900px]">
                  <thead className="bg-gray-50 text-xs text-gray-500 uppercase">
                    <tr>
                      <th className="px-4 py-2 text-left">Date</th>
                      <th className="px-4 py-2 text-right">Sales</th>
                      <th className="px-4 py-2 text-right">Transactions</th>
                      <th className="px-4 py-2 text-right">Expected</th>
                      <th className="px-4 py-2 text-right">Declared</th>
                      <th className="px-4 py-2 text-right">Variance</th>
                      <th className="px-4 py-2 text-center">Status</th>
                      <th className="px-4 py-2 text-center">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100">
                    {myHistory.map((s) => (
                      <tr key={s.id} className="hover:bg-gray-50">
                        <td className="px-4 py-2.5 text-gray-700">{new Date(s.shift_end).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' })}</td>
                        <td className="px-4 py-2.5 text-right">{format(Number(s.total_sales))}</td>
                        <td className="px-4 py-2.5 text-right text-gray-500">{s.total_transactions}</td>
                        <td className="px-4 py-2.5 text-right">{format(Number(s.expected_cash))}</td>
                        <td className="px-4 py-2.5 text-right">{format(Number(s.declared_cash))}</td>
                        <td className="px-4 py-2.5 text-right font-medium">{varianceCell(s.variance)}</td>
                        <td className="px-4 py-2.5 text-center">{statusBadge(s.status)}</td>
                        <td className="px-4 py-2.5 text-center"><RowActionsMenu actions={recordActions(s, true)} /></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </>
      )}

      {/* --- MANAGER VIEW --- */}
      {isManager && !ownCashUp && (
        <div className="bg-white rounded-md border border-gray-200 overflow-hidden">
          <div className="px-6 py-4 border-b border-gray-100 flex items-center justify-between">
            <h2 className="font-semibold text-gray-800">All Shift End Records</h2>
            <span className="text-xs text-gray-400">{history.length} record{history.length !== 1 ? 's' : ''}</span>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-sm min-w-[1000px]">
              <thead className="bg-gray-50 text-xs text-gray-500 uppercase tracking-wide">
                <tr>
                  <th className="px-4 py-3 text-left">Cashier</th>
                  <th className="px-4 py-3 text-left">Shift End</th>
                  <th className="px-4 py-3 text-right">Sales</th>
                  <th className="px-4 py-3 text-right">Txns</th>
                  <th className="px-4 py-3 text-right">Expected</th>
                  <th className="px-4 py-3 text-right">Declared</th>
                  <th className="px-4 py-3 text-right">Variance</th>
                  <th className="px-4 py-3 text-center">Status</th>
                  <th className="px-4 py-3 text-center">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {history.length === 0 ? (
                  <tr>
                    <td colSpan={9} className="px-4 py-10 text-center text-gray-400">No shift end records yet.</td>
                  </tr>
                ) : (
                  history.map((s) => (
                    <tr key={s.id} className="hover:bg-gray-50">
                      <td className="px-4 py-3">
                        <p className="font-medium text-gray-900">{s.user?.name ?? '—'}</p>
                        <p className="text-xs text-gray-400">@{s.user?.username}</p>
                      </td>
                      <td className="px-4 py-3 text-gray-500 text-xs">
                        {new Date(s.shift_end).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' })}
                        {personName(s.opened_by) && <span className="block text-gray-400">Opened by {personName(s.opened_by)}</span>}
                        {s.reopened_at && <span className="block text-amber-700">Reopened</span>}
                      </td>
                      <td className="px-4 py-3 text-right">{format(Number(s.total_sales))}</td>
                      <td className="px-4 py-3 text-right text-gray-500">{s.total_transactions}</td>
                      <td className="px-4 py-3 text-right">{format(Number(s.expected_cash))}</td>
                      <td className="px-4 py-3 text-right">{format(Number(s.declared_cash))}</td>
                      <td className="px-4 py-3 text-right font-semibold">{varianceCell(s.variance)}</td>
                      <td className="px-4 py-3 text-center">{statusBadge(s.status)}</td>
                      <td className="px-4 py-3 text-center">
                        <div className="flex items-center justify-center gap-1">
                          {s.status === 'pending' && canApprove && (
                            <>
                              <button
                                onClick={() => { if (window.confirm(`Approve ${s.user?.name ?? 'this'}'s cash-up? It can then only be changed by reopening it.`)) approveMutation.mutate(s.id); }}
                                disabled={approveMutation.isPending}
                                className="text-xs bg-green-600 hover:bg-green-700 text-white px-2.5 py-1 rounded-lg disabled:opacity-50"
                              >
                                Approve
                              </button>
                              <button
                                onClick={() => { if (window.confirm(`Reject ${s.user?.name ?? 'this'}'s cash-up?`)) rejectMutation.mutate(s.id); }}
                                disabled={rejectMutation.isPending}
                                className="text-xs bg-red-50 hover:bg-red-100 text-red-700 border border-red-200 px-2.5 py-1 rounded-lg disabled:opacity-50"
                              >
                                Reject
                              </button>
                            </>
                          )}
                          <RowActionsMenu actions={recordActions(s, false)} />
                        </div>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {confirming && (
        <ConfirmCountDialog
          title="Close your shift?"
          intro="Check the count before you submit — once a manager approves it, it can only be changed by reopening it."
          lines={drawer}
          baseSymbol={baseSymbol}
          confirmLabel="Submit cash-up"
          busy={submitMutation.isPending}
          onCancel={() => setConfirming(false)}
          onConfirm={() => submitMutation.mutate({ counts: countsPayload(drawer, counts), notes, ...(opening ? { manager_pass: opening.pass } : {}) })}
        />
      )}
      {viewing && <CashUpDetails record={viewing} baseSymbol={baseSymbol} format={format} onClose={() => setViewing(null)} />}
      {editing && <CorrectCountDialog record={editing} baseSymbol={baseSymbol} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); refreshHistory(); }} />}
      {reopening && <ReopenDialog record={reopening} onClose={() => setReopening(null)} onDone={() => { setReopening(null); refreshHistory(); }} />}
    </div>
  );
}

/** A cash-up as it was submitted: each currency's count, and who approved or reopened it. */
function CashUpDetails({ record: s, baseSymbol, format, onClose }: { record: ShiftEndRecord; baseSymbol: string; format: (n: number) => string; onClose: () => void }) {
  const lines = s.currency_counts?.length ? s.currency_counts : null;
  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 p-4">
      <div className="bg-white rounded-lg w-full max-w-2xl shadow-2xl max-h-[92vh] flex flex-col" role="dialog" aria-modal="true" aria-labelledby="cashup-details-title">
        <div className="flex items-center justify-between px-6 py-4 border-b">
          <div>
            <h2 id="cashup-details-title" className="text-lg font-bold text-gray-900">Cash-up — {s.user?.name ?? 'Cashier'}</h2>
            <p className="text-xs text-gray-500">
              {s.shift_start ? `${new Date(s.shift_start).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })} to ` : ''}{new Date(s.shift_end).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}
            </p>
          </div>
          <button type="button" onClick={onClose} aria-label="Close"><X size={20} className="text-gray-400" /></button>
        </div>
        <div className="px-6 py-4 space-y-4 overflow-y-auto text-sm">
          {lines ? (
            <CurrencyCount lines={lines} readOnly baseSymbol={baseSymbol} />
          ) : (
            <div className="grid grid-cols-3 gap-3">
              {([['Expected', format(Number(s.expected_cash))], ['Declared', format(Number(s.declared_cash))], ['Variance', format(Number(s.variance))]] as [string, string][]).map(([k, v]) => (
                <div key={k} className="bg-gray-50 border border-gray-200 rounded-lg px-3 py-2"><p className="text-xs text-gray-500">{k}</p><p className="font-bold">{v}</p></div>
              ))}
              <p className="col-span-3 text-xs text-gray-400">Counted before cash was counted per currency — one total in USD.</p>
            </div>
          )}
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-gray-700">
            <dt className="text-gray-500">Status</dt><dd className="capitalize">{s.status}</dd>
            {personName(s.opened_by) && <><dt className="text-gray-500">Opened by</dt><dd>{personName(s.opened_by)} (manager's password)</dd></>}
            {s.approved_at && <><dt className="text-gray-500">{s.status === 'rejected' ? 'Rejected' : 'Approved'}</dt><dd>{personName(s.approved_by) ?? '—'}, {new Date(s.approved_at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}</dd></>}
            {s.reopened_at && <><dt className="text-gray-500">Reopened</dt><dd>{personName(s.reopened_by) ?? '—'}, {new Date(s.reopened_at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })} — “{s.reopen_reason}”</dd></>}
            {s.notes && <><dt className="text-gray-500">Notes</dt><dd>{s.notes}</dd></>}
          </dl>
        </div>
      </div>
    </div>
  );
}

/** Correct a pending cash-up's count, currency by currency (one total for a cash-up from before currencies were counted). */
function CorrectCountDialog({ record, baseSymbol, onClose, onSaved }: { record: ShiftEndRecord; baseSymbol: string; onClose: () => void; onSaved: () => void }) {
  const kept = record.currency_counts?.length ? record.currency_counts : null;
  const [counts, setCounts] = useState<Counts>(() => Object.fromEntries((kept ?? []).map((l) => [l.code, l.counted == null ? '' : String(l.counted)])));
  const [declared, setDeclared] = useState(String(Number(record.declared_cash ?? 0)));
  const [notes, setNotes] = useState(record.notes ?? '');
  const lines = kept ? withCounts(kept, counts) : [];

  const save = useMutation({
    mutationFn: () => api.put(`/shift-end/${record.id}`, kept ? { counts: countsPayload(lines, counts), notes } : { declared_cash: Number(declared) || 0, notes }),
    onSuccess: () => { toast.success('Cash-up updated'); onSaved(); },
    onError: (e) => toast.error(errorText(e, 'Failed to update')),
  });

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 p-4">
      <div className="bg-white rounded-lg w-full max-w-2xl shadow-2xl max-h-[92vh] flex flex-col" role="dialog" aria-modal="true" aria-labelledby="correct-count-title">
        <div className="flex items-center justify-between px-6 py-4 border-b">
          <h2 id="correct-count-title" className="text-lg font-bold text-gray-900">Correct the count — {record.user?.name ?? 'Cashier'}</h2>
          <button type="button" onClick={onClose} aria-label="Close"><X size={20} className="text-gray-400" /></button>
        </div>
        <div className="px-6 py-4 space-y-4 overflow-y-auto">
          {kept ? (
            <CurrencyCount lines={lines} counts={counts} onCountsChange={setCounts} baseSymbol={baseSymbol} />
          ) : (
            <label className="block text-sm">
              <span className="font-medium text-gray-700">Cash counted (USD)</span>
              <input type="number" min="0" step="0.01" value={declared} onChange={(e) => setDeclared(e.target.value)} className="mt-1 w-40 border border-gray-300 rounded-md px-2 py-1.5 text-right" />
            </label>
          )}
          <label className="block text-sm">
            <span className="font-medium text-gray-700">Notes</span>
            <textarea value={notes} onChange={(e) => setNotes(e.target.value)} rows={2} className="mt-1 w-full border border-gray-300 rounded-md px-3 py-2 text-sm resize-none" />
          </label>
        </div>
        <div className="flex gap-3 px-6 py-4 border-t">
          <button type="button" onClick={onClose} className="flex-1 border border-gray-300 text-gray-700 py-2.5 rounded-md text-sm font-medium hover:bg-gray-50">Cancel</button>
          <button type="button" onClick={() => { if (window.confirm('Save the corrected count?')) save.mutate(); }} disabled={save.isPending} className="flex-1 bg-blue-600 hover:bg-blue-700 text-white font-semibold py-2.5 rounded-md text-sm flex items-center justify-center gap-2 disabled:opacity-60">
            {save.isPending && <Loader2 size={14} className="animate-spin" />} Save
          </button>
        </div>
      </div>
    </div>
  );
}

/** Reopen an approved or rejected cash-up so it can be corrected — the reason is kept on the record. */
function ReopenDialog({ record, onClose, onDone }: { record: ShiftEndRecord; onClose: () => void; onDone: () => void }) {
  const [reason, setReason] = useState('');
  const reopen = useMutation({
    mutationFn: () => api.patch(`/shift-end/${record.id}/reopen`, { reason: reason.trim() }),
    onSuccess: () => { toast.success('Cash-up reopened — it can be corrected and approved again'); onDone(); },
    onError: (e) => toast.error(errorText(e, 'Could not reopen the cash-up')),
  });

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 p-4">
      <div className="bg-white rounded-lg w-full max-w-md shadow-2xl" role="dialog" aria-modal="true" aria-labelledby="reopen-title">
        <div className="flex items-center justify-between px-6 py-4 border-b">
          <h2 id="reopen-title" className="text-lg font-bold text-gray-900">Reopen this cash-up?</h2>
          <button type="button" onClick={onClose} aria-label="Close"><X size={20} className="text-gray-400" /></button>
        </div>
        <form onSubmit={(e) => { e.preventDefault(); if (reason.trim()) reopen.mutate(); }} className="px-6 py-4 space-y-4">
          <p className="text-sm text-gray-600">
            {record.user?.name ?? 'This cashier'}'s {record.status} cash-up goes back to pending so its count can be corrected, then approved again. Who reopened it and why stay on the record.
          </p>
          <label className="block text-sm">
            <span className="font-medium text-gray-700">Reason</span>
            <textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={2} required autoFocus maxLength={1000} placeholder="e.g. R50 found in the safe after the count" className="mt-1 w-full border border-gray-300 rounded-md px-3 py-2 text-sm resize-none" />
          </label>
          <div className="flex gap-3">
            <button type="button" onClick={onClose} className="flex-1 border border-gray-300 text-gray-700 py-2.5 rounded-md text-sm font-medium hover:bg-gray-50">Cancel</button>
            <button type="submit" disabled={!reason.trim() || reopen.isPending} className="flex-1 bg-amber-500 hover:bg-amber-600 text-gray-900 font-semibold py-2.5 rounded-md text-sm flex items-center justify-center gap-2 disabled:opacity-60">
              {reopen.isPending && <Loader2 size={14} className="animate-spin" />} Reopen
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
