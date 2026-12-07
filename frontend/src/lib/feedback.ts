/**
 * "Scan to rate us" (Settings > Customer Feedback): a QR code at the bottom of
 * each receipt opens the shop's rating page, /rate on its Core site. A
 * receipt's link carries its sale reference and the short code the server
 * made from it (the sale's feedback_token), so the rating is tied to that
 * receipt, once. See backend App\Support\Feedback.
 */
import QRCode from 'qrcode';

export const FEEDBACK_HEADING = 'How was your shopping experience?';
export const FEEDBACK_CTA = 'Scan to rate us.';
export const FEEDBACK_ACCENT = '#dc2626';
export const FEEDBACK_MAX_PRODUCTS = 8;

/** Colours offered for the rating page (any other can be picked too). */
export const FEEDBACK_ACCENTS = [
  { name: 'Red', value: '#dc2626' },
  { name: 'Orange', value: '#ea580c' },
  { name: 'Green', value: '#16a34a' },
  { name: 'Blue', value: '#2563eb' },
  { name: 'Purple', value: '#7c3aed' },
  { name: 'Charcoal', value: '#1f2937' },
];

type Settings = Record<string, unknown> | null | undefined;

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

export const feedbackOn = (settings: Settings): boolean => {
  const v = settings?.feedback_enabled;
  return v === true || v === 'true';
};

/** The site customers reach: the API's own site when it's set apart (dev), else this page's. */
export function publicSiteOrigin(): string {
  const configured = String(import.meta.env.VITE_API_URL || '').trim();
  if (/^https?:\/\//i.test(configured)) {
    try { return new URL(configured).origin; } catch { /* fall through */ }
  }
  return typeof window !== 'undefined' ? window.location.origin : '';
}

/** Whether a site address is only reachable inside the shop (a till's own server). */
export function isLocalSite(origin: string): boolean {
  try {
    const host = new URL(origin).hostname;
    return host === 'localhost' || host.endsWith('.local') || /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host);
  } catch {
    return true;
  }
}

/** Where the rating page is: Settings' page address, or this Core site. */
export function feedbackSite(settings: Settings): string {
  return (text(settings?.feedback_site) || publicSiteOrigin()).replace(/\/+$/, '');
}

/** The rating page's link — for a receipt, with its reference and code. */
export function feedbackLink(settings: Settings, sale?: { reference?: unknown; feedback_token?: unknown } | null): string {
  const base = `${feedbackSite(settings)}/rate`;
  const ref = text(sale?.reference);
  const token = text(sale?.feedback_token);
  return ref && token ? `${base}/${encodeURIComponent(ref)}/${encodeURIComponent(token)}` : base;
}

/** What the bottom of a receipt prints when Customer Feedback is on. */
export interface ReceiptRate {
  url: string;
  heading: string;
  cta: string;
}

export function receiptRate(settings: Settings, sale?: { reference?: unknown; feedback_token?: unknown } | null): ReceiptRate | undefined {
  if (!feedbackOn(settings)) return undefined;
  return {
    url: feedbackLink(settings, sale),
    heading: text(settings?.feedback_heading) || FEEDBACK_HEADING,
    cta: text(settings?.feedback_cta) || FEEDBACK_CTA,
  };
}

/** The products picked for the page (feedback_products, a JSON list of ids). */
export function chosenProductIds(settings: Settings): number[] {
  try {
    const ids = JSON.parse(text(settings?.feedback_products) || '[]');
    return Array.isArray(ids) ? ids.map(Number).filter((n) => Number.isInteger(n) && n > 0) : [];
  } catch {
    return [];
  }
}

/**
 * A QR code as SVG markup, drawn at once (a receipt never waits on an
 * image): black squares on white, one unit per module, with a margin of
 * `margin` modules. Throws if the text won't fit in a QR code.
 */
export function qrSvg(value: string, margin = 0): string {
  const { modules } = QRCode.create(value, { errorCorrectionLevel: 'M' });
  const n = modules.size;
  const size = n + 2 * margin;
  let d = '';
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (!modules.get(r, c)) continue;
      let run = 1;
      while (c + run < n && modules.get(r, c + run)) run++;
      d += `M${c + margin} ${r + margin}h${run}v1h-${run}z`;
      c += run - 1;
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges"><rect width="${size}" height="${size}" fill="#fff"/><path d="${d}" fill="#000"/></svg>`;
}
