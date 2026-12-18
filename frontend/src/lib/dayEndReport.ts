import * as XLSX from 'xlsx';
import api from './axios';
import type { CurrencyLine, ExchangeRow, PaymentByCurrency } from './cashByCurrency';
import type { VatFigures } from '../components/reports/VatTotals';

/**
 * A branch's day as GET /end-of-day/report returns it (the summary has the
 * same figures without the lines). Amounts are in the base currency (USD).
 * A closed day is reported as it was closed: the sales and refunds up to the
 * close; anything after is in after_close.
 */
export interface DayEndReport {
  date: string;
  branch?: { id: number; name: string } | null;
  closed: {
    id: number;
    closed_at: string | null;
    closed_by: string | null;
    opening_cash: number;
    actual_cash: number;
    /** As worked out when the day was closed. */
    expected_cash: number;
    difference: number;
    notes: string | null;
  } | null;
  total_sales: number;
  total_transactions: number;
  cash_sales: number;
  card_sales: number;
  mobile_money_sales: number;
  points_sales: number;
  other_sales: number;
  payment_breakdown: { method: string; label: string; amount: number; payments: number }[];
  total_refunds: number;
  refunds_in_cash: number;
  refunds_as_points: number;
  /** The VAT inside the day's sales, less the VAT in what was refunded. Missing from an older server. */
  vat?: VatFigures;
  expected_cash: number;
  /** The count added up in USD (a closed day's, else what was passed in); null when not counted. */
  counted_cash?: number | null;
  /** Each currency's cash: taken, refunded, exchanged, expected, counted and the difference, in that currency. */
  cash_by_currency: CurrencyLine[];
  /** Takings by method and currency, each in the money it was taken in. */
  payments_by_currency: PaymentByCurrency[];
  /** Cash changed between currencies that day — not sales. */
  exchanges: ExchangeRow[];
  /** Sales from a till that didn't record its currency (an older app), counted as USD. */
  unrecorded_currency_sales?: number;
  total_expenses: number;
  total_salaries: number;
  total_rent_paid: number;
  total_deductions: number;
  net_revenue: number;
  cashier_breakdown: { cashier: string; username?: string | null; transactions: number; revenue: number }[];
  shift_ends: {
    user?: { name?: string; username?: string } | null;
    shift_start?: string | null;
    shift_end?: string | null;
    declared_cash: number | string;
    expected_cash: number | string;
    variance: number | string;
    status: string;
  }[];
  after_close: { transactions: number; total: number; refunds: number; refunds_amount: number } | null;
  sales?: {
    reference: string | null;
    order_number: number | null;
    time: string | null;
    cashier: string | null;
    discount: number;
    tax: number;
    total: number;
    change: number;
    payments: { method: string; label: string; amount: number }[];
  }[];
  /** Each product sold: pieces counted and kg weighed apart (pieces/kg from 2026-12-18 servers). */
  items?: { name: string; sku: string | null; quantity: number; pieces?: number; kg?: number; total: number }[];
  refunds?: { reference: string | null; sale_reference: string | null; time: string | null; refunded_by: string | null; reason: string | null; amount: number; as_points: number; in_cash: number }[];
  expenses?: { reference: string | null; description: string; category: string | null; payment_method: string | null; amount: number }[];
}

/** The day's full report, for a download. */
export async function fetchDayEndReport(date: string, branchId?: number | string | null): Promise<DayEndReport> {
  const res = await api.get('/end-of-day/report', { params: { date, ...(branchId ? { branch_id: Number(branchId) } : {}) } });
  return res.data?.data as DayEndReport;
}

/** The day's sales less what was refunded. */
export const salesAfterRefunds = (r: { total_sales: number | string; total_refunds: number | string }) => Number(r.total_sales ?? 0) - Number(r.total_refunds ?? 0);

export interface CashCount {
  opening?: number;
  actual?: number;
  expected: number;
  /** Counted less expected — only once there's a count. */
  variance?: number;
  /** Set when the day's expected cash has changed since it was closed (e.g. a sale reached the server late). */
  expectedWhenClosed?: number;
  varianceWhenClosed?: number;
  notes?: string;
}

/**
 * The cash count for a download: a closed day's as it was saved; a day not
 * closed yet, whatever has been typed into the form so far (left out, not 0,
 * when nothing has).
 */
export function cashCount(report: DayEndReport, typed: { opening?: number; actual?: number; notes?: string }): CashCount {
  const closed = report.closed;
  const actual = closed ? Number(closed.actual_cash) : typed.actual;
  const expected = Number(report.expected_cash);
  const changed = closed != null && Math.abs(Number(closed.expected_cash) - expected) > 0.000001;

  return {
    opening: closed ? Number(closed.opening_cash) : typed.opening,
    actual,
    expected,
    variance: actual != null ? actual - expected : undefined,
    expectedWhenClosed: changed ? Number(closed!.expected_cash) : undefined,
    varianceWhenClosed: changed ? Number(closed!.difference) : undefined,
    notes: closed ? (closed.notes ?? undefined) : typed.notes,
  };
}

