/**
 * Cash counted per currency — the shapes the cash-up and Day End endpoints
 * return, and the sums the count forms do as figures are typed. Each
 * currency's amounts are in that currency; the *_base ones are in the base
 * currency (USD) at the line's rate (units per 1 USD).
 */

export interface CurrencyLine {
  code: string;
  symbol: string;
  rate: number;
  cash_in: number;
  refunds_out: number;
  exchanged_out: number;
  exchanged_in: number;
  /** Expenses paid out of the drawer, in this currency. */
  paid_out?: number;
  expected: number;
  counted: number | null;
  variance: number | null;
  expected_base: number;
  counted_base: number | null;
  variance_base: number | null;
}

export interface PaymentByCurrency {
  method: string;
  label: string;
  /** null for loyalty points, which have no currency. */
  currency: string | null;
  /** In that currency. */
  amount: number;
  /** In USD, as recorded. */
  base: number;
  payments: number;
}

export interface ExchangeRow {
  id: number;
  reference: string;
  time: string | null;
  from_currency: string;
  from_amount: number;
  to_currency: string;
  to_amount: number;
  rate: number;
  by: string | null;
  cashier: string | null;
  notes: string | null;
}

/** What has been typed into the count, per currency code. */
export type Counts = Record<string, string>;

export const round2 = (n: number) => Math.round(n * 100) / 100;

/** An amount in a given currency: "R1,850.00", "-$2.50". */
export function inCurrency(symbol: string, amount: number): string {
  const n = round2(Number(amount) || 0);
  const sign = n < 0 ? '-' : '';
  return `${sign}${symbol}${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** The lines with what has been typed so far: counted and variance per currency, and in USD. */
export function withCounts(lines: CurrencyLine[], counts: Counts): CurrencyLine[] {
  return lines.map((l) => {
    const raw = counts[l.code];
    const counted = raw === undefined || raw === '' || Number.isNaN(Number(raw)) ? null : round2(Number(raw));
    return {
      ...l,
      counted,
      variance: counted == null ? null : round2(counted - l.expected),
      counted_base: counted == null ? null : counted / l.rate,
      variance_base: counted == null ? null : (counted - l.expected) / l.rate,
    };
  });
}

/** Totals in USD; counted and variance only once something has been counted (a currency left blank counts as nothing). */
export function totals(lines: CurrencyLine[]): { expected: number; counted: number | null; variance: number | null } {
  const expected = lines.reduce((s, l) => s + l.expected / l.rate, 0);
  if (!lines.some((l) => l.counted != null)) return { expected, counted: null, variance: null };
  const counted = lines.reduce((s, l) => s + (l.counted ?? 0) / l.rate, 0);
  return { expected, counted, variance: counted - expected };
}

/** The counts to send: every currency on the form, a blank one as 0. */
export function countsPayload(lines: CurrencyLine[], counts: Counts): Record<string, number> {
  return Object.fromEntries(lines.map((l) => [l.code, Number(counts[l.code] || 0) || 0]));
}

/** "1 USD = 18.50 ZAR · 26.80 ZWG" */
export function ratesNote(lines: CurrencyLine[], base = 'USD'): string {
  const others = lines.filter((l) => l.code !== base);
  if (others.length === 0) return '';
  return `1 ${base} = ` + others.map((l) => `${Number(l.rate).toLocaleString('en-US', { maximumFractionDigits: 6 })} ${l.code}`).join(' · ');
}
