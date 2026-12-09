/**
 * Thermal Printer Service
 * Supports three modes:
 *  1. browser — opens window.print() with receipt-formatted CSS (works with ANY printer,
 *               but the cashier sees a print dialog and must pick a printer every time)
 *  2. webusb  — sends raw ESC/POS bytes directly to a USB thermal printer (no dialog, instant)
 *  3. system  — silent-prints to a specific OS printer chosen once in Hardware Setup, via the
 *               Core desktop app's Electron shell (window.electronAPI). No dialog, no per-order
 *               printer choice — this only works inside the installed desktop app, never a
 *               plain browser tab, since only Electron can print without a user gesture/dialog.
 *  4. rawbt   — an Android POS handheld's built-in printer: ESC/POS bytes handed to the RawBT
 *               app, which prints them with no dialog (see rawbt.tsx).
 *
 * Two printers can be set up per device, each with its own mode: the front
 * "receipt" printer (customer receipts) and the "kitchen" printer (order tickets
 * for the back). USB/Bluetooth connections are held per role, so both can be
 * direct-connected at once.
 */
import { companyLogo, drawOnWhite, loadImage } from '../companyLogo';
import { actualNow, formatShopDate, formatShopTime, parseServerTime } from '../clock';
import { qrSvg, receiptRate, type ReceiptRate } from '../feedback';
import { productFullName, productName } from '../edition';
import { bridgePrint, bridgePrinters } from './printBridge';
import { qzPrintRaw, qzPrinters } from './qzTray';
import { printViaRawbt } from './rawbt';
import { offerTapToPrint } from './tapToPrint';
import { useHardwareStore, type ChosenPrinter } from '../../stores/hardwareStore';
import { BASE_CURRENCY, useCurrencyStore } from '../../stores/currencyStore';
import { goFiscalApi } from '../../api';

interface ElectronPrinterBridge {
  isElectron: true;
  listPrinters: () => Promise<Array<{ name: string; displayName: string; isDefault: boolean; status?: number }>>;
  printSilent: (html: string, printerName: string) => Promise<{ success: boolean; failureReason?: string }>;
}

function electronBridge(): ElectronPrinterBridge | undefined {
  return (globalThis as any).electronAPI as ElectronPrinterBridge | undefined;
}

/** Whether silent, dialog-free system printing is possible in this window — only true inside the Core desktop app. */
export function isSystemPrintAvailable(): boolean {
  return !!electronBridge()?.isElectron;
}

/** Lists every printer Windows knows about (USB, Bluetooth-paired, network) — desktop app only. */
export async function listSystemPrinters(): Promise<Array<{ name: string; displayName: string; isDefault: boolean }>> {
  const bridge = electronBridge();
  if (!bridge) return [];
  try {
    return await bridge.listPrinters();
  } catch {
    return [];
  }
}

export interface AvailablePrinter {
  name: string;
  displayName: string;
  isDefault: boolean;
  offline?: boolean;
}

/**
 * Every printer Windows has installed on this computer — USB, Bluetooth-
 * paired or network — for choosing bill and kitchen printers: the desktop
 * app asks Windows itself; a browser asks QZ Tray or the Core Bridge,
 * whichever this till prints through (and throws when it isn't running).
 */
export async function listPrinters(): Promise<AvailablePrinter[]> {
  if (electronBridge()) return listSystemPrinters();
  if (useHardwareStore.getState().printConnector === 'qz') {
    return (await qzPrinters()).map((p) => ({ name: p.name, displayName: p.name, isDefault: p.isDefault }));
  }
  return (await bridgePrinters()).map((p) => ({ name: p.name, displayName: p.name, isDefault: p.isDefault, offline: p.offline }));
}

/** Whether printers can be chosen from that list here: the desktop app, or a browser (through QZ Tray or the Core Bridge). */
export function canChoosePrinters(): boolean {
  return isSystemPrintAvailable() || typeof WebSocket !== 'undefined';
}

/** Characters per line for a thermal roll, in the printer's normal font. */
function escPosColumns(paper: ChosenPrinter['paper']): number {
  return paper === '58mm' ? 32 : 48;
}

/**
 * Prints on each printer at once: rendered HTML in the desktop app, or the
 * printer's own ESC/POS bytes through QZ Tray or the Core Bridge in a
 * browser. Returns the ones that didn't print, and what went wrong on them
 * grouped by reason.
 */
async function printOnChosen<T extends { name: string }>(
  targets: T[], html: (t: T) => string, escpos: (t: T) => Uint8Array,
): Promise<{ failed: T[]; problems: string }> {
  const desktop = electronBridge();
  const sendRaw = useHardwareStore.getState().printConnector === 'qz' ? qzPrintRaw : bridgePrint;
  const results = await Promise.allSettled(targets.map(async (t) => {
    if (desktop) {
      const result = await desktop.printSilent(html(t), t.name);
      if (!result.success) throw new Error(result.failureReason || 'Print failed');
    } else {
      await sendRaw(t.name, escpos(t));
    }
  }));
  const byReason = new Map<string, string[]>();
  results.forEach((r, i) => {
    if (r.status === 'fulfilled') return;
    const reason = String((r.reason as any)?.message ?? r.reason).trim().replace(/\.$/, '');
    byReason.set(reason, [...(byReason.get(reason) ?? []), targets[i].name]);
  });
  return {
    failed: targets.filter((_, i) => results[i].status === 'rejected'),
    problems: [...byReason].map(([reason, names]) => `${names.join(', ')}: ${reason}`).join(' · '),
  };
}

// ---------------------------------------------------------------------------
// ESC/POS byte helpers
// ---------------------------------------------------------------------------
const ESC = 0x1b;
const GS  = 0x1d;
const LF  = 0x0a;

function bytes(...args: number[]): Uint8Array { return new Uint8Array(args); }
function text(s: string): Uint8Array { return new TextEncoder().encode(s); }
function concat(...arrays: Uint8Array[]): Uint8Array {
  const total = arrays.reduce((n, a) => n + a.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const a of arrays) { out.set(a, offset); offset += a.length; }
  return out;
}

const ESC_INIT        = bytes(ESC, 0x40);
const ESC_ALIGN_LEFT  = bytes(ESC, 0x61, 0x00);
const ESC_ALIGN_CENTER= bytes(ESC, 0x61, 0x01);
const ESC_BOLD_ON     = bytes(ESC, 0x45, 0x01);
const ESC_BOLD_OFF    = bytes(ESC, 0x45, 0x00);
const ESC_DWIDTH_ON   = bytes(GS,  0x21, 0x11);
const ESC_DWIDTH_OFF  = bytes(GS,  0x21, 0x00);
const ESC_TRIPLE_ON   = bytes(GS,  0x21, 0x22); // 3× width and height; ESC_DWIDTH_OFF ends it
const ESC_DHEIGHT_ON  = bytes(GS,  0x21, 0x01); // double height only: tall, a full line of characters; ESC_DWIDTH_OFF ends it
const ESC_CUT         = bytes(GS,  0x56, 0x42, 0x00);
const ESC_REVERSE_ON  = bytes(GS,  0x42, 0x01); // white on black
const ESC_REVERSE_OFF = bytes(GS,  0x42, 0x00);
const CASH_DRAWER     = bytes(ESC, 0x70, 0x00, 0x19, 0x78);

function line(s = ''): Uint8Array { return concat(text(s), bytes(LF)); }
function divider(char = '-', len = 32): Uint8Array { return line(char.repeat(len)); }

/**
 * The most room the logo takes on a receipt, in printer dots (8 to the mm):
 * the roll's whole printable width — 384 dots on 58 mm, 576 on 80 mm, the
 * widths its 32 / 48 columns of text take — and 40 / 50 mm tall.
 */
const LOGO_DOTS = {
  '58mm': { width: 384, height: 320 },
  '80mm': { width: 576, height: 400 },
};

/** How much a small logo may be enlarged: past this it prints blocky. */
const LOGO_MAX_ENLARGE = 3;

const dark = (px: Uint8ClampedArray, i: number) => 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2] < 128;

const logoCrops = new Map<string, Promise<HTMLCanvasElement | null>>();

/**
 * The logo on white with its blank margins left off — what's printed, worked
 * out once per logo. Null with no logo, one that won't load, or nothing in
 * it dark enough to print: a receipt never waits on its logo.
 */
function croppedLogo(logo: string | undefined): Promise<HTMLCanvasElement | null> {
  if (!logo) return Promise.resolve(null);
  let crop = logoCrops.get(logo);
  if (!crop) {
    crop = cropLogo(logo).catch(() => null);
    if (logoCrops.size >= 2) logoCrops.clear();
    logoCrops.set(logo, crop);
  }
  return crop;
}

async function cropLogo(logo: string): Promise<HTMLCanvasElement | null> {
  const img = await loadImage(logo);
  const source = drawOnWhite(img, img.width, img.height);
  const all = source.getContext('2d')!.getImageData(0, 0, source.width, source.height).data;
  let left = source.width, right = -1, top = source.height, bottom = -1;
  for (let y = 0; y < source.height; y++) {
    for (let x = 0; x < source.width; x++) {
      if (!dark(all, (y * source.width + x) * 4)) continue;
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = y;
    }
  }
  if (right < 0) return null;
  const crop = document.createElement('canvas');
  crop.width = right - left + 1;
  crop.height = bottom - top + 1;
  crop.getContext('2d')!.drawImage(source, left, top, crop.width, crop.height, 0, 0, crop.width, crop.height);
  return crop;
}

const logoRasters = new Map<string, Promise<Uint8Array | null>>();

/**
 * The company logo as an ESC/POS raster image (GS v 0, which nearly every
 * thermal printer understands) for the given roll — worked out once, so
 * printing the next receipt doesn't redo it. Null with no logo, or one that
 * won't load: a receipt never waits on its logo.
 */
function escPosLogo(logo: string | undefined, paper: ChosenPrinter['paper'] = '58mm'): Promise<Uint8Array | null> {
  if (!logo) return Promise.resolve(null);
  const box = LOGO_DOTS[paper === '58mm' ? '58mm' : '80mm'];
  const key = `${box.width}:${logo}`;
  let raster = logoRasters.get(key);
  if (!raster) {
    raster = croppedLogo(logo).then((crop) => crop && rasterLogo(crop, box)).catch(() => null);
    if (logoRasters.size >= 4) logoRasters.clear();
    logoRasters.set(key, raster);
  }
  return raster;
}

/**
 * Black wherever the cropped logo is darker than mid-grey, fitted inside
 * `box` keeping its shape — enlarged up to 3× if it's small.
 */
function rasterLogo(crop: HTMLCanvasElement, box: { width: number; height: number }): Uint8Array {
  const scale = Math.min(LOGO_MAX_ENLARGE, box.width / crop.width, box.height / crop.height);
  const w = Math.max(1, Math.round(crop.width * scale));
  const h = Math.max(1, Math.round(crop.height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, w, h);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(crop, 0, 0, w, h);

  const px = ctx.getImageData(0, 0, w, h).data;
  const rowBytes = Math.ceil(w / 8);
  const out = new Uint8Array(8 + rowBytes * h);
  out.set([GS, 0x76, 0x30, 0x00, rowBytes & 0xff, rowBytes >> 8, h & 0xff, h >> 8]);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (dark(px, (y * w + x) * 4)) out[8 + y * rowBytes + (x >> 3)] |= 0x80 >> (x & 7);
    }
  }
  return out;
}

/** The logo for a receipt's HTML: the cropped picture and its size in pixels. */
interface HtmlLogo { src: string; width: number; height: number }

const logoSrcs = new WeakMap<HTMLCanvasElement, string>();

/** The logo for the HTML receipt, its blank margins left off like the printer's raster. */
async function htmlLogo(logo: string | undefined): Promise<HtmlLogo | undefined> {
  const crop = await croppedLogo(logo);
  if (!crop) return undefined;
  let src = logoSrcs.get(crop);
  if (!src) {
    src = crop.toDataURL('image/png');
    logoSrcs.set(crop, src);
  }
  return { src, width: crop.width, height: crop.height };
}

/**
 * The fiscal QR code as a raster image too (GS v 0, like the logo — far more
 * printers take it than the GS ( k QR command): each module 3–6 dots, about
 * 25 mm across with its quiet zone. Null without a link, or if it won't encode.
 */