/** "Closed by Rudo at 18:04" or "Not closed yet". */
export function dayStatus(report: DayEndReport): string {
  const c = report.closed;
  if (!c) return 'Not closed yet — the figures so far';
  const at = c.closed_at ? new Date(c.closed_at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '';
  return `Closed${c.closed_by ? ` by ${c.closed_by}` : ''}${at ? ` on ${at}` : ''}`;
}

const time = (iso?: string | null) => (iso ? new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '');
const dateTime = (iso?: string | null) => (iso ? new Date(iso).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' }) : '');

/** A cell: text, a plain number (a count), or an amount shown with 2 decimals and thousands separators. */
type Cell = string | number | null | { money: number };

function buildSheet(rows: Cell[][], widths: number[]): XLSX.WorkSheet {
  const ws = XLSX.utils.aoa_to_sheet(rows.map((r) => r.map((c) => (c !== null && typeof c === 'object' ? c.money : c))));
  rows.forEach((r, ri) => r.forEach((c, ci) => {
    if (c !== null && typeof c === 'object') {
      const cell = ws[XLSX.utils.encode_cell({ r: ri, c: ci })];
      if (cell) cell.z = '#,##0.00';
    }
  }));
  ws['!cols'] = widths.map((wch) => ({ wch }));
  return ws;
}

/**
 * Downloads the day as an Excel workbook: a summary sheet, then the lines
 * behind it — cashiers, cash-ups, every sale (one column per payment method),
 * what sold, refunds and expenses. Each sheet's totals add up to the summary.
 * Amounts are in the currency chosen in the app, at its rate.
 */
export function downloadDayEndExcel(opts: {
  report: DayEndReport;
  companyName: string;
  currencyCode: string;
  rate: number;
  cash: CashCount;
}) {
  const { report: r, companyName, currencyCode, rate, cash } = opts;
  const money = (usd: number | string | null | undefined): Cell => ({ money: Math.round(Number(usd ?? 0) * rate * 100) / 100 });
  const optionalMoney = (usd?: number): Cell => (usd == null ? '' : money(usd));
  const branch = r.branch?.name ?? '';
  const wb = XLSX.utils.book_new();

  // Summary
  const paidBy = r.payment_breakdown ?? [];
  const summary: Cell[][] = [
    [companyName],
    [`Day End report${branch ? ` — ${branch}` : ''}`],
    ['Date', r.date],
    ['Status', dayStatus(r)],
    ['Amounts in', currencyCode],
    ['Downloaded', new Date().toLocaleString()],
    [],
    ['SALES'],
    ['Sales', money(r.total_sales)],
    ['Less: refunds', money(r.total_refunds)],
    ['Sales after refunds', money(salesAfterRefunds(r))],
    ['Transactions', r.total_transactions],
    ...(r.vat ? [
      [] as Cell[],
      ['VAT (inside the sales above)'] as Cell[],
      ['VAT on sales', money(r.vat.sales)] as Cell[],
      ['Less: VAT on refunds', money(r.vat.refunds)] as Cell[],
      ['VAT total', money(r.vat.total)] as Cell[],
      ['Sales before VAT', money(r.vat.net_sales)] as Cell[],
    ] : []),
    [],
    ['PAID BY'],
    ...(paidBy.length ? paidBy.map((p): Cell[] => [p.label, money(p.amount)]) : [['No sales']]),
    ['Total', money(paidBy.reduce((s, p) => s + Number(p.amount), 0))],
    [],
    ['CASH IN THE DRAWER'],
    ['Cash taken', money(r.cash_sales)],
    ['Less: refunds paid out in cash', money(r.refunds_in_cash)],
    ...(Number(r.refunds_as_points) > 0 ? [['Refunds given back as loyalty points (not cash)', money(r.refunds_as_points)] as Cell[]] : []),
    ['Expected cash', money(cash.expected)],
    ['Cash counted', optionalMoney(cash.actual)],
    ['Variance (counted less expected)', optionalMoney(cash.variance)],
    ...(cash.expectedWhenClosed != null ? [
      ['Expected cash when the day was closed', money(cash.expectedWhenClosed)] as Cell[],
      ['Variance when the day was closed', optionalMoney(cash.varianceWhenClosed)] as Cell[],
    ] : []),
    ['Opening cash for the next day', optionalMoney(cash.opening)],
    [],
    ['DEDUCTIONS'],
    ['Expenses', money(r.total_expenses)],
    ['Salaries paid', money(r.total_salaries)],
    ['Rent paid', money(r.total_rent_paid)],
    ['Net revenue (sales after refunds, less deductions)', money(r.net_revenue)],
    ...(r.after_close ? [
      [] as Cell[],
      ['AFTER THE DAY WAS CLOSED (not in the figures above)'] as Cell[],
      ['Sales made after closing', money(r.after_close.total)] as Cell[],
      ['Number of those sales', r.after_close.transactions] as Cell[],
      ...(r.after_close.refunds > 0 ? [['Refunds after closing', money(r.after_close.refunds_amount)] as Cell[]] : []),
    ] : []),
    ...(cash.notes ? [[] as Cell[], ['Notes', cash.notes] as Cell[]] : []),
  ];
  XLSX.utils.book_append_sheet(wb, buildSheet(summary, [50, 24]), 'Summary');

  // Cash by currency — each in its own money, then in USD at the rate used.
  const lines = r.cash_by_currency ?? [];
  if (lines.length > 0) {
    const own = (n: number | null | undefined): Cell => (n == null ? '' : { money: Number(n) });
    const usd = (n: number | null | undefined): Cell => (n == null ? '' : { money: Math.round(Number(n) * 100) / 100 });
    XLSX.utils.book_append_sheet(wb, buildSheet([
      ['Currency', 'Rate (per USD)', 'Cash taken', 'Refunded', 'Exchanged in', 'Exchanged out', 'Paid out (expenses)', 'Expected', 'Counted', 'Difference', 'Expected (USD)', 'Counted (USD)', 'Difference (USD)'],
      ...lines.map((l): Cell[] => [l.code, Number(l.rate), own(l.cash_in), own(l.refunds_out), own(l.exchanged_in), own(l.exchanged_out), own(l.paid_out ?? 0), own(l.expected), own(l.counted), own(l.variance), usd(l.expected_base), usd(l.counted_base), usd(l.variance_base)]),
      ['All together (USD)', '', '', '', '', '', '', '', '', '',
        usd(lines.reduce((s, l) => s + Number(l.expected_base), 0)),
        lines.some((l) => l.counted != null) ? usd(lines.reduce((s, l) => s + Number(l.counted_base ?? 0), 0)) : '',
        lines.some((l) => l.counted != null) ? usd(lines.reduce((s, l) => s + Number(l.variance_base ?? 0), 0)) : ''],
      [],
      ['Each currency is checked in its own money; the USD columns add them up at the rate shown.'],
    ], [20, 14, 13, 12, 13, 13, 16, 13, 13, 13, 15, 15, 16]), 'Cash by currency');
  }

  const takings = r.payments_by_currency ?? [];
  if (takings.length > 0) {
    XLSX.utils.book_append_sheet(wb, buildSheet([
      ['Paid by', 'Currency', 'Amount (in that currency)', 'USD as recorded', 'Payments'],
      ...takings.map((p): Cell[] => [p.label, p.currency ?? 'Points', p.currency ? { money: Number(p.amount) } : '', { money: Math.round(Number(p.base) * 100) / 100 }, p.payments]),
      ['Total', '', '', { money: Math.round(takings.reduce((s, p) => s + Number(p.base), 0) * 100) / 100 }, takings.reduce((s, p) => s + p.payments, 0)],
    ], [18, 11, 24, 17, 11]), 'Takings by currency');
  }

  const exchanges = r.exchanges ?? [];
  if (exchanges.length > 0) {
    XLSX.utils.book_append_sheet(wb, buildSheet([
      ['Time', 'Reference', 'Handed in', 'Currency', 'Given out', 'Currency', 'Rate (per USD)', 'Drawer', 'By', 'Note'],
      ...exchanges.map((e): Cell[] => [time(e.time), e.reference, { money: Number(e.from_amount) }, e.from_currency, { money: Number(e.to_amount) }, e.to_currency, Number(e.rate), e.cashier ?? 'Branch safe', e.by ?? '', e.notes ?? '']),
      [],
      ['Exchanges move cash between currencies; they are not sales.'],
    ], [8, 16, 13, 10, 13, 10, 14, 18, 18, 28]), 'Exchanges');
  }

  // Cashiers
  const cashiers = r.cashier_breakdown ?? [];
  XLSX.utils.book_append_sheet(wb, buildSheet([
    ['Cashier', 'Transactions', 'Sales'],
    ...cashiers.map((c): Cell[] => [c.cashier ?? c.username ?? '—', c.transactions, money(c.revenue)]),
    ['Total', cashiers.reduce((s, c) => s + Number(c.transactions), 0), money(cashiers.reduce((s, c) => s + Number(c.revenue), 0))],
  ], [28, 14, 16]), 'Cashiers');

  // Cash-ups
  if ((r.shift_ends ?? []).length > 0) {
    XLSX.utils.book_append_sheet(wb, buildSheet([
      ['Cashier', 'Shift started', 'Shift ended', 'Expected cash', 'Declared cash', 'Variance', 'Status'],
      ...r.shift_ends.map((s): Cell[] => [s.user?.name ?? s.user?.username ?? '—', dateTime(s.shift_start), dateTime(s.shift_end), money(s.expected_cash), money(s.declared_cash), money(s.variance), s.status]),
    ], [24, 18, 18, 15, 15, 13, 11]), 'Cash-ups');
  }

  // Sales — one column per payment method, so each adds up to the summary.
  const methods = paidBy.map((p) => p.method);
  const labels = Object.fromEntries(paidBy.map((p) => [p.method, p.label]));
  const sales = r.sales ?? [];
  const paidByMethod = (sale: NonNullable<DayEndReport['sales']>[number]) => {
    let change = Number(sale.change ?? 0);
    const out: Record<string, number> = {};
    for (const p of sale.payments) {
      let amount = Number(p.amount);
      if (p.method === 'cash' && change > 0) { const kept = Math.min(change, amount); amount -= kept; change -= kept; }
      out[p.method] = (out[p.method] ?? 0) + amount;
    }
    return out;
  };
  const salePaid = sales.map(paidByMethod);
  XLSX.utils.book_append_sheet(wb, buildSheet([
    ['Time', 'Receipt', 'Order no.', 'Cashier', ...methods.map((m) => labels[m]), 'Discount', 'Tax', 'Total'],
    ...sales.map((s, i): Cell[] => [time(s.time), s.reference ?? '', s.order_number ?? '', s.cashier ?? '', ...methods.map((m) => (salePaid[i][m] ? money(salePaid[i][m]) : '')), money(s.discount), money(s.tax), money(s.total)]),
    ...(sales.length === 0 ? [['No sales'] as Cell[]] : []),
    ['Total', '', '', '', ...methods.map((m) => money(salePaid.reduce((sum, p) => sum + (p[m] ?? 0), 0))),
      money(sales.reduce((sum, s) => sum + Number(s.discount), 0)), money(sales.reduce((sum, s) => sum + Number(s.tax), 0)), money(sales.reduce((sum, s) => sum + Number(s.total), 0))],
  ], [8, 18, 9, 18, ...methods.map(() => 14), 11, 10, 13]), 'Sales');

  // What sold
  const items = r.items ?? [];
  XLSX.utils.book_append_sheet(wb, buildSheet([
    ['Item', 'SKU', 'Pieces', 'Weight (kg)', 'Sold for'],
    ...items.map((it): Cell[] => [it.name, it.sku ?? '', Number(it.pieces ?? it.quantity) || '', Number(it.kg ?? 0) || '', money(it.total)]),
    ['Total', '', '', '', money(items.reduce((s, it) => s + Number(it.total), 0))],
    [],
    ['Line totals, before any discount given on a whole sale. Weighed items are in kg, apart from items counted by the piece.'],
  ], [36, 16, 10, 12, 14]), 'Items sold');

  // Refunds
  const refunds = r.refunds ?? [];
  if (refunds.length > 0) {
    XLSX.utils.book_append_sheet(wb, buildSheet([
      ['Time', 'Refund', 'Sale', 'Refunded by', 'Reason', 'Amount', 'Back as points', 'Paid in cash'],
      ...refunds.map((f): Cell[] => [time(f.time), f.reference ?? '', f.sale_reference ?? '', f.refunded_by ?? '', f.reason ?? '', money(f.amount), money(f.as_points), money(f.in_cash)]),
      ['Total', '', '', '', '', money(refunds.reduce((s, f) => s + Number(f.amount), 0)), money(refunds.reduce((s, f) => s + Number(f.as_points), 0)), money(refunds.reduce((s, f) => s + Number(f.in_cash), 0))],
    ], [8, 18, 18, 18, 28, 13, 15, 13]), 'Refunds');
  }

  // Expenses
  const expenses = r.expenses ?? [];
  if (expenses.length > 0) {
    XLSX.utils.book_append_sheet(wb, buildSheet([
      ['Reference', 'Description', 'Category', 'Paid by', 'Amount'],
      ...expenses.map((e): Cell[] => [e.reference ?? '', e.description, e.category ?? '', (e.payment_method ?? '').replace(/_/g, ' '), money(e.amount)]),
      ['Total', '', '', '', money(expenses.reduce((s, e) => s + Number(e.amount), 0))],
    ], [20, 34, 18, 14, 13]), 'Expenses');
  }

  const slug = branch ? `${branch.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-` : '';
  XLSX.writeFile(wb, `day-end-${slug}${r.date}.xlsx`);
}
