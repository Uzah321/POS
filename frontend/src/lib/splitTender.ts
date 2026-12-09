import { BASE_CURRENCY, type Currency } from '../stores/currencyStore';

/**
 * A sale paid in parts (Cashier Register → Split): each part its own way
 * (cash, card, mobile) and in its own currency — $10 in US dollars and the
 * rest in ZiG, say. Amounts are typed in the part's own currency; the sale
 * and its payments are kept in USD, each payment saying the currency it was
 * taken in, so every cash-up counts each currency's cash on its own.
 */

export type SplitMethod = 'cash' | 'card' | 'mobile_money';

export const SPLIT_METHODS: Array<{ value: SplitMethod; label: string }> = [
  { value: 'cash', label: 'Cash' },
  { value: 'card', label: 'Card' },
  { value: 'mobile_money', label: 'Mobile' },
];

export interface SplitPart {
  id: number;
  method: SplitMethod;
  /** The currency this part is paid in. */
  code: string;
  /** As typed, in that currency. */
  amount: string;
}

/** A part of the sale as the server records it: the amount in USD and the currency it was taken in. */
export interface SplitPayment {
  method: SplitMethod;
  amount: number;
  currency_code: string;
  exchange_rate: number;
}

export interface SplitSummary {
  /** Still to pay, in USD (0 once the parts cover the bill). */
  leftUsd: number;
  /** The parts cover the bill. */
  covered: boolean;
  /** The currency the change is given in, and the change in it (to the cent). */
  changeCode: string | null;
  change: number;
  /** Why the sale can't go through yet, or null when it can. */
  problem: string | null;
  /** What the sale records: the parts less the change, adding up to what's due. */
  payments: SplitPayment[];
}

/** The currencies a part can be paid in: the shop's active ones, and the till's own even if it has since been switched off. */
export function splitCurrencies(all: Currency[], till: Currency | null | undefined): Currency[] {
  const active = all.filter((c) => c.is_active !== false);
  return till && !active.some((c) => c.code === till.code) ? [till, ...active] : active;
}

/** Units of a currency per 1 USD. */
export function rateOf(currencies: Currency[], code: string): number {
  if (code === BASE_CURRENCY) return 1;
  const rate = Number(currencies.find((c) => c.code === code)?.exchange_rate);
  return rate > 0 ? rate : 1;
}

export function symbolOf(currencies: Currency[], code: string): string {
  return currencies.find((c) => c.code === code)?.symbol ?? (code === BASE_CURRENCY ? '$' : `${code} `);
}

export const amountOf = (part: SplitPart): number => {
  const n = parseFloat(part.amount);
  return Number.isFinite(n) && n > 0 ? n : 0;
};

const round2 = (n: number) => Math.round(n * 100) / 100;
const round6 = (n: number) => Math.round(n * 1e6) / 1e6;

/** The amount, in the part's currency, that would settle the bill with this part. */
export function exactFor(part: SplitPart, parts: SplitPart[], currencies: Currency[], dueUsd: number): number {
  const others = parts.filter((p) => p.id !== part.id).reduce((s, p) => s + amountOf(p) / rateOf(currencies, p.code), 0);
  return Math.max(0, round2((dueUsd - others) * rateOf(currencies, part.code)));
}

/**
 * Where a split payment stands. A part paid in a currency counts at that
 * currency's rate; the bill is covered once what's left is under half a cent
 * of the smallest currency paid in (rounding, not money owed). Paid over
 * the bill, the change comes out of the cash in one currency — the one
 * asked for, else the last cash part's — and is taken off that cash, so the
 * drawer is expected to hold what stayed in it.
 */
export function summariseSplit(parts: SplitPart[], dueUsd: number, currencies: Currency[], askedChangeCode?: string | null): SplitSummary {
  const paying = parts.filter((p) => amountOf(p) > 0);
  const usd = (p: SplitPart, amount = amountOf(p)) => amount / rateOf(currencies, p.code);
  const paidUsd = paying.reduce((s, p) => s + usd(p), 0);
  const maxRate = Math.max(1, ...paying.map((p) => rateOf(currencies, p.code)));
  const tolerance = 0.005 / maxRate;
  const left = dueUsd - paidUsd;

  const none: SplitSummary = { leftUsd: Math.max(0, left), covered: false, changeCode: null, change: 0, problem: null, payments: [] };
  if (dueUsd <= 0) return { ...none, leftUsd: 0, covered: true };
  if (paying.length === 0) return { ...none, problem: 'Enter what the customer pays' };
  if (left > tolerance) {
    const last = paying[paying.length - 1].code;
    return { ...none, problem: `Still to pay ${symbolOf(currencies, last)}${(left * rateOf(currencies, last)).toFixed(2)}` };
  }

  // Paid over the bill: change, from cash.
  const overUsd = -left > tolerance ? -left : 0;
  const cashCodes = [...new Set(paying.filter((p) => p.method === 'cash').map((p) => p.code))];
  let changeCode: string | null = null;
  let change = 0;
  const kept = paying.map((p) => ({ part: p, amount: amountOf(p) }));
  if (overUsd > 0) {
    if (cashCodes.length === 0) {
      return { ...none, leftUsd: 0, covered: true, problem: 'Card and mobile can\'t be more than the bill — change is only given from cash' };
    }
    changeCode = askedChangeCode && cashCodes.includes(askedChangeCode) ? askedChangeCode : cashCodes[cashCodes.length - 1];
    change = round2(overUsd * rateOf(currencies, changeCode));
    const cashIn = kept.filter((k) => k.part.method === 'cash' && k.part.code === changeCode).reduce((s, k) => s + k.amount, 0);
    if (change > cashIn + 0.0001) {
      return {
        ...none, leftUsd: 0, covered: true, changeCode, change,
        problem: `Not enough ${changeCode} cash for the change — give it in ${cashCodes.length > 1 ? 'another currency' : 'the currency the customer overpaid in'}`,
      };
    }
    // The change goes back out of that currency's cash, the last part first.
    let owed = change;
    for (let i = kept.length - 1; i >= 0 && owed > 0; i--) {
      const k = kept[i];
      if (k.part.method !== 'cash' || k.part.code !== changeCode) continue;
      const take = Math.min(owed, k.amount);
      k.amount = round2(k.amount - take);
      owed = round2(owed - take);
    }
  }

  const payments: SplitPayment[] = kept
    .filter((k) => k.amount > 0)
    .map((k) => ({ method: k.part.method, amount: round6(usd(k.part, k.amount)), currency_code: k.part.code, exchange_rate: rateOf(currencies, k.part.code) }));
  // What rounding to the cent left over goes on a part in the currency with
  // the biggest unit (the fewest units to the dollar), so the payments add up
  // to exactly what's due. There it is always under half a cent, and the
  // drawer's count of every currency stays to the cent of what was taken.
  if (payments.length > 0) {
    const drift = dueUsd - payments.reduce((s, p) => s + p.amount, 0);
    const coarsest = payments.reduce((b, p, i) => (p.exchange_rate <= payments[b].exchange_rate ? i : b), 0);
    payments[coarsest].amount = round6(Math.max(0, payments[coarsest].amount + drift));
  }

  return { leftUsd: 0, covered: true, changeCode, change, problem: null, payments };
}