function escPosQr(url?: string): Uint8Array | null {
  if (!url) return null;
  try {
    const { modules } = QRCode.create(url, { errorCorrectionLevel: 'M' });
    const n = modules.size;
    const quiet = 4;
    const scale = Math.max(3, Math.min(6, Math.floor(200 / (n + 2 * quiet))));
    const w = (n + 2 * quiet) * scale;
    const rowBytes = Math.ceil(w / 8);
    const out = new Uint8Array(8 + rowBytes * w);
    out.set([GS, 0x76, 0x30, 0x00, rowBytes & 0xff, rowBytes >> 8, w & 0xff, w >> 8]);
    for (let y = 0; y < w; y++) {
      const row = Math.floor(y / scale) - quiet;
      for (let x = 0; x < w; x++) {
        const col = Math.floor(x / scale) - quiet;
        if (row >= 0 && col >= 0 && row < n && col < n && modules.get(row, col)) out[8 + y * rowBytes + (x >> 3)] |= 0x80 >> (x & 7);
      }
    }
    return out;
  } catch {
    return null;
  }
}

/** The site's address in a link, as a customer would type it: "fatbone.mycorre.com". */
function siteHost(url: string): string {
  return url.replace(/^https?:\/\//i, '').split('/')[0];
}

/**
 * "Scan to rate us" on a printer fed ESC/POS (USB, Bluetooth, RawBT): a rule
 * with a star, the question in tall bold type, the button white on black,
 * the QR code, and the page's address for anyone who can't scan.
 */
function escPosRate(r: ReceiptRate | undefined, W: number): Uint8Array[] {
  if (!r) return [];
  const qr = escPosQr(r.url);
  if (!qr) return [];
  const rule = '-'.repeat(Math.max(4, Math.floor((W - 5) / 2)));
  return [
    ESC_ALIGN_CENTER, bytes(LF),
    line(`${rule} * ${rule}`),
    ESC_BOLD_ON, ESC_DHEIGHT_ON, ...wrapText(r.heading, W).map((l) => line(l)), ESC_DWIDTH_OFF,
    ESC_REVERSE_ON, line(` ${r.cta.slice(0, W - 2)} `), ESC_REVERSE_OFF, ESC_BOLD_OFF,
    qr, bytes(LF),
    line(`${siteHost(r.url)}/rate`.slice(0, W)),
  ];
}

// ---------------------------------------------------------------------------
// Receipt data shape
// ---------------------------------------------------------------------------
export interface ReceiptLine {
  name: string;
  qty: number;
  price: number;
  total: number;
  sku?: string;
  barcode?: string;
}

export interface ReceiptData {
  storeName: string;
  storeAddress?: string;
  storePhone?: string;
  storeEmail?: string;
  reference: string;
  cashier: string;
  /** When the sale was made: an ISO time (printableDate), printed in the shop's time zone. */
  date: string;
  items: ReceiptLine[];
  subtotal: number;
  tax: number;
  discount: number;
  total: number;
  paymentMethod: string;
  amountTendered?: number;
  change?: number;
  /** A sale paid in parts (Split): each part as paid, in its own currency — printed instead of one method and tendered amount. */
  splitPayments?: ReceiptSplitPart[];
  /** … and the change, in the currency it was given in. */
  splitChange?: ReceiptSplitChange;
  currency: string;
  footer?: string;
  /** Company logo data URL (Settings → Business Profile), printed at the top. */
  logo?: string;
  // Fiscal invoice extras
  vatNumber?: string;
  tinNumber?: string;
  vatRate?: number;
  tradingName?: string;
  posNumber?: string;
  currencyCode?: string;
  currencyRate?: number;
  orderType?: 'sit_in' | 'takeaway' | 'delivery';
  // Order-info block (mirrors a fiscal till slip's header rows)
  branchName?: string;
  orderNum?: string;
  /** A restaurant sale: the order number prints large at the top, for the customer to listen out for. */
  restaurant?: boolean;
  customerName?: string;
  covers?: number;
  tableNumber?: string;
  // Fiscal device identifiers — printed as-is from Settings, never generated here
  deviceId?: string;
  fiscalDay?: string;
  recGn?: string;
  rec68?: string;
  // Real ZIMRA fiscalisation result for this sale/refund (see fiscal_receipt on
  // the API response) — takes over from the legacy static fields above once a
  // receipt has actually been submitted and accepted.
  fiscalVerificationCode?: string;
  fiscalQrCodeUrl?: string;
  fiscalReceiptGlobalNo?: number;
  fiscalDeviceId?: number;
  fiscalDayNo?: number;
  /** A GoFiscal receipt that wasn't through when the sale saved — finished just before printing (withFiscalResult). */
  fiscalPendingId?: number;
  /**
   * What this receipt shows (Settings > Receipts & Invoices); a part left
   * out or true prints. A receipt ZIMRA has fiscalised keeps what ZIMRA
   * requires anyway (see effectiveReceiptShow).
   */
  show?: Partial<ReceiptShow>;
  /** Opens the cash drawer as the bill prints (drawerOpensFor: a cash sale, with Hardware → Cash Drawer on). */
  openDrawer?: boolean;
  /** The customer's loyalty points on this sale (the sale reply's `loyalty`), printed under the payment. */
  loyalty?: { name: string; earned: number; redeemed: number; balance: number };
  /** "Scan to rate us" at the very bottom (Settings > Customer Feedback) — its link, heading and button text. */
  rate?: ReceiptRate;
}

/** One part of a split payment, in the currency it was paid in. */
export interface ReceiptSplitPart { method: string; code: string; symbol: string; amount: number }
export interface ReceiptSplitChange { code: string; symbol: string; amount: number }

export type ReceiptPrintMode = 'browser' | 'webusb' | 'webbluetooth' | 'system' | 'rawbt' | 'none';
/** How a print actually goes out (resolveReceiptPrintMode): every mode but 'none'. */
export type ResolvedPrintMode = Exclude<ReceiptPrintMode, 'none'>;

export interface BuildReceiptOptions {
  /** Settings (GET /settings): the business details every receipt prints — see companyDetails. */
  settings?: Record<string, any> | null;
  storeName?: string;
  storeAddress?: string;
  storePhone?: string;
  cashier?: string;
  currency?: string;
  paymentMethod?: string;
  amountTendered?: number;
  change?: number;
  splitPayments?: ReceiptSplitPart[];
  splitChange?: ReceiptSplitChange;
  footer?: string;
  logo?: string;
  date?: string;
  itemsFallback?: ReceiptLine[];
  // Fiscal invoice extras
  vatNumber?: string;
  tinNumber?: string;
  vatRate?: number;
  tradingName?: string;
  posNumber?: string;
  currencyCode?: string;
  currencyRate?: number;
  orderType?: 'sit_in' | 'takeaway' | 'delivery';
  branchName?: string;
  orderNum?: string;
  customerName?: string;
  covers?: number;
  tableNumber?: string;
  deviceId?: string;
  fiscalDay?: string;
  recGn?: string;
  rec68?: string;
  /** Open the cash drawer as it prints — drawerOpensFor(the sale's payments). */
  openDrawer?: boolean;
}

function orderTypeLabel(orderType: 'sit_in' | 'takeaway' | 'delivery'): string {
  if (orderType === 'takeaway') return 'TAKEAWAY';
  if (orderType === 'delivery') return 'DELIVERY';
  return 'WALK-IN';
}

function money(value: unknown): number {
  const amount = Number.parseFloat(String(value ?? 0));
  return Number.isFinite(amount) ? amount : 0;
}

/**
 * An amount as a receipt prints it: sign, the currency's symbol, two
 * decimals — "$12.50", "R12.50", "-ZiG3.00" — as amounts show on screen
 * (currencyStore's format), less the thousands commas a roll's narrow
 * columns can't spare.
 */
function priced(symbol: string, amount: number): string {
  const sign = Math.round(amount * 100) < 0 ? '-' : '';
  return `${sign}${symbol}${Math.abs(amount).toFixed(2)}`;
}

/**
 * The sale's time as an ISO string, for ReceiptData.date. A sale the server
 * hasn't recorded yet (made while it couldn't be reached) is the actual time
 * now. Never a locale string: those were read back as month/day.
 */
function printableDate(value: unknown): string {
  if (value == null || value === '') return actualNow().toISOString();
  return parseServerTime(value)?.toISOString() ?? String(value);
}

export function resolveReceiptPrintMode(mode: ReceiptPrintMode): ResolvedPrintMode {
  if (mode === 'webusb') return 'webusb';
  if (mode === 'webbluetooth') return 'webbluetooth';
  if (mode === 'rawbt') return 'rawbt';
  // Chosen printers: the desktop app prints to them itself, a browser through
  // the Core Bridge; anything else falls back to the print dialog.
  if (mode === 'system' && canChoosePrinters()) return 'system';
  return 'browser';
}

/**
 * The business as Settings describes it — name, address, phone, email,
 * VAT / TIN numbers, logo and receipt footer — for the top and bottom of
 * every receipt. Blank ones are left out, so whatever's passed in instead
 * (or the sale's branch) fills in.
 */
export function companyDetails(settings?: Record<string, any> | null): Pick<ReceiptData, 'storeAddress' | 'storePhone' | 'storeEmail' | 'vatNumber' | 'tinNumber' | 'logo' | 'footer' | 'show'> & { storeName?: string } {
  const text = (key: string): string | undefined => {
    const value = settings?.[key];
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
  };
  return {
    storeName: text('company_name'),
    storeAddress: text('company_address'),
    storePhone: text('company_phone'),
    storeEmail: text('company_email'),
    vatNumber: text('company_vat_number'),
    tinNumber: text('company_tin_number'),
    logo: companyLogo(settings),
    footer: text('receipt_footer'),
    // What the receipt shows — each part on unless Settings turned it off.
    show: receiptShowFromSettings(settings),
  };
}

export function buildReceiptDataFromSale(sale: any, options: BuildReceiptOptions = {}): ReceiptData {
  const company = companyDetails(options.settings);
  const items = Array.isArray(sale?.items) && sale.items.length > 0
    ? sale.items.map((item: any) => {
        const qty = money(item?.quantity ?? item?.qty);
        const unitPrice = money(item?.unit_price ?? item?.price);
        // A scale label's line prints the label's price per kg (CartItem.label_price).
        const price = item?.label_price != null ? money(item.label_price) : unitPrice;
        const total = money(item?.total ?? item?.subtotal ?? (qty * unitPrice));
        return {
          name: item?.product?.name ?? item?.name ?? 'Item',
          qty,
          price,
          total,
          sku: item?.product?.sku ?? item?.sku,
          barcode: item?.product?.barcode ?? item?.barcode,
        };
      })
    : (options.itemsFallback ?? []);

  const subtotal = money(sale?.subtotal ?? items.reduce((sum: number, item: ReceiptLine) => sum + item.total, 0));
  const tax = money(sale?.tax_total ?? sale?.tax_amount);
  const discount = money(sale?.discount_total ?? sale?.discount_amount ?? sale?.discount_value);

  return {
    // The business details saved in Settings come first; a branch's own
    // address / phone only fill in where Settings has none.
    storeName: company.storeName ?? options.storeName ?? productName(),
    storeAddress: company.storeAddress ?? sale?.branch?.address ?? options.storeAddress,
    storePhone: company.storePhone ?? sale?.branch?.phone ?? options.storePhone,
    storeEmail: company.storeEmail,
    reference: sale?.reference ?? `#${sale?.id ?? 'SALE'}`,
    cashier: sale?.cashier?.name ?? options.cashier ?? '',
    date: options.date ?? printableDate(sale?.completed_at ?? sale?.created_at),
    items,
    subtotal,
    tax,
    discount,
    total: money(sale?.total ?? subtotal + tax - discount),
    paymentMethod: sale?.payments?.[0]?.method ?? options.paymentMethod ?? 'cash',
    amountTendered: options.amountTendered,
    change: options.change ?? money(sale?.change_due),
    splitPayments: options.splitPayments?.length ? options.splitPayments : splitFromSale(sale),
    splitChange: options.splitPayments?.length ? options.splitChange : undefined,
    currency: options.currency ?? '$',
    footer: options.footer ?? company.footer,
    show: company.show,
    logo: company.logo ?? options.logo,
    vatNumber: company.vatNumber ?? options.vatNumber,
    tinNumber: company.tinNumber ?? options.tinNumber,
    vatRate: options.vatRate,
    tradingName: options.tradingName,
    posNumber: options.posNumber,
    currencyCode: options.currencyCode,
    currencyRate: options.currencyRate ?? 1,
    orderType: options.orderType,
    branchName: options.branchName ?? sale?.branch?.name,
    // The order number (resets after each Day End); sales from before order
    // numbers existed show their id as they always did.
    orderNum: options.orderNum ?? (sale?.order_number != null ? String(sale.order_number) : sale?.id != null ? String(sale.id) : undefined),
    restaurant: sale?.business_type === 'restaurant',
    customerName: options.customerName ?? sale?.customer?.name,
    covers: options.covers,
    tableNumber: options.tableNumber ?? sale?.table_number ?? undefined,
    deviceId: options.deviceId,
    fiscalDay: options.fiscalDay,
    recGn: options.recGn,
    rec68: options.rec68,
    openDrawer: options.openDrawer,
    loyalty: receiptLoyalty(sale?.loyalty),
    // The link names this receipt once the server has it (a sale saved offline prints the plain page link).
    rate: receiptRate(options.settings, sale),
    ...fiscalFields(sale?.fiscal_receipt),
  };
}

/**
 * A saved sale paid in parts (a reprint): each part as the sale kept it, in
 * the currency it was paid in. The change isn't on record, so it isn't shown.
 * Loyalty points print in their own block.
 */
function splitFromSale(sale: any): ReceiptSplitPart[] | undefined {
  const paid = (Array.isArray(sale?.payments) ? sale.payments : []).filter((p: any) => p?.method && p.method !== 'loyalty_points');
  if (paid.length < 2) return undefined;
  const currencies = useCurrencyStore.getState().currencies;
  return paid.map((p: any) => {
    const code = String(p.currency_code || BASE_CURRENCY);
    const rate = money(p.exchange_rate) || 1;
    return { method: String(p.method), code, symbol: currencies.find((c) => c.code === code)?.symbol ?? `${code} `, amount: Math.round(money(p.amount) * rate * 100) / 100 };
  });
}

/** The receipt's loyalty block: for a member, or a sale that earned or used points. */
function receiptLoyalty(l: any): ReceiptData['loyalty'] {
  if (!l || !(l.member || l.earned || l.redeemed)) return undefined;
  return { name: String(l.programme_name || 'Loyalty points'), earned: Number(l.earned) || 0, redeemed: Number(l.redeemed) || 0, balance: Number(l.balance) || 0 };
}

/**
 * A split sale's parts and change as [label, amount] rows — "CASH USD  $10.00",
 * "CHANGE ZWG  ZiG46.60" — each amount in its own currency, with the symbol
 * `symbol` gives for it (a roll printer can't print every symbol).
 */
function splitRows(d: ReceiptData, symbol: (code: string, sym: string) => string): { parts: Array<[string, string]>; change: [string, string] | null } {
  return {
    parts: (d.splitPayments ?? []).map((p) => [`${p.method.replace(/_/g, ' ').toUpperCase()} ${p.code}`, priced(symbol(p.code, p.symbol), p.amount)]),
    change: d.splitChange ? [`CHANGE ${d.splitChange.code}`, priced(symbol(d.splitChange.code, d.splitChange.symbol), d.splitChange.amount)] : null,
  };
}

/** splitRows as HTML rows. */
function splitRowsHtml(rows: Array<[string, string]>): string {
  return rows.map(([l, r]) => `<div class="row"><span>${escapeHtml(l)}</span><span class="v">${escapeHtml(r)}</span></div>`).join('');
}

/** The loyalty block as HTML rows, for the receipt layouts. */
function loyaltyRows(d: ReceiptData): string {
  const l = d.loyalty;
  if (!l) return '';
  const esc = (t: string) => t.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c] as string));
  return `<div class="divider"></div>
<div class="bold">${esc(l.name)}</div>
${l.redeemed ? `<div class="row"><span>Points used</span><span class="v">-${l.redeemed}</span></div>` : ''}
${l.earned ? `<div class="row"><span>Points earned</span><span class="v">+${l.earned}</span></div>` : ''}
<div class="row"><span>Points balance</span><span class="v">${l.balance}</span></div>`;
}

