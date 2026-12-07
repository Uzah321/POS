/**
 * The loyalty programme on the till. The rules live in the settings table
 * (Settings > Loyalty, `loyalty_*` keys); the server decides every number that
 * matters — this only shows them, and prices points the same way it does so
 * the payments the till sends add up.
 */

export interface LoyaltyQuote {
  enabled: boolean;
  programme_name: string;
  member: boolean;
  balance: number;
  balance_value: number;
  point_value: number;
  branch_eligible: boolean;
  can_redeem: boolean;
  min_redeem_points: number;
  max_redeem_points: number;
  max_redeem_value: number;
  message: string | null;
  /** Points are redeemed only with the member's card scanned (Settings > Loyalty). */
  card_required: boolean;
  has_card: boolean;
  /** The card the till sent is this member's. */
  card_ok: boolean;
  customer: { id: number; name: string; phone?: string | null; email?: string | null };
}

/** The receipt's loyalty block, from the sale's reply (SaleController: `loyalty`). */
export interface SaleLoyalty {
  programme_name: string;
  member: boolean;
  earned: number;
  redeemed: number;
  balance: number;
}

const on = (v: unknown) => v === true || v === 'true';

/** A loyalty card number as the server keeps it: capitals, no spaces or dashes. */
export const cleanCard = (s: string): string => s.replace(/[\s-]+/g, '').toUpperCase();

/** Whether a scanned or typed code could be a loyalty card: 4 to 40 letters and digits, with a digit. */
export const looksLikeCard = (s: string): boolean => /^[A-Z0-9]{4,40}$/.test(cleanCard(s)) && /\d/.test(s);

export function loyaltyEnabled(settings: Record<string, unknown> | null | undefined): boolean {
  return on(settings?.loyalty_enabled);
}

/** What these points take off a sale, in the base currency — rounded to the cent as the server does. */
export function pointsValue(points: number, pointValue: number): number {
  if (!(points > 0) || !(pointValue > 0)) return 0;
  return Math.round(Math.round(points * pointValue * 100 * 10000) / 10000) / 100;
}

/** A short unique key, so the same button press arriving twice is applied once. */
export function requestKey(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export const LOYALTY_SOURCE_LABEL: Record<string, string> = {
  sale: 'Earned',
  redemption: 'Redeemed',
  sale_reversal: 'Taken back',
  redemption_return: 'Returned',
  manual: 'Adjusted',
  welcome: 'Welcome bonus',
  birthday: 'Birthday bonus',
  expiry: 'Expired',
  legacy: 'Earlier',
};

export const LOYALTY_CHANNEL_LABEL: Record<string, string> = {
  whatsapp: 'WhatsApp',
  email: 'Email',
};

export const LOYALTY_EVENT_LABEL: Record<string, string> = {
  earned: 'Points earned',
  redeemed: 'Points redeemed',
  milestone: 'Milestone reached',
  expiry_warning: 'Expiry warning',
  welcome: 'Welcome',
  birthday: 'Birthday',
};

/**
 * Whether a sale is paid partly with points. Such a sale is never queued to
 * send later: only the server can check the points are there, so with no
 * connection it fails at once and the cashier takes another payment.
 */
export function paidWithPoints(payload: unknown): boolean {
  const payments = (payload as { payments?: Array<{ method?: string }> } | null)?.payments;
  return Array.isArray(payments) && payments.some((p) => p?.method === 'loyalty_points');
}
