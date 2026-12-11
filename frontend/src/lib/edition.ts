import { useSyncExternalStore } from 'react';

/**
 * Which version this site runs:
 *  - Core: everything;
 *  - Nexa: the lighter one — selling, cash-up, End Day, products and stock
 *    levels, expenses and the everyday reports.
 *
 * The server decides (App\Support\Edition, changed only by `php artisan
 * edition` on the server) and refuses Core's own parts on a Nexa site; this
 * keeps them off the menu, Settings and Reports, and shows the right name and
 * logo. Remembered on the device, so a till that opens offline still knows.
 */
export type Edition = 'core' | 'nexa';

/** Core's own parts: the same names as the server's (Edition::CORE_ONLY). */
export type CorePart =
  | 'production' | 'ingredients' | 'stocktake' | 'stock_issues' | 'transfers' | 'purchases'
  | 'layby' | 'quotations' | 'loyalty' | 'feedback' | 'whatsapp' | 'email'
  | 'finance' | 'attendance' | 'kitchen_display' | 'customer_display'
  | 'currency_exchange' | 'ecocash' | 'branches' | 'roles' | 'webhooks'
  | 'backups' | 'audit_log' | 'advanced_reports' | 'scales';

/** The Core-only screens, and the part each belongs to. */
const ROUTE_PARTS: Record<string, CorePart> = {
  '/stock-production': 'production',
  '/ingredients': 'ingredients',
  '/stocktake': 'stocktake',
  '/stock-reconciliation': 'stocktake',
  '/stock-transfers': 'transfers',
  '/purchases': 'purchases',
  '/suppliers': 'purchases',
  '/laybys': 'layby',
  '/quotations': 'quotations',
  '/loyalty': 'loyalty',
  '/rate': 'feedback',
  '/financial-report': 'finance',
  '/balance-sheet': 'finance',
  '/cashflow': 'finance',
  '/salaries': 'finance',
  '/rentals': 'finance',
  '/commissions': 'finance',
  '/attendance': 'attendance',
  '/kitchen': 'kitchen_display',
  '/queue': 'kitchen_display',
  '/customer-display': 'customer_display',
  '/currency-exchange': 'currency_exchange',
  '/ecocash': 'ecocash',
  '/branches': 'branches',
  '/branch-comparison': 'branches',
  '/roles-permissions': 'roles',
  '/webhooks': 'webhooks',
  '/backups': 'backups',
  '/audit-logs': 'audit_log',
};

/** What each part is called when a Nexa site meets it. */
export const PART_LABEL: Record<CorePart, string> = {
  production: 'Production', ingredients: 'Ingredients and recipes', stocktake: 'Stocktake',
  stock_issues: 'Issuing stock',
  transfers: 'Stock transfers', purchases: 'Purchases and suppliers', layby: 'Layby',
  quotations: 'Quotations', loyalty: 'Loyalty', feedback: 'Customer feedback',
  whatsapp: 'WhatsApp', email: 'Email', finance: 'Finance', attendance: 'Attendance',
  kitchen_display: 'Kitchen and queue screens', customer_display: 'The customer display',
  currency_exchange: 'Currency exchange', ecocash: 'EcoCash', branches: 'Branches',
  roles: 'Roles and permissions', webhooks: 'Webhooks', backups: 'Backups',
  audit_log: 'The audit log', advanced_reports: 'This report', scales: 'Weighing scales',
};

/** The Settings sections Nexa has; the rest are Core's. */
export const NEXA_SETTINGS_SECTIONS = ['business', 'tax', 'register', 'inventory', 'receipts'];

/** The Reports tabs Nexa has; the rest are Core's. */
export const NEXA_REPORT_TABS = ['Sales', 'Payments', 'Daily Summary', 'Inventory', 'Cashup History', 'Day End History'];

const STORAGE_KEY = 'pos-edition';

function stored(): Edition {
  try { return localStorage.getItem(STORAGE_KEY) === 'nexa' ? 'nexa' : 'core'; } catch { return 'core'; }
}

let current: Edition = typeof window === 'undefined' ? 'core' : stored();
const listeners = new Set<() => void>();

export function edition(): Edition {
  return current;
}

/** What the server said this site runs. Anything but "nexa" is Core. */
export function setEdition(value: unknown): void {
  const next: Edition = value === 'nexa' ? 'nexa' : 'core';
  if (next === current) return;
  current = next;
  try { localStorage.setItem(STORAGE_KEY, next); } catch { /* storage blocked */ }
  applyBranding();
  listeners.forEach((l) => l());
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** The edition, re-rendering when it changes. */
export function useEdition(): Edition {
  return useSyncExternalStore(subscribe, edition, edition);
}

/** Whether this site has one of Core's parts (every part is Core's, so: is it Core). */
export function hasPart(_part: CorePart, ed: Edition = current): boolean {
  return ed === 'core';
}

/** The Core part a screen belongs to, if it's one of Core's. */
export function corePartOf(pathname: string): CorePart | null {
  const path = pathname.replace(/\/+$/, '') || '/';
  for (const [route, part] of Object.entries(ROUTE_PARTS)) {
    if (path === route || path.startsWith(`${route}/`)) return part;
  }
  return null;
}

/** Whether this site may open a screen (menu items, links). */
export function routeAllowed(pathname: string, ed: Edition = current): boolean {
  return ed === 'core' || corePartOf(pathname) === null;
}

/** "Core" or "Nexa" — on screen, receipts and PDFs. */
export function productName(ed: Edition = current): string {
  return ed === 'nexa' ? 'Nexa' : 'Core';
}

/** "Core POS" or "Nexa POS". */
export function productFullName(ed: Edition = current): string {
  return `${productName(ed)} POS`;
}

/** The logo shown in the app. */
export function logoSrc(ed: Edition = current): string {
  return ed === 'nexa' ? '/nexa-logo.png' : '/logo.png';
}

/** Nexa's own copy of each of index.html's icon and manifest links (public/nexa-*). */
const NEXA_LINKS: Record<string, string> = {
  icon: '/nexa-icon-192.png',
  'apple-touch-icon': '/nexa-apple-touch-icon.png',
  manifest: '/nexa.webmanifest',
};

/**
 * The browser tab's name and icon, and the name and icon an installed app
 * gets (the manifest). index.html starts as Core's; a Nexa site swaps them
 * as soon as it knows (straight away when this device has been here before).
 */
export function applyBranding(): void {
  if (typeof document === 'undefined') return;
  if (document.title === 'Core POS' || document.title === 'Nexa POS') document.title = productFullName();
  const nexa = current === 'nexa';
  document.querySelectorAll<HTMLLinkElement>('link[rel="icon"], link[rel="apple-touch-icon"], link[rel="manifest"]').forEach((link) => {
    if (link.dataset.coreHref === undefined) link.dataset.coreHref = link.getAttribute('href') ?? '';
    const href = nexa ? NEXA_LINKS[link.rel] : link.dataset.coreHref;
    if (href && link.getAttribute('href') !== href) link.setAttribute('href', href);
  });
}