/** The fiscal block's fields from a sale's / refund's fiscal_receipt (ZIMRA direct or GoFiscal). */
function fiscalFields(fr: any): Partial<ReceiptData> {
  return {
    fiscalVerificationCode: groupedVerificationCode(fr?.qr_data),
    fiscalQrCodeUrl: fr?.qr_code_url ?? undefined,
    fiscalReceiptGlobalNo: fr?.receipt_global_no ?? undefined,
    fiscalDeviceId: fr?.device_id ?? undefined,
    fiscalDayNo: fr?.fiscal_day_no ?? undefined,
    fiscalPendingId: fr?.provider === 'gofiscal' && fr?.status === 'pending' ? fr.id : undefined,
  };
}

/** Displays the raw qr_data as four-character groups separated by "-", per §11's receipt verification code format. */
function groupedVerificationCode(qrData?: string): string | undefined {
  if (!qrData) return undefined;
  return qrData.match(/.{1,4}/g)?.join('-');
}

/** Whether the bill carries a real fiscal result (and not the static fields from Settings). */
function isFiscalised(d: ReceiptData): boolean {
  return d.fiscalReceiptGlobalNo != null || !!d.fiscalVerificationCode;
}

/**
 * What this receipt prints: the shop's choices (Settings > Receipts &
 * Invoices), plus — on a receipt ZIMRA has actually fiscalised — the
 * "FISCAL TAX INVOICE" title, tax breakdown and VAT / TIN numbers ZIMRA requires.
 */
function shows(d: ReceiptData): ReceiptShow {
  return effectiveReceiptShow(d.show, isFiscalised(d));
}

/**
 * Whether the bill says "FISCAL TAX INVOICE" — once, near the bottom, never
 * at the top. Always on a receipt ZIMRA has fiscalised. Otherwise it needs
 * both the shop's choice (Settings > Receipts & Invoices) and this device's
 * Fiscal layout (Hardware > Receipt Design): Simple or Minimal leave it off,
 * on a direct (USB / Bluetooth / RawBT) printer as in the print dialog.
 */
function printsFiscalTitle(d: ReceiptData): boolean {
  if (isFiscalised(d)) return true;
  return shows(d).fiscalTitle && loadReceiptSettings().layout === 'fiscal';
}

/**
 * A GoFiscal receipt that wasn't through when the sale saved (the engine,
 * or ZIMRA behind it, was slow) is finished here, just before printing, so
 * the customer's copy carries its verification code and QR. If it still
 * isn't through, the bill prints without them and the sync poll sends the
 * receipt later.
 */
async function withFiscalResult(d: ReceiptData): Promise<ReceiptData> {
  if (!d.fiscalPendingId) return d;
  try {
    const fr = (await goFiscalApi.submit(d.fiscalPendingId)).data?.data;
    return { ...d, ...(fr?.status === 'submitted' ? fiscalFields(fr) : {}), fiscalPendingId: undefined };
  } catch {
    return { ...d, fiscalPendingId: undefined };
  }
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------
/** The receipt's date (dd/mm/yyyy) and time (HH:mm:ss) in the shop's time zone — see lib/clock. */
function parseReceiptDate(d: ReceiptData): { dateStr: string; timeStr: string } {
  const at = parseServerTime(d.date);
  return at ? { dateStr: formatShopDate(at), timeStr: formatShopTime(at) } : { dateStr: d.date, timeStr: '' };
}

// Sale amounts (items, subtotal, tax, total) are always recorded in the
// store's base currency — only amountTendered/change are already in
// whatever currency the cashier tendered in. Everything here needs the
// exchange rate applied before it's printed, or a ZAR sale prints its USD
// magnitudes with a ZAR/R symbol slapped on and the rate mentioned only as
// a footnote instead of actually being applied.
//
// Prices include VAT (a sale's total is its subtotal less discounts, with the
// VAT taken out of it, not added on), so the amount before VAT is the total
// less the VAT — not the subtotal, which already has the VAT in it.
function vatInfo(d: ReceiptData): { net: number; vat: number; gross: number; pct: string } {
  const rate  = Number(d.currencyRate ?? 1);
  const gross = d.total * rate;
  const vat   = d.tax * rate;
  const net   = gross - vat;
  const pct   = d.vatRate != null
    ? d.vatRate.toFixed(1)
    : (net > 0 && vat > 0 ? ((vat / net) * 100).toFixed(1) : '0.0');
  return { net, vat, gross, pct };
}

// ---------------------------------------------------------------------------
// ESC/POS receipt builder
// ---------------------------------------------------------------------------
function buildEscPosReceipt(d: ReceiptData, logo: Uint8Array | null = null, W = 32): Uint8Array {
  // The printer prints single-byte text: a symbol it can't (€, £, ₦…) prints as the currency's code instead.
  const sym = /^[\x20-\x7e]*$/.test(d.currency) ? d.currency : (d.currencyCode ? `${d.currencyCode} ` : '');
  const cur = (n: number) => priced(sym, n);
  // Left and right on one line; too long for that, the right part goes on the next line, still right-aligned.
  const pad = (l: string, r: string, w = W) => {
    const gap = w - l.length - r.length;
    return gap >= 1 ? l + ' '.repeat(gap) + r : `${l}\n${r.padStart(w)}`;
  };
  const cut = (s: string, max: number) => s.length > max ? s.slice(0, max - 1) + '.' : s;

  const { dateStr, timeStr } = parseReceiptDate(d);
  const { net, vat, gross, pct } = vatInfo(d);
  const itemCount = d.items.reduce((s, i) => s + i.qty, 0);
  const currCode = d.currencyCode ?? '';
  const rateNum = Number(d.currencyRate ?? 1);
  const rate = rateNum.toFixed(6);

  // What this shop's receipts show (Settings > Receipts & Invoices).
  const v = shows(d);

  const parts: Uint8Array[] = [
    ESC_INIT,
    ESC_ALIGN_CENTER,
    ...(logo && v.logo ? [logo, bytes(LF)] : []),
    // No "FISCAL TAX INVOICE" up here: it prints once, near the bottom.
    ...storeNameLines(d.storeName, W),
  ];

  if (d.branchName && d.branchName !== d.storeName) {
    parts.push(ESC_BOLD_ON, ...wrapText(d.branchName, W).map((l) => line(l)), ESC_BOLD_OFF);
  }
  if (d.tradingName && d.tradingName !== d.storeName) {
    parts.push(line('T/A'), ESC_BOLD_ON, ...wrapText(d.tradingName, W).map((l) => line(l)), ESC_BOLD_OFF);
  }
  if (d.storeAddress && v.address) {
    for (const seg of d.storeAddress.split(/[,\n]/).map(s => s.trim()).filter(Boolean)) {
      parts.push(...wrapText(seg, W).map((l) => line(l)));
    }
  }
  parts.push(divider('-', W));

  // A restaurant calls its orders by number: it goes big, where the customer sees it first.
  if (d.restaurant && d.orderNum) {
    parts.push(ESC_BOLD_ON, line('ORDER NO.'), ESC_TRIPLE_ON, line(`#${d.orderNum}`), ESC_DWIDTH_OFF, ESC_BOLD_OFF, divider('-', W));
  }

  // Order-info block
  parts.push(ESC_ALIGN_LEFT);
  if (d.orderNum && !d.restaurant) parts.push(ESC_BOLD_ON, line(`Order Num : ${d.orderNum}`), ESC_BOLD_OFF);
  parts.push(line(`Tax Inv No : ${d.reference}`));
  if (d.customerName && v.customer) parts.push(line(`Customer : ${d.customerName}`));
  if (d.covers && v.table) parts.push(line(`Covers : ${d.covers}`));
  if (v.cashier) parts.push(line(`Cashier : ${d.cashier}`));
  if (d.tableNumber && v.table) parts.push(line(`Table : ${d.tableNumber}`));

  parts.push(ESC_ALIGN_CENTER, line(pad(dateStr, timeStr)));
  if (v.vatNote) parts.push(line('All Prices VAT Inclusive'));
  if (d.orderType && v.orderType) {
    parts.push(bytes(LF), ESC_BOLD_ON, line(`** ${orderTypeLabel(d.orderType)} **`), ESC_BOLD_OFF);
  }
  parts.push(ESC_ALIGN_LEFT);
  parts.push(divider('-', W));

  parts.push(ESC_BOLD_ON, line('DESCRIPTION'), ESC_BOLD_OFF);
  parts.push(line(pad('QTY', 'PRICE  TOTAL COST')));
  parts.push(divider('-', W));

  for (const item of d.items) {
    const code = v.itemCodes ? (item.barcode ?? item.sku ?? '') : '';
    if (code) parts.push(line(cut(code, W)));
    parts.push(line(cut(item.name, W)));
    parts.push(line(pad(`  ${item.qty} X  ${cur(item.price * rateNum)}`, cur(item.total * rateNum))));
  }
  parts.push(divider('-', W));

  if (v.tax) {
    parts.push(
      line(pad('Total Excl', cur(net))),
      line(pad(`Output Tax (${pct}%)`, cur(vat))),
      ESC_BOLD_ON, line(pad('Total Incl', cur(gross))), ESC_BOLD_OFF,
      divider('-', W),
    );
  }
  parts.push(ESC_BOLD_ON, line(pad('TOTAL', cur(gross))), ESC_BOLD_OFF);
  // A split sale: its parts print under Payment Summary, its change here, each in its own currency.
  const split = d.splitPayments ? splitRows(d, (code, s) => (/^[\x20-\x7e]*$/.test(s) ? s : `${code} `)) : null;
  if (split) {
    if (v.tendered && split.change) parts.push(line(pad(...split.change)));
  } else if (v.tendered) {
    if (d.amountTendered !== undefined) parts.push(line(pad('TENDERED', cur(d.amountTendered))));
    if (d.change !== undefined && d.change >= 0) parts.push(line(pad('CHANGE', cur(d.change))));
  }
  if (d.loyalty) {
    parts.push(divider('-', W), line(d.loyalty.name.toUpperCase()));
    if (d.loyalty.redeemed) parts.push(line(pad('Points used', `-${d.loyalty.redeemed}`)));
    if (d.loyalty.earned) parts.push(line(pad('Points earned', `+${d.loyalty.earned}`)));
    parts.push(line(pad('Points balance', String(d.loyalty.balance))), divider('-', W));
  }
  if (v.itemCount) parts.push(line(pad('ITEM#', String(itemCount))));

  if (v.payment) {
    parts.push(ESC_BOLD_ON, line('Payment Summary'), ESC_BOLD_OFF, divider('-', W));
    if (split) {
      for (const row of split.parts) parts.push(line(pad(...row)));
    } else {
      parts.push(line(`${d.paymentMethod.replace('_', ' ').toUpperCase()} ${currCode}`));
      if (d.amountTendered !== undefined) {
        parts.push(line(`${cur(d.amountTendered)} @ Rate ${sym}${rate}`));
      }
    }
  }

  // Fiscal footer — business registration details
  parts.push(divider('-', W));
  if (d.storePhone && v.phone) parts.push(line(`Tel : ${d.storePhone}`));
  if (d.storeEmail && v.email) parts.push(line(`Email : ${d.storeEmail}`));
  if (d.vatNumber && v.vatNumber) parts.push(line(`VAT No : ${d.vatNumber}`));
  if (d.tinNumber && v.tinNumber) parts.push(line(`TIN No : ${d.tinNumber}`));
  if (!isFiscalised(d)) {
    if (v.fiscalDevice) {
      if (d.deviceId)   parts.push(line(`Device Id : ${d.deviceId}`));
      if (d.recGn)      parts.push(line(`REC GN : ${d.recGn}`));
      if (d.rec68)      parts.push(line(`REC 68 : ${d.rec68}`));
      if (d.fiscalDay)  parts.push(line(`Fiscal Day : ${d.fiscalDay}`));
    }
  } else {
    if (d.fiscalDeviceId != null) parts.push(line(`Device Id : ${d.fiscalDeviceId}`));
    if (d.fiscalDayNo != null) parts.push(line(`Fiscal Day : ${d.fiscalDayNo}`));
    if (d.fiscalReceiptGlobalNo != null) parts.push(line(`Rec No : ${d.fiscalReceiptGlobalNo}`));
  }

  parts.push(bytes(LF), ESC_ALIGN_CENTER);
  if (printsFiscalTitle(d)) parts.push(ESC_BOLD_ON, line('FISCAL TAX INVOICE'), ESC_BOLD_OFF);
  if (isFiscalised(d)) {
    const qr = escPosQr(d.fiscalQrCodeUrl);
    if (qr) parts.push(qr, bytes(LF));
    if (d.fiscalVerificationCode) parts.push(line('Verification code:'), ESC_BOLD_ON, line(d.fiscalVerificationCode), ESC_BOLD_OFF);
    if (d.fiscalQrCodeUrl) parts.push(line(cut(`Verify at ${d.fiscalQrCodeUrl.split('/').slice(2, 3).join('')}`, W)));
  }
  parts.push(divider('=', W));
  if (v.footer) parts.push(line(d.footer ?? productFullName()));
  parts.push(...escPosRate(d.rate, W));
  parts.push(
    bytes(LF, LF, LF),
    ESC_CUT,
  );

  return concat(...parts);
}

// ---------------------------------------------------------------------------
// Printer roles — each role keeps its own direct USB / Bluetooth connection
// ---------------------------------------------------------------------------
export type PrinterRole = 'receipt' | 'kitchen';

interface UsbConnection { device: any; iface: number; endpoint: number }
// The parts of Web Bluetooth used here (TypeScript's DOM types don't include it).
interface BleCharacteristic {
  properties?: { write?: boolean; writeWithoutResponse?: boolean };
  writeValue(value: BufferSource): Promise<void>;
  writeValueWithoutResponse(value: BufferSource): Promise<void>;
}
interface BleServer { getPrimaryService(uuid: string): Promise<{ getCharacteristics(): Promise<BleCharacteristic[]> }> }
interface BleDevice { id: string; name?: string; gatt?: { connected: boolean; connect(): Promise<BleServer>; disconnect(): void } }
interface WebBluetooth {
  requestDevice(options: { acceptAllDevices: boolean; optionalServices: string[] }): Promise<BleDevice>;
  getDevices?: () => Promise<BleDevice[]>;
}
const webBluetooth = (): WebBluetooth | undefined => (navigator as Navigator & { bluetooth?: WebBluetooth }).bluetooth;

// characteristic is null until the printer is (re)connected.
interface BleConnection { device: BleDevice; characteristic: BleCharacteristic | null }

const usbConnections: Partial<Record<PrinterRole, UsbConnection>> = {};
const bleConnections: Partial<Record<PrinterRole, BleConnection>> = {};

/** Whether this role currently has a live direct (USB/Bluetooth) connection for the given mode. */
export function isPrinterConnected(role: PrinterRole, mode: ReceiptPrintMode): boolean {
  if (mode === 'webusb') return !!usbConnections[role];
  if (mode === 'webbluetooth') return !!bleConnections[role]?.device?.gatt?.connected;
  return false;
}

// ---------------------------------------------------------------------------
// WebUSB printer connection
// ---------------------------------------------------------------------------
async function openUsbDevice(device: any): Promise<UsbConnection> {
  await device.open();
  if (device.configuration === null) await device.selectConfiguration(1);

  let iface = 0;
  let endpoint = 1;
  for (const i of device.configuration!.interfaces) {
    for (const alt of i.alternates) {
      for (const ep of alt.endpoints) {
        if (ep.direction === 'out' && ep.type === 'bulk') {
          iface = i.interfaceNumber;
          endpoint = ep.endpointNumber;
        }
      }
    }
  }

  await device.claimInterface(iface);
  return { device, iface, endpoint };
}

export async function connectUsbPrinter(role: PrinterRole = 'receipt'): Promise<{ name: string; vendorId: number; productId: number }> {
  if (!('usb' in navigator)) throw new Error('WebUSB not supported in this browser');
  const device = await (navigator as any).usb.requestDevice({ filters: [] });
  await disconnectUsbPrinter(role);
  usbConnections[role] = await openUsbDevice(device);
  return { name: device.productName ?? 'USB Printer', vendorId: device.vendorId, productId: device.productId };
}

/**
 * Silently reopens a USB printer this browser was already granted access to
 * (navigator.usb.getDevices needs no user gesture), so a reload doesn't drop
 * the till back to the print dialog. Returns whether it's connected afterwards.
 */
export async function reconnectUsbPrinter(role: PrinterRole, vendorId: number | null, productId: number | null): Promise<boolean> {
  if (usbConnections[role]) return true;
  if (!vendorId || !productId || !('usb' in navigator)) return false;
  try {
    const devices: any[] = await (navigator as any).usb.getDevices();
    const device = devices.find((d) => d.vendorId === vendorId && d.productId === productId);
    if (!device) return false;
    // The same physical printer can't be opened twice — share it if the other role already holds it.
    const other = Object.values(usbConnections).find((c) => c?.device === device);
    usbConnections[role] = other ?? await openUsbDevice(device);
    return true;
  } catch {
    return false;
  }
}

export async function disconnectUsbPrinter(role: PrinterRole = 'receipt'): Promise<void> {
  const conn = usbConnections[role];
  if (!conn) return;
  delete usbConnections[role];
  // Leave the device open if the other role is printing to the same printer.
  if (Object.values(usbConnections).some((c) => c?.device === conn.device)) return;
  try { await conn.device.releaseInterface(conn.iface); } catch {}
  try { await conn.device.close(); } catch {}
}

// One write at a time per printer: a drawer kick and the bill it goes with
// must not interleave mid-command, and Bluetooth refuses a second write while
// one is still going.
const directQueues: Partial<Record<PrinterRole, Promise<unknown>>> = {};
function queued(role: PrinterRole, job: () => Promise<void>): Promise<void> {
  const run = (directQueues[role] ?? Promise.resolve()).then(job);
  directQueues[role] = run.catch(() => {});
  return run;
}

function sendToUsb(data: Uint8Array, role: PrinterRole = 'receipt'): Promise<void> {
  return queued(role, async () => {
    const conn = usbConnections[role];
    if (!conn) throw new Error('No USB printer connected');
    await conn.device.transferOut(conn.endpoint, data);
  });
}

// ---------------------------------------------------------------------------
// Web Bluetooth printer connection — the genuine no-dialog path for a
// Bluetooth thermal printer from a plain browser tab (no desktop app needed).
// Unlike USB, thermal printers don't share one standard Bluetooth LE profile;
// this covers the common ESC/POS BLE printer service plus the generic BLE-UART
// serial services several cheap printer boards reuse. Most inexpensive 58/80mm
// Bluetooth receipt printers are covered; a handful of vendor-proprietary ones
// are not — those still work via the "System Print Dialog" mode instead.
// ---------------------------------------------------------------------------
const BLE_PRINTER_SERVICES = [
  '000018f0-0000-1000-8000-00805f9b34fb', // common ESC/POS BLE printer service
  '0000ffe0-0000-1000-8000-00805f9b34fb', // HM-10 style BLE-UART
  '49535343-fe7d-4ae5-8fa9-9fafd205e455', // Microchip/RN-series BLE serial
  'e7810a71-73ae-499d-8c15-faa9aef0c3f2', // Nordic UART-style custom service
];

// How long to wait for a printer that was switched off, asleep or out of range.
const BLE_CONNECT_MS = 12000;

/** Connects to the printer and finds what it prints through. */
async function openBle(device: BleDevice): Promise<BleCharacteristic> {
  const gatt = device.gatt;
  if (!gatt) throw new Error('Connected, but no printable service found on this device — it may use a proprietary protocol');
  let timer: ReturnType<typeof setTimeout> | undefined;
  const gaveUp = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('timeout')), BLE_CONNECT_MS);
  });
  try {
    const server = await Promise.race([gatt.connect(), gaveUp]);
    for (const serviceUuid of BLE_PRINTER_SERVICES) {
      try {
        const service = await Promise.race([server.getPrimaryService(serviceUuid), gaveUp]);
        const chars = await service.getCharacteristics();
        const characteristic = chars.find((c) => c.properties?.writeWithoutResponse || c.properties?.write);
        if (characteristic) return characteristic;
      } catch (e) {
        if ((e as Error)?.message === 'timeout') throw e;
        // This device doesn't expose that particular service — try the next one.
      }
    }
    try { gatt.disconnect(); } catch { /* already gone */ }
    throw new Error('Connected, but no printable service found on this device — it may use a proprietary protocol');
  } finally {
    clearTimeout(timer);
  }
}

/** Lets go of a printer's connection, unless a role still prints to it. */
function releaseBle(device: BleDevice): void {
  if (Object.values(bleConnections).some((c) => c?.device === device)) return;
  if (device.gatt?.connected) {
    try { device.gatt.disconnect(); } catch { /* already gone */ }
  }
}

export async function connectBluetoothPrinter(role: PrinterRole = 'receipt'): Promise<{ name: string; id: string }> {
  const bluetooth = webBluetooth();
  if (!bluetooth) throw new Error('Web Bluetooth not supported in this browser');
  const device = await bluetooth.requestDevice({
    acceptAllDevices: true,
    optionalServices: BLE_PRINTER_SERVICES,
  });
  const characteristic = await openBle(device);

  const previous = bleConnections[role];
  bleConnections[role] = { device, characteristic };
  // The other role printing to this same printer uses the fresh connection too.
  for (const c of Object.values(bleConnections)) if (c?.device === device) c.characteristic = characteristic;
  // Let go of the printer this role used before — but not when it's this one:
  // the browser hands back the same device every time, and disconnecting it
  // cut the connection just made (reconnected after the printer was switched
  // off and on, it showed connected and nothing printed: "GATT Server is
  // disconnected").
  if (previous && previous.device !== device) releaseBle(previous.device);
  return { name: device.name ?? 'Bluetooth Printer', id: device.id };
}

/**
 * After Core is reopened: finds the role's printer again among those this
 * browser remembers (navigator.bluetooth.getDevices, no tap needed) and
 * connects in the background. Browsers without it need one tap to reconnect —
 * the till offers that button when a bill is ready. Returns whether the
 * printer was found.
 */
export async function reconnectBluetoothPrinter(role: PrinterRole, deviceId: string | null | undefined): Promise<boolean> {
  if (bleConnections[role]) return true;
  const getDevices = webBluetooth()?.getDevices;
  if (!deviceId || typeof getDevices !== 'function') return false;
  try {
    const device = (await getDevices.call(webBluetooth())).find((d) => d.id === deviceId);
    if (!device) return false;
    bleConnections[role] = { device, characteristic: null };
    // Connect now so the first bill is quick; if the printer is off, the first bill connects.
    void readyBle(role).catch(() => {});
    return true;
  } catch {
    return false;
  }
}

export async function disconnectBluetoothPrinter(role: PrinterRole = 'receipt'): Promise<void> {
  const conn = bleConnections[role];
  if (!conn) return;
  delete bleConnections[role];
  releaseBle(conn.device);
}

/**
 * The role's printer ready to print, connecting again if the connection
 * dropped (the printer was switched off and on, went out of range, or the
 * tablet slept). The page already holds the printer, so no tap is needed.
 */
async function readyBle(role: PrinterRole, fresh = false): Promise<BleCharacteristic> {
  const conn = bleConnections[role];
  if (!conn) throw new Error('No Bluetooth printer connected');
  if (!fresh && conn.characteristic && conn.device.gatt?.connected) return conn.characteristic;
  if (fresh) {
    // The connection may say it's up after the printer went away: start again.
    try { conn.device.gatt?.disconnect(); } catch { /* already gone */ }
  }
  try {
    const characteristic = await openBle(conn.device);
    for (const c of Object.values(bleConnections)) if (c?.device === conn.device) c.characteristic = characteristic;
    return characteristic;
  } catch (e) {
    conn.characteristic = null;
    if ((e as Error)?.message?.startsWith('Connected, but')) throw e;
    throw new Error(`The Bluetooth printer${conn.device.name ? ` (${conn.device.name})` : ''} isn't answering — check it's switched on and nearby, then try again.`);
  }
}

class NothingSent extends Error {}

async function writeBle(characteristic: BleCharacteristic, data: Uint8Array): Promise<void> {
  // BLE writes are capped by the negotiated ATT MTU (often just 20 bytes) —
  // chunk so this works regardless of what the connected stack negotiated.
  const CHUNK = 100;
  const canWriteWithoutResponse = !!characteristic.properties?.writeWithoutResponse;
  for (let offset = 0; offset < data.length; offset += CHUNK) {
    const chunk = data.slice(offset, offset + CHUNK);
    try {
      if (canWriteWithoutResponse) await characteristic.writeValueWithoutResponse(chunk);
      else await characteristic.writeValue(chunk);
    } catch (e) {
      throw offset === 0 ? new NothingSent((e as Error)?.message ?? String(e)) : e;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
}

function sendToBluetooth(data: Uint8Array, role: PrinterRole = 'receipt'): Promise<void> {
  return queued(role, async () => {
    try {
      await writeBle(await readyBle(role), data);
    } catch (e) {
      // A connection that dropped without saying so: connect afresh and send
      // again — only when none of it reached the printer, so a bill that was
      // cut off half way isn't printed twice.
      if (!(e instanceof NothingSent)) throw e;
      await writeBle(await readyBle(role, true), data);
    }
  });
}

/**
 * A bill on a role's Bluetooth printer. When it can't print — the printer is
 * off, or Core was reopened and the browser needs a tap before it may connect
 * again — a button on the till's screen prints it with one tap.
 */
async function printOverBluetooth(bytes: Uint8Array, role: PrinterRole, what: string): Promise<void> {
  if (!bleConnections[role]) {
    offerTapToPrint(`${what} is ready — the Bluetooth printer needs connecting again.`, 'Connect & print', async () => {
      const info = await connectBluetoothPrinter(role);
      useHardwareStore.getState().update(role === 'receipt'
        ? { printerName: info.name, printerBluetoothId: info.id }
        : { kitchenPrinterName: info.name, kitchenPrinterBluetoothId: info.id });
      await sendToBluetooth(bytes, role);
    }, `ble-${role}`);
    return;
  }
  try {
    await sendToBluetooth(bytes, role);
  } catch (e) {
    offerTapToPrint(`${what} didn't print. ${(e as Error)?.message ?? ''}`, 'Try again', () => sendToBluetooth(bytes, role), `ble-${role}`);
  }
}

// ---------------------------------------------------------------------------
// Cash drawer — its cable plugs into the bill (receipt) printer, which opens
// it on the ESC/POS "kick" command. Only a job of the printer's own bytes can
// carry that: USB, Bluetooth, RawBT, or a Windows printer through QZ Tray or
// the Core Bridge. A page sent to the print dialog, or printed by the desktop
// app, can't — there the printer's Windows driver has to open it.
// ---------------------------------------------------------------------------

/** Whether the bill can carry the drawer's open command this way of printing. */
export function canKickDrawer(mode: ReceiptPrintMode): boolean {
  if (mode === 'webusb' || mode === 'webbluetooth' || mode === 'rawbt') return true;
  return mode === 'system' && canChoosePrinters() && !isSystemPrintAvailable();
}

const DRAWER_BY_DRIVER =
  "switch on the cash drawer in the receipt printer's Windows Printing Preferences (often “Open cash drawer” / “Cash drawer: before printing”), so the printer opens it with every bill";

/** Why the drawer can't be opened from here this way of printing. */
export function drawerProblem(mode: ReceiptPrintMode): string | null {
  if (canKickDrawer(mode)) return null;
  if (mode === 'none') return 'Bills are switched off (Hardware → Receipt Printer), and the drawer opens through the bill printer.';
  if (mode === 'system' && isSystemPrintAvailable()) {
    return `The desktop app prints bills as pages, which can't carry the drawer's open command — ${DRAWER_BY_DRIVER}.`;
  }
  return "Bills go to the print dialog, which can't send the printer the drawer's open command. In Hardware → Receipt Printer, "
    + `print straight to the printer (Choose Printers through QZ Tray or the Core Bridge, or Direct USB) — or ${DRAWER_BY_DRIVER}.`;
}

/** Whether a sale paid this way opens the drawer: Hardware → Cash Drawer on, and some of it paid in cash. */
export function drawerOpensFor(payments: Array<{ method?: string }> | undefined): boolean {
  return useHardwareStore.getState().cashDrawerEnabled && (payments ?? []).some((p) => p.method === 'cash');
}

/**
 * Opens the cash drawer through the bill printer, the way this till prints
 * bills (Hardware → Receipt Printer) unless told otherwise. Throws, saying
 * why, when it can't.
 */
export async function openCashDrawer(
  mode: ReceiptPrintMode = useHardwareStore.getState().printerMode,
  printers: ChosenPrinter[] = useHardwareStore.getState().receiptPrinters,
): Promise<void> {
  const problem = drawerProblem(mode);
  if (problem) throw new Error(problem);
  if (mode === 'webusb') {
    if (!usbConnections.receipt) throw new Error("The USB receipt printer isn't connected — connect it in Hardware → Receipt Printer.");
    await sendToUsb(CASH_DRAWER, 'receipt');
    return;
  }
  if (mode === 'webbluetooth') {
    if (!bleConnections.receipt) throw new Error("The Bluetooth receipt printer isn't connected — connect it in Hardware → Receipt Printer.");
    await sendToBluetooth(CASH_DRAWER, 'receipt');
    return;
  }
  if (mode === 'rawbt') {
    await printViaRawbt(CASH_DRAWER, 'The cash drawer');
    return;
  }
  // Windows printers through QZ Tray / the Core Bridge: every ticked bill
  // printer (one without a drawer ignores the command).
  const rolls = printers.filter((p) => p.paper !== 'a4');
  if (rolls.length === 0) throw new Error('No bill printer ticked in Hardware → Receipt Printer.');
  const { failed, problems } = await printOnChosen(rolls, () => '', () => CASH_DRAWER);
  if (failed.length === rolls.length) throw new Error(problems);
}

// ---------------------------------------------------------------------------
// Print receipt
// ---------------------------------------------------------------------------
export async function printReceipt(
  data: ReceiptData,
  mode: ResolvedPrintMode = 'browser',
  /** Mode 'system': the bill prints on each of these. */
  printers: ChosenPrinter[] = [],
): Promise<void> {
  // The drawer opens straight away, not once the bill has its fiscal result.
  // Through RawBT the command rides on the bill instead: each job there is a
  // trip out to the RawBT app. A page (the print dialog, the desktop app)
  // can't carry it — the printer's driver opens the drawer there, if set to.
  const kick = data.openDrawer && canKickDrawer(mode) && mode !== 'rawbt'
    ? openCashDrawer(mode, printers).then(() => null, (e: any) => String(e?.message ?? e))
    : null;
  await printBill(data, mode, printers);
  const drawerFailed = await kick;
  if (drawerFailed) throw new Error(`Cash drawer didn't open — ${drawerFailed}`);
}

async function printBill(data: ReceiptData, mode: ResolvedPrintMode, printers: ChosenPrinter[]): Promise<void> {
  // Printing straight to a printer can wait for the receipt's fiscal result;
  // the print dialog's window can't open late (popup blockers), so it waits inside.
  const direct = (mode === 'webusb' && !!usbConnections.receipt) || mode === 'webbluetooth'
    || (mode === 'system' && printers.length > 0) || mode === 'rawbt';
  if (direct) data = await withFiscalResult(data);

  if (mode === 'rawbt') {
    const bill = buildEscPosReceipt(data, await escPosLogo(data.logo));
    await printViaRawbt(data.openDrawer ? concat(CASH_DRAWER, bill) : bill, 'The receipt');
    return;
  }
  if (mode === 'webusb' && usbConnections.receipt) {
    await sendToUsb(buildEscPosReceipt(data, await escPosLogo(data.logo)), 'receipt');
    return;
  }
  if (mode === 'webbluetooth') {
    // Not connected (Core was reopened): a button connects and prints, rather than the print dialog.
    await printOverBluetooth(buildEscPosReceipt(data, await escPosLogo(data.logo)), 'receipt', 'The receipt');
    return;
  }
  if (mode === 'system') {
    if (printers.length === 0) {
      await browserPrintReceipt(data);
      throw new Error('No bill printer ticked in Hardware > Receipt Printer — opened the print dialog instead.');
    }
    const desktop = isSystemPrintAvailable();
    const qrImageDataUrl = desktop ? await renderFiscalQrDataUrl(data.fiscalQrCodeUrl) : undefined;
    const logo = desktop ? await htmlLogo(data.logo) : undefined;
    // The logo sized for each roll the printers take.
    const logos = new Map<ChosenPrinter['paper'], Uint8Array | null>();
    if (!desktop) for (const p of printers) if (!logos.has(p.paper)) logos.set(p.paper, await escPosLogo(data.logo, p.paper));
    const { failed, problems } = await printOnChosen(printers,
      (p) => buildReceiptHtml(data, { paperWidth: p.paper }, qrImageDataUrl, logo),
      (p) => buildEscPosReceipt(data, logos.get(p.paper) ?? null, escPosColumns(p.paper)));
    // The customer still gets a bill when none of the printers could print it.
    if (failed.length === printers.length) {
      await browserPrintReceipt(data);
      throw new Error(`Bill not printed — ${problems}. Opened the print dialog instead.`);
    }
    if (failed.length > 0) throw new Error(`Bill not printed on ${problems}`);
    return;
  }
  await browserPrintReceipt(data);
}

// ---------------------------------------------------------------------------
// Kitchen order ticket — what the back needs to cook: table, waiter, time and
// items in large type. No prices, no payment details.
// ---------------------------------------------------------------------------
export interface KitchenTicketItem {
  name: string;
  qty: number;
  soldByWeight?: boolean;
  /** Which chosen kitchen printers take this line (their categories). */
  categoryId?: number;
  /** The kitchen station it's made at: its product's, or the default station. */
  stationId?: number;
}

export interface KitchenTicketData {
  /** e.g. "NEW ORDER", or "ADD TO ORDER" when a table orders more later. */
  title: string;
  ticket?: string;
  table?: string;
  orderType?: 'sit_in' | 'takeaway' | 'delivery';
  covers?: number;
  waiter?: string;
  customerName?: string;
  items: KitchenTicketItem[];
  note?: string;
  date?: Date;
}

type KitchenRoute = Pick<ChosenPrinter, 'categoryIds' | 'stationIds'>;

/**
 * The lines of an order that `printer`, one of this till's kitchen
 * `printers`, prints. A line whose station one of them prints goes only to
 * the printers for that station. Every other line — no station, or one this
 * till doesn't print — goes by category to the printers with no station, as
 * before there were stations (no categories = every item).
 */
export function kitchenLinesFor<T extends KitchenTicketItem>(printer: KitchenRoute, printers: KitchenRoute[], items: T[]): T[] {
  const printed = new Set(printers.flatMap((p) => p.stationIds ?? []));
  const stations = printer.stationIds ?? [];
  return items.filter((item) => (item.stationId != null && printed.has(item.stationId)
    ? stations.includes(item.stationId)
    : stations.length === 0 && (printer.categoryIds.length === 0 || (item.categoryId != null && printer.categoryIds.includes(item.categoryId)))));
}

/** What a kitchen ticket calls the order: the sale's order number once it exists, else `fallback` (the cart's own ticket number). */
export function kitchenOrderLabel(sale: any, fallback: string): string {
  return sale?.order_number != null ? `#${sale.order_number}` : sale?.reference ?? fallback;
}

function kitchenQty(item: KitchenTicketItem): string {
  return item.soldByWeight ? `${item.qty.toFixed(3)}kg` : `${+item.qty.toFixed(3)}`;
}

/**
 * The shop's name at the top of a receipt, as big as it fits and never cut
 * short ("Abroad Enterprises Pvt Ltd" once printed as "Abroad Enterpri."):
 * double width and height when it fits on two lines of half the characters,
 * whole words to a line; otherwise double height alone, which keeps a full
 * line of characters, wrapped at spaces.
 */
function storeNameLines(name: string, W: number): Uint8Array[] {
  const half = Math.floor(W / 2);
  const wide = wrapText(name, half);
  if (wide.length <= 2 && name.split(/\s+/).every((word) => word.length <= half)) {
    return [ESC_DWIDTH_ON, ...wide.map((l) => line(l)), ESC_DWIDTH_OFF];
  }
  return [ESC_DHEIGHT_ON, ...wrapText(name, W).map((l) => line(l)), ESC_DWIDTH_OFF];
}

/** Word-wraps to `width` columns (ESC/POS has no automatic wrapping we can rely on). */
function wrapText(textValue: string, width: number): string[] {
  const words = textValue.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let current = '';
  for (const word of words) {
    if (!current) current = word;
    else if ((current + ' ' + word).length <= width) current += ' ' + word;
    else { lines.push(current); current = word; }
    while (current.length > width) { lines.push(current.slice(0, width)); current = current.slice(width); }
  }
  if (current) lines.push(current);
  return lines.length ? lines : [''];
}

function buildEscPosKitchenTicket(d: KitchenTicketData, cols = 32): Uint8Array {
  const time = formatShopTime(d.date ?? actualNow(), false);
  const parts: Uint8Array[] = [
    ESC_INIT,
    ESC_ALIGN_CENTER, ESC_BOLD_ON, ESC_DWIDTH_ON, line(d.title), ESC_DWIDTH_OFF, ESC_BOLD_OFF,
  ];
  if (d.table) parts.push(ESC_DWIDTH_ON, line(d.table), ESC_DWIDTH_OFF);
  else if (d.orderType && d.orderType !== 'sit_in') parts.push(ESC_DWIDTH_ON, line(orderTypeLabel(d.orderType).toUpperCase()), ESC_DWIDTH_OFF);
  parts.push(ESC_ALIGN_LEFT, divider('=', cols));
  if (d.ticket) parts.push(ESC_BOLD_ON, line(`Order: ${d.ticket}`), ESC_BOLD_OFF);
  parts.push(line(`Time: ${time}`));
  if (d.waiter) parts.push(line(`Waiter: ${d.waiter}`));
  if (d.covers) parts.push(line(`Covers: ${d.covers}`));
  if (d.customerName) parts.push(line(`Customer: ${d.customerName}`));
  parts.push(divider('=', cols));
  // Double-height/width items: half the columns (16 at 58mm).
  parts.push(ESC_BOLD_ON, ESC_DWIDTH_ON);
  for (const item of d.items) {
    const prefix = `${kitchenQty(item)} x `;
    wrapText(item.name, cols / 2 - prefix.length).forEach((segment, i) => {
      parts.push(line(i === 0 ? prefix + segment : ' '.repeat(prefix.length) + segment));
    });
  }
  parts.push(ESC_DWIDTH_OFF, ESC_BOLD_OFF);
  if (d.note) {
    parts.push(divider('-', cols));
    parts.push(ESC_BOLD_ON, line('NOTE:'), ESC_BOLD_OFF);
    wrapText(d.note, cols).forEach((l) => parts.push(line(l)));
  }
  parts.push(divider('=', cols), line(), line(), line(), ESC_CUT);
  return concat(...parts);
}

function escapeHtml(v: string): string {
  return v.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
}

export function buildKitchenTicketHtml(d: KitchenTicketData): string {
  const time = formatShopTime(d.date ?? actualNow(), false);
  const where = d.table || (d.orderType && d.orderType !== 'sit_in' ? orderTypeLabel(d.orderType) : '');
  const meta = (d.ticket ? `<div class="order">Order: ${escapeHtml(d.ticket)}</div>` : '') + [
    `Time: ${time}`, d.waiter && `Waiter: ${d.waiter}`,
    d.covers && `Covers: ${d.covers}`, d.customerName && `Customer: ${d.customerName}`,
  ].filter(Boolean).map((m) => `<div>${escapeHtml(String(m))}</div>`).join('');
  const items = d.items.map((item) =>
    `<tr><td class="qty">${escapeHtml(kitchenQty(item))}</td><td>${escapeHtml(item.name)}</td></tr>`).join('');
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Kitchen Order</title>
<style>
  * { margin:0; padding:0; box-sizing:border-box; }
  body { font-family:'Courier New',monospace; width:72mm; padding:3mm; color:#000; }
  .title { text-align:center; font-size:22px; font-weight:900; }
  .where { text-align:center; font-size:26px; font-weight:900; margin-top:2px; }
  .rule { border-top:2px dashed #000; margin:6px 0; }
  .meta { font-size:13px; line-height:1.4; }
  .order { font-size:16px; font-weight:900; }
  table { width:100%; border-collapse:collapse; font-size:20px; font-weight:800; }
  td { padding:3px 0; vertical-align:top; }
  td.qty { width:1%; white-space:nowrap; padding-right:8px; }
  .note { font-size:15px; font-weight:700; white-space:pre-wrap; }
  @media print { @page { margin:0; size:80mm auto; } }
</style></head><body>
<div class="title">${escapeHtml(d.title)}</div>
${where ? `<div class="where">${escapeHtml(where)}</div>` : ''}
<div class="rule"></div><div class="meta">${meta}</div><div class="rule"></div>
<table>${items}</table>
${d.note ? `<div class="rule"></div><div class="note">NOTE: ${escapeHtml(d.note)}</div>` : ''}
<div class="rule"></div>
</body></html>`;
}

export async function printKitchenTicket(
  data: KitchenTicketData,
  mode: ResolvedPrintMode = 'browser',
  /** Mode 'system': each prints its share of the lines, kitchenLinesFor (all of them with `allItems`, for a test ticket). */
  printers: ChosenPrinter[] = [],
  { allItems = false }: { allItems?: boolean } = {},
): Promise<void> {
  if (mode === 'rawbt') {
    await printViaRawbt(buildEscPosKitchenTicket(data), 'The kitchen ticket');
    return;
  }
  if ((mode === 'webusb' && usbConnections.kitchen) || (mode === 'webbluetooth' && bleConnections.kitchen)) {
    const ticket = buildEscPosKitchenTicket(data);
    try {
      await (mode === 'webusb' ? sendToUsb(ticket, 'kitchen') : sendToBluetooth(ticket, 'kitchen'));
    } catch (error: any) {
      // Unplugged, switched off or out of Bluetooth range: the kitchen still gets the order.
      const reason = String(error?.message ?? error).trim().replace(/\.$/, '');
      console.warn(`Kitchen ticket ${data.ticket ?? ''} not printed: ${reason}`);
      browserPrintKitchenTicket(data);
      throw new Error(`Kitchen ticket not printed — ${reason}. Opened the print dialog instead.`, { cause: error });
    }
    return;
  }
  if (mode === 'system') {
    if (printers.length === 0) {
      browserPrintKitchenTicket(data);
      throw new Error('No kitchen printer ticked in Hardware > Kitchen Printer — opened the print dialog instead.');
    }
    const jobs = printers
      .map((p) => ({ name: p.name, paper: p.paper, ticket: { ...data, items: allItems ? data.items : kitchenLinesFor(p, printers, data.items) } }))
      .filter((job) => job.ticket.items.length > 0);
    if (jobs.length === 0) return; // nothing on this order for any of them
    const { failed, problems } = await printOnChosen(jobs,
      (job) => buildKitchenTicketHtml(job.ticket),
      (job) => buildEscPosKitchenTicket(job.ticket, escPosColumns(job.paper)));
    if (failed.length === 0) return;
    console.warn(`Kitchen ticket ${data.ticket ?? ''} not printed on ${problems}`);
    // The kitchen still gets every line no printer managed to print.
    const printed = new Set(jobs.filter((job) => !failed.includes(job)).flatMap((job) => job.ticket.items));
    const missed = data.items.filter((i) => !printed.has(i) && failed.some((job) => job.ticket.items.includes(i)));
    if (missed.length > 0) {
      browserPrintKitchenTicket({ ...data, items: missed });
      throw new Error(failed.length === jobs.length
        ? `Kitchen ticket not printed — ${problems}. Opened the print dialog instead.`
        : `Kitchen ticket not printed on ${problems}. Opened the print dialog for its items instead.`);
    }
    throw new Error(`Kitchen ticket not printed on ${problems}`);
  }
  browserPrintKitchenTicket(data);
}

function browserPrintKitchenTicket(data: KitchenTicketData): void {
  const w = window.open('', '_blank', 'width=320,height=600,toolbar=0,scrollbars=1');
  if (!w) throw new Error('Allow popups to print kitchen orders');
  w.document.write(buildKitchenTicketHtml(data));
  w.document.close();
  w.focus();
  setTimeout(() => { w.print(); w.close(); }, 300);
}

// ---------------------------------------------------------------------------
// Browser print — layout driven by ReceiptSettings
// ---------------------------------------------------------------------------
import { loadReceiptSettings, FONT_FAMILY_MAP, type ReceiptSettings } from '../receiptSettings';
import { receiptShowFromSettings, effectiveReceiptShow, type ReceiptShow } from '../receiptOptions';
import QRCode from 'qrcode';

/** Renders the ZIMRA QR deep-link as a data-URL PNG for the browser/HTML receipt layout. Returns undefined if generation fails (printer.ts must never let a QR-image bug block printing). */
async function renderFiscalQrDataUrl(qrCodeUrl?: string): Promise<string | undefined> {
  if (!qrCodeUrl) return undefined;
  try {
    return await QRCode.toDataURL(qrCodeUrl, { margin: 1, width: 140 });
  } catch {
    return undefined;
  }
}

// A speech bubble with a star in it, over the "Scan to rate us" block.
const RATE_ICON = '<svg viewBox="0 0 26 23" width="26" height="23" aria-hidden="true"><path d="M4 1h18a3 3 0 0 1 3 3v10a3 3 0 0 1-3 3H11l-5 4.5V17H4a3 3 0 0 1-3-3V4a3 3 0 0 1 3-3z" fill="none" stroke="#000" stroke-width="2" stroke-linejoin="round"/><path d="M13 4l1.23 3.3 3.53.16-2.76 2.19.94 3.4L13 11.1l-2.94 1.95.94-3.4-2.76-2.19 3.53-.16z" fill="#000"/></svg>';

/** The "Scan to rate us" block's styles, sized for the paper. */
function rateCss(fontSize: number, paper: ReceiptSettings['paperWidth']): string {
  const qr = paper === 'a4' ? 40 : paper === '80mm' ? 34 : 30;
  return `
  .rate { text-align:center; margin-top:8px; }
  .rate-icon { display:flex; align-items:center; justify-content:center; gap:6px; }
  .rate-icon .ln { flex:0 1 28%; border-top:1.5px solid #000; }
  .rate-q { font-family:Arial, Helvetica, sans-serif; font-weight:900; font-style:italic; font-size:${fontSize + 4}px; line-height:1.15; margin:4px 2px 5px; }
  .rate-cta { display:inline-block; background:#000; color:#fff; font-family:Arial, Helvetica, sans-serif; font-weight:bold; font-size:${fontSize + 1}px; border-radius:999px; padding:2px 16px 3px; -webkit-print-color-adjust:exact; print-color-adjust:exact; }
  .rate-qr { position:relative; display:inline-block; padding:5px; margin-top:6px; }
  .rate-qr svg { display:block; width:${qr}mm; height:${qr}mm; }
  .rate-qr i { position:absolute; width:10px; height:10px; border:0 solid #000; }
  .rate-qr .tl { top:0; left:0; border-top-width:2px; border-left-width:2px; }
  .rate-qr .tr { top:0; right:0; border-top-width:2px; border-right-width:2px; }
  .rate-qr .bl { bottom:0; left:0; border-bottom-width:2px; border-left-width:2px; }
  .rate-qr .br { bottom:0; right:0; border-bottom-width:2px; border-right-width:2px; }
  .rate-link { font-size:${Math.max(8, fontSize - 2)}px; margin-top:1px; }`;
}

/** "Scan to rate us" at the bottom of the receipt (Settings > Customer Feedback); nothing when it's off. */
function rateBlockHtml(r?: ReceiptRate): string {
  if (!r) return '';
  let qr: string;
  try {
    qr = qrSvg(r.url);
  } catch {
    return ''; // A link too long for a QR code never stops the receipt printing.
  }
  return `<div class="rate">
<div class="rate-icon"><span class="ln"></span>${RATE_ICON}<span class="ln"></span></div>
<div class="rate-q">${escapeHtml(r.heading)}</div>
<div class="rate-cta">${escapeHtml(r.cta)}</div>
<div><div class="rate-qr">${qr}<i class="tl"></i><i class="tr"></i><i class="bl"></i><i class="br"></i></div></div>
<div class="rate-link">${escapeHtml(siteHost(r.url))}/rate</div>
</div>`;
}

/** Just the "Scan to rate us" block, as it prints at the bottom of a receipt — Settings' preview. */
export function buildRatePreviewHtml(r: ReceiptRate, settings?: Partial<ReceiptSettings>): string {
  const s: ReceiptSettings = { ...loadReceiptSettings(), ...settings };
  const font = FONT_FAMILY_MAP[s.fontFamily] ?? FONT_FAMILY_MAP.courier;
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
  * { margin:0; padding:0; box-sizing:border-box; }
  body { font-family:${font}; font-size:${s.fontSize}px; width:${s.paperWidth === 'a4' ? '100%' : s.paperWidth}; padding:3mm; color:#000; background:#fff; }
  ${rateCss(s.fontSize, s.paperWidth)}
</style></head><body>${rateBlockHtml(r)}</body></html>`;
}

function dividerCss(style: ReceiptSettings['dividerStyle']): string {
  if (style === 'solid')  return 'border-top:1px solid #000; margin:4px 0;';
  if (style === 'double') return 'border-top:3px double #000; margin:4px 0;';
  return 'border-top:1px dashed #000; margin:4px 0;';
}

export function buildReceiptHtml(d: ReceiptData, settings?: Partial<ReceiptSettings>, qrImageDataUrl?: string, logo?: HtmlLogo): string {
  const s: ReceiptSettings = { ...loadReceiptSettings(), ...settings };
  const { dateStr, timeStr } = parseReceiptDate(d);
  const { net, vat, gross, pct } = vatInfo(d);
  const sym = escapeHtml(d.currency ?? '');
  const cur = (n: number) => priced(sym, Number(n));
  const itemCount = d.items.reduce((sum, i) => sum + i.qty, 0);
  const currCode = d.currencyCode ?? '';
  const rateNum = Number(d.currencyRate ?? 1);
  const rate = rateNum.toFixed(6);
  const font = FONT_FAMILY_MAP[s.fontFamily] ?? FONT_FAMILY_MAP.courier;
  const pageSize = s.paperWidth === 'a4' ? 'A4' : `${s.paperWidth} auto`;
  const bodyWidth = s.paperWidth === 'a4' ? '190mm' : s.paperWidth;
  const dvCss = dividerCss(s.dividerStyle);
  // What this shop's receipts show (Settings > Receipts & Invoices) — the
  // layout, font and paper above are this device's own (Hardware > Receipt).
  const v = shows(d);
  // A receipt ZIMRA has fiscalised needs its QR code and verification code,
  // which only the fiscal layout prints — whatever this device's layout is.
  const layout = isFiscalised(d) ? 'fiscal' : s.layout;
  // A split sale: each part and the change in its own currency, in place of one method and tendered amount.
  const split = d.splitPayments ? splitRows(d, (_code, s) => s) : null;
  const splitChangeHtml = split?.change && v.tendered ? splitRowsHtml([split.change]) : '';
  // The VAT breakdown (Settings > Receipts & Invoices) — every layout prints it when it's on.
  const vatRows = v.tax ? `
<div class="row"><span>Total Excl VAT</span><span class="v">${cur(net)}</span></div>
<div class="row"><span>VAT (${pct}%)</span><span class="v">${cur(vat)}</span></div>` : '';

  const addrLines = d.storeAddress && v.address
    ? d.storeAddress.split(/[,\n]/).map(x => x.trim()).filter(Boolean)
        .map(x => `<div class="center">${x}</div>`).join('')
    : '';
  // Sized like the printer's raster (8 dots to the mm): the roll's width,
  // unless that makes it taller than its box or more than 3× its own size.
  const logoMaxHeight = s.paperWidth === 'a4' ? 32 : LOGO_DOTS[s.paperWidth === '58mm' ? '58mm' : '80mm'].height / 8;
  const logoWidth = logo && Math.floor(10 * Math.min(LOGO_MAX_ENLARGE * logo.width / 8, logoMaxHeight * logo.width / logo.height)) / 10;
  const logoHtml = !v.logo ? ''
    : logo ? `<img class="logo" src="${escapeHtml(logo.src)}" alt="" style="width:min(100%, ${logoWidth}mm)">`
    : d.logo ? `<img class="logo" src="${escapeHtml(d.logo)}" alt="">` : '';
  // A restaurant calls its orders by number: it goes big, where the customer sees it first.
  const orderNoHtml = d.restaurant && d.orderNum
    ? `<div class="order-no"><div>ORDER NO.</div><div class="num">#${escapeHtml(d.orderNum)}</div></div>`
    : '';

  const commonCss = `
  * { margin:0; padding:0; box-sizing:border-box; }
  body { font-family:${font}; font-size:${s.fontSize}px; width:${bodyWidth}; padding:3mm; color:#000; background:#fff; }
  .center { text-align:center; }
  .bold   { font-weight:bold; }
  .large  { font-size:${s.fontSize + 4}px; font-weight:bold; }
  .divider { ${dvCss} }
  .solid   { border-top:2px solid #000; margin:4px 0; }
  .row { display:flex; justify-content:space-between; padding:1px 0; }
  .row .v { text-align:right; white-space:nowrap; }
  .item-code { color:#555; font-size:${s.fontSize - 1}px; }
  .item-name { font-weight:bold; padding:1px 0; }
  .item-detail { display:flex; justify-content:space-between; padding:1px 8px 3px; }
  .col-hdr { display:flex; justify-content:space-between; font-weight:bold; border-bottom:1px dashed #000; padding-bottom:2px; margin-bottom:2px; }
  .logo { display:block; max-width:100%; max-height:${logoMaxHeight}mm; margin:0 auto 4px; }
  .order-no { text-align:center; font-weight:bold; border:2px solid #000; padding:2px 0 4px; margin:4px 0; }
  .order-no .num { font-size:${s.fontSize * 3}px; font-weight:900; line-height:1.1; }
  ${d.rate ? rateCss(s.fontSize, s.paperWidth) : ''}
  @media print { @page { margin:0; size:${pageSize}; } body { padding:1mm; } }`;

  // ── Fiscal layout (default) ──────────────────────────────────────────────
  if (layout === 'fiscal') {
    const itemRows = d.items.map(i => {
      const code = v.itemCodes ? (i.barcode ?? i.sku ?? '') : '';
      return `${code ? `<div class="item-code">${code}</div>` : ''}
<div class="item-name">${i.name}</div>
<div class="item-detail"><span>${i.qty} X &nbsp;${cur(i.price * rateNum)}</span><span>${cur(i.total * rateNum)}</span></div>`;
    }).join('<div class="divider"></div>');

    return `<!DOCTYPE html><html><head><meta charset="utf-8">
<title>Receipt ${d.reference}</title>
<style>${commonCss}</style></head><body>
${logoHtml}
<div class="center large">${d.storeName}</div>
${d.branchName && d.branchName !== d.storeName ? `<div class="center bold">${d.branchName}</div>` : ''}
${d.tradingName && d.tradingName !== d.storeName ? `<div class="center">T/A</div><div class="center bold">${d.tradingName}</div>` : ''}
${addrLines}
<div class="divider"></div>
${orderNoHtml}
${d.orderNum && !d.restaurant ? `<div class="bold">Order Num : ${d.orderNum}</div>` : ''}
<div>Tax Inv No : ${d.reference}</div>
${d.customerName && v.customer ? `<div>Customer : ${d.customerName}</div>` : ''}
${d.covers && v.table ? `<div>Covers : ${d.covers}</div>` : ''}
${v.cashier ? `<div>Cashier : ${d.cashier}</div>` : ''}
${d.tableNumber && v.table ? `<div>Table : ${d.tableNumber}</div>` : ''}
<div class="row"><span>${dateStr}</span><span>${timeStr}</span></div>
${v.vatNote ? '<div class="center">All Prices VAT Inclusive</div>' : ''}
${v.orderType && d.orderType ? `<br><div class="center bold">** ${orderTypeLabel(d.orderType)} **</div>` : ''}
<div class="divider"></div>
<div class="bold">DESCRIPTION</div>
<div class="col-hdr"><span>QTY</span><span>PRICE &nbsp; TOTAL</span></div>
${itemRows}
<div class="divider"></div>
${v.tax ? `
<div class="row"><span>Total Excl</span><span class="v">${cur(net)}</span></div>
<div class="row"><span>Output Tax (${pct}%)</span><span class="v">${cur(vat)}</span></div>
<div class="row bold"><span>Total Incl</span><span class="v">${cur(gross)}</span></div>
<div class="divider"></div>` : ''}
<div class="row bold"><span>TOTAL</span><span class="v">${cur(gross)}</span></div>
${split ? splitChangeHtml : `
${v.tendered && d.amountTendered !== undefined ? `<div class="row"><span>TENDERED</span><span class="v">${cur(d.amountTendered)}</span></div>` : ''}
${v.tendered && d.change !== undefined && d.change >= 0 ? `<div class="row"><span>CHANGE</span><span class="v">${cur(d.change)}</span></div>` : ''}`}
${loyaltyRows(d)}
${v.itemCount ? `<div class="row"><span>ITEMS</span><span class="v">${itemCount}</span></div>` : ''}
${v.payment ? `<div class="bold">Payment</div>
<div class="divider"></div>
${split ? splitRowsHtml(split.parts) : `
<div>${d.paymentMethod.replace(/_/g,' ').toUpperCase()} ${currCode}</div>
${d.amountTendered !== undefined ? `<div>${cur(d.amountTendered)} @ Rate ${sym}${rate}</div>` : ''}`}` : ''}
<div class="divider"></div>
${d.storePhone && v.phone ? `<div>Tel : ${d.storePhone}</div>` : ''}
${d.storeEmail && v.email ? `<div>Email : ${escapeHtml(d.storeEmail)}</div>` : ''}
${d.vatNumber && v.vatNumber ? `<div>VAT No : ${d.vatNumber}</div>` : ''}
${d.tinNumber && v.tinNumber ? `<div>TIN No : ${d.tinNumber}</div>` : ''}
${!isFiscalised(d) ? (!v.fiscalDevice ? '' : `
${d.deviceId ? `<div>Device Id : ${d.deviceId}</div>` : ''}
${d.recGn ? `<div>REC GN : ${d.recGn}</div>` : ''}
${d.rec68 ? `<div>REC 68 : ${d.rec68}</div>` : ''}
${d.fiscalDay ? `<div>Fiscal Day : ${d.fiscalDay}</div>` : ''}`) : `
${d.fiscalDeviceId != null ? `<div>Device Id : ${d.fiscalDeviceId}</div>` : ''}
${d.fiscalDayNo != null ? `<div>Fiscal Day : ${d.fiscalDayNo}</div>` : ''}`}
<br>
${v.fiscalTitle ? '<div class="center bold">FISCAL TAX INVOICE</div>' : ''}
<div class="solid"></div>
${isFiscalised(d) ? `
${d.fiscalReceiptGlobalNo != null ? `<div class="center">Rec No : ${d.fiscalReceiptGlobalNo}</div>` : ''}
${qrImageDataUrl ? `<div class="center"><img src="${qrImageDataUrl}" width="130" height="130" alt="QR"></div>` : ''}
${d.fiscalVerificationCode ? `<div class="center">Verification code:</div><div class="center bold">${d.fiscalVerificationCode}</div>` : ''}
${d.fiscalQrCodeUrl ? `<div class="center" style="font-size:${9}px;word-break:break-all;">You can verify this receipt manually at<br>${d.fiscalQrCodeUrl.split('/').slice(0, 3).join('/')}/</div>` : ''}
<div class="solid"></div>` : ''}
${v.footer ? `<div class="center">${d.footer ?? productFullName()}</div>` : ''}
${rateBlockHtml(d.rate)}
</body></html>`;
  }

  // ── Simple layout ────────────────────────────────────────────────────────
  if (layout === 'simple') {
    const itemRows = d.items.map(i => {
      const code = v.itemCodes ? (i.barcode ?? i.sku ?? '') : '';
      return `${code ? `<div class="item-code">${code}</div>` : ''}
<div class="row"><span>${i.name}</span><span class="v">${i.qty > 1 ? `${i.qty}x ` : ''}${cur(i.total * rateNum)}</span></div>`;
    }).join('');

    return `<!DOCTYPE html><html><head><meta charset="utf-8">
<title>Receipt ${d.reference}</title>
<style>${commonCss}</style></head><body>
${logoHtml}
<div class="center large">${d.storeName}</div>
${addrLines}
${d.storePhone && v.phone ? `<div class="center">${d.storePhone}</div>` : ''}
${d.storeEmail && v.email ? `<div class="center">${escapeHtml(d.storeEmail)}</div>` : ''}
${d.vatNumber && v.vatNumber ? `<div class="center">VAT No: ${d.vatNumber}</div>` : ''}
${d.tinNumber && v.tinNumber ? `<div class="center">TIN No: ${d.tinNumber}</div>` : ''}
<div class="divider"></div>
${orderNoHtml}
<div class="row"><span>Ref</span><span class="v">${d.reference}</span></div>
<div class="row"><span>Date</span><span class="v">${dateStr} ${timeStr}</span></div>
${v.customer && d.customerName ? `<div class="row"><span>Customer</span><span class="v">${d.customerName}</span></div>` : ''}
${v.table && d.tableNumber ? `<div class="row"><span>Table</span><span class="v">${d.tableNumber}</span></div>` : ''}
${v.orderType && d.orderType ? `<div class="center bold">${orderTypeLabel(d.orderType)}</div>` : ''}
<div class="divider"></div>
<div class="col-hdr"><span>Item</span><span>Total</span></div>
${itemRows}
<div class="divider"></div>
<div class="row"><span>Subtotal</span><span class="v">${cur(d.subtotal * rateNum)}</span></div>
${d.discount > 0 ? `<div class="row"><span>Discount</span><span class="v">${cur(-d.discount * rateNum)}</span></div>` : ''}
${vatRows}
<div class="row bold"><span>TOTAL</span><span class="v">${cur(d.total * rateNum)}</span></div>
<div class="divider"></div>
${split ? `${v.payment ? splitRowsHtml(split.parts) : ''}${splitChangeHtml}` : `
${v.payment ? `<div>${d.paymentMethod.replace(/_/g,' ').toUpperCase()}</div>` : ''}
${v.tendered && d.amountTendered !== undefined ? `<div class="row"><span>Cash</span><span class="v">${cur(d.amountTendered)}</span></div>` : ''}
${v.tendered && d.change !== undefined && d.change >= 0 ? `<div class="row"><span>Change</span><span class="v">${cur(d.change)}</span></div>` : ''}`}
${loyaltyRows(d)}
${v.cashier ? `<div>Cashier: ${d.cashier}</div>` : ''}
<div class="divider"></div>
${v.footer ? `<div class="center">${d.footer ?? 'Thank you!'}</div>` : ''}
${rateBlockHtml(d.rate)}
</body></html>`;
  }

  // ── Minimal layout ───────────────────────────────────────────────────────
  const itemRows = d.items.map(i =>
    `<div class="row"><span>${i.qty > 1 ? `${i.qty}x ` : ''}${i.name}</span><span class="v">${cur(i.total * rateNum)}</span></div>`
  ).join('');

  return `<!DOCTYPE html><html><head><meta charset="utf-8">
<title>Receipt ${d.reference}</title>
<style>${commonCss}</style></head><body>
${logoHtml}
<div class="center bold">${d.storeName}</div>
<div class="center">${dateStr} ${timeStr}</div>
${orderNoHtml}
<div class="divider"></div>
${itemRows}
<div class="divider"></div>
${vatRows}
<div class="row bold"><span>TOTAL</span><span class="v">${cur(d.total * rateNum)}</span></div>
${split ? (v.tendered ? splitRowsHtml(split.parts) + splitChangeHtml : '') : `
${v.tendered && d.amountTendered !== undefined ? `<div class="row"><span>Paid</span><span class="v">${cur(d.amountTendered)}</span></div>` : ''}
${v.tendered && d.change !== undefined && d.change >= 0 ? `<div class="row"><span>Change</span><span class="v">${cur(d.change)}</span></div>` : ''}`}
${loyaltyRows(d)}
<div class="divider"></div>
${v.footer ? `<div class="center">${d.footer ?? 'Thank you!'}</div>` : ''}
${rateBlockHtml(d.rate)}
</body></html>`;
}

export async function browserPrintReceipt(d: ReceiptData): Promise<void> {
  // window.open() must run synchronously off the user gesture that triggered
  // printing, or popup blockers kill it — so open the (blank) window first,
  // then fill it in once the QR image is ready.
  const w = window.open('', '_blank', 'width=320,height=700,toolbar=0,scrollbars=1');
  if (!w) { alert('Allow popups to print receipts'); return; }
  if (d.fiscalPendingId) {
    w.document.write('<p style="font:14px sans-serif;padding:16px">Getting the ZIMRA verification code…</p>');
    d = await withFiscalResult(d);
    w.document.open();
  }
  const qrImageDataUrl = await renderFiscalQrDataUrl(d.fiscalQrCodeUrl);
  const html = buildReceiptHtml(d, undefined, qrImageDataUrl, await htmlLogo(d.logo));
  w.document.write(html);
  w.document.close();
  w.focus();
  setTimeout(() => { w.print(); w.close(); }, 300);
}

// ---------------------------------------------------------------------------
// Label printer
// ---------------------------------------------------------------------------
export interface LabelData {
  name: string;
  sku?: string;
  barcode?: string;
  price: number;
  currency: string;
  widthMm: number;
  heightMm: number;
}

import JsBarcode from 'jsbarcode';

function barcodesvg(value: string): string {
  if (!value) return '';
  try {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    JsBarcode(svg, value, { format: 'CODE128', width: 1.5, height: 40, displayValue: true, fontSize: 10, margin: 2 });
    return new XMLSerializer().serializeToString(svg);
  } catch {
    return `<div style="font-family:monospace;font-size:10pt;word-break:break-all;">${value}</div>`;
  }
}

export function printLabel(d: LabelData): void {
  const barcodeSvgHtml = d.barcode ? barcodesvg(d.barcode) : '';
  const html = `<!DOCTYPE html><html><head><meta charset="utf-8">
<title>Label</title>
<style>
  * { margin:0; padding:0; box-sizing:border-box; }
  body { font-family:Arial,sans-serif; }
  .label { width:${d.widthMm}mm; height:${d.heightMm}mm; border:1px solid #ccc; padding:2mm;
           display:flex; flex-direction:column; justify-content:space-between; }
  .name  { font-size:8pt; font-weight:bold; line-height:1.2; }
  .sku   { font-size:6pt; color:#555; }
  .price { font-size:12pt; font-weight:bold; text-align:right; }
  .barcode { text-align:center; }
  .barcode svg { max-width:100%; }
  @media print { @page { margin:0; size:${d.widthMm}mm ${d.heightMm}mm; } }
</style>
</head><body>
<div class="label">
  <div>
    <div class="name">${d.name}</div>
    ${d.sku ? `<div class="sku">${d.sku}</div>` : ''}
  </div>
  ${barcodeSvgHtml ? `<div class="barcode">${barcodeSvgHtml}</div>` : ''}
  <div class="price">${d.currency}${Number(d.price).toFixed(2)}</div>
</div>
</body></html>`;

  const w = window.open('', '_blank', 'width=400,height=300,toolbar=0');
  if (!w) { alert('Allow popups to print labels'); return; }
  w.document.write(html);
  w.document.close();
  w.focus();
  setTimeout(() => { w.print(); w.close(); }, 600);
}
