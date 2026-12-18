import { Fragment, useState, useRef, useEffect } from 'react';
import { createPortal } from 'react-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { salesApi, settingsApi, weighingScalesApi, usersApi, tablesApi } from '../api';
import type { CartItem, CartSplitPayment, HeldOrder } from '../stores/cartStore';
import { useCartStore, unsentKitchenItems, shownPrice } from '../stores/cartStore';
import { usePosUIStore } from '../stores/posUIStore';
import { useAuthStore } from '../stores/authStore';
import { useCurrencyStore } from '../stores/currencyStore';
import { useHardwareStore } from '../stores/hardwareStore';
import { useBarcodeScanner } from '../hooks/useBarcodeScanner';
import { useSelectedRegister } from '../hooks/useSelectedRegister';
import { buildReceiptDataFromSale, printReceipt, printKitchenTicket, resolveReceiptPrintMode, kitchenOrderLabel, kitchenLinesFor, drawerOpensFor, type ReceiptSplitChange, type ReceiptSplitPart } from '../lib/hardware/printer';
import { amountOf, exactFor, rateOf, splitCurrencies, summariseSplit, symbolOf, type SplitMethod, type SplitPart } from '../lib/splitTender';
import { actualNow } from '../lib/clock';
import { useKitchenStations } from '../hooks/useKitchenStations';
import { companyLogo } from '../lib/companyLogo';
import { usePrinterReconnect } from '../hooks/usePrinterReconnect';
import PrinterButton from '../components/hardware/PrinterButton';
import { broadcastCart } from '../lib/hardware/customerDisplay';
import LoyaltyCheckoutPanel, { type LoyaltyRedeem } from '../components/pos/LoyaltyCheckoutPanel';
import { cleanCard, looksLikeCard, loyaltyEnabled, paidWithPoints } from '../lib/loyalty';
import { productFullName, productName } from '../lib/edition';
import LoyaltyCardDialog from '../components/pos/LoyaltyCardDialog';
import { useScaleReading, getScaleReading, toKg, ensureScalesAutoConnected, type ScaleDevice } from '../lib/hardware/scale';
import { db } from '../lib/db';
import { offlineMutate } from '../lib/offlineMutation';
import { SaleRefKeeper } from '../lib/saleRef';
import { effectiveTaxRate } from '../lib/taxSettings';
import NumericKeypad from '../components/ui/NumericKeypad';
import OnScreenKeyboard from '../components/ui/OnScreenKeyboard';
import PosProductTile from '../components/pos/PosProductTile';
import ScrollArrows, { useScrollState } from '../components/pos/ScrollArrows';
import { iconForCategory } from '../lib/categoryIcons';
import { resolveEmbeddedBarcode, embeddedCartLine, productsNamedByPlu } from '../lib/barcode/embeddedBarcode';
import { fetchAllProducts, productMatchesSearch } from '../lib/productSearch';
import { useServerHealth } from '../hooks/useServerHealth';
import SelectTillModal from '../components/SelectTillModal';
import { useTopbarSlot } from '../layouts/TopbarSlot';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  Search, Plus, Trash2, Loader2, CreditCard, Banknote, Smartphone,
  X, ShoppingCart, PauseCircle, PlayCircle, Clock, Keyboard,
  Users, LayoutGrid,
  ChevronLeft, ChevronRight,
  Minus, ScanLine, ArrowLeftRight, XCircle, Delete, Settings, HelpCircle, CalendarCheck,
  ClipboardList, Hash,
} from 'lucide-react';

const APP_VERSION = '1.2.0';
import toast from 'react-hot-toast';

const SHORTCUTS = 'F2 Search · F4 Qty (type it first) · F5 Clear · F8 Hold · F9 or F10 Pay · in Pay: 1/2/3 Cash/Card/Mobile, Enter to process';

const NO_POINTS: LoyaltyRedeem = { points: 0, value: 0 };

/** A payment as the till sends it: in USD, and — for a split part — the currency it was taken in. */
type SalePaymentLine = { method: string; amount: number; points?: number; card?: string; currency_code?: string; exchange_rate?: number };

const PAYMENT_METHODS = [
  { value: 'cash', label: 'Cash', icon: Banknote, activeClass: 'bg-emerald-600 border-emerald-600 text-white shadow-md shadow-emerald-200' },
  { value: 'card', label: 'Card', icon: CreditCard, activeClass: 'bg-blue-600 border-blue-600 text-white shadow-md shadow-blue-200' },
  { value: 'mobile_money', label: 'Mobile', icon: Smartphone, activeClass: 'bg-purple-600 border-purple-600 text-white shadow-md shadow-purple-200' },
];

/** One of the order panel's action keys (Pay, Qty, Clear, Functions), with its keyboard shortcut in the corner. */
function PadKey({ label, fkey, icon: Icon, onClick, disabled, tone, title }: {
  label: string; fkey?: string; icon: typeof CreditCard; onClick: () => void;
  disabled?: boolean; tone?: 'pay' | 'danger'; title?: string;
}) {
  const toneCls = tone === 'pay' ? 'bg-emerald-600 hover:bg-emerald-700 text-white'
    : tone === 'danger' ? 'bg-red-600 hover:bg-red-700 text-white'
    : 'bg-white hover:bg-slate-50 active:bg-slate-100 text-slate-900';
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={title ?? (fkey ? `${label} (${fkey})` : label)}
      aria-keyshortcuts={fkey}
      className={`relative min-w-0 flex flex-col items-center justify-center gap-1 px-1.5 text-center text-[13px] sm:text-[15px] leading-tight font-bold touch-manipulation transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${toneCls}`}
    >
      {fkey && <span className={`absolute top-1 left-2 text-[10px] font-bold ${tone ? 'text-white/80' : 'text-slate-400'}`}>{fkey}</span>}
      <Icon size={20} strokeWidth={1.8} className="flex-shrink-0" />
      <span className="min-w-0 max-w-full truncate">{label}</span>
    </button>
  );
}

/** A line's discount for the server: the cart keeps it per unit, a 'fixed' line discount is for the whole line. */
function lineDiscount(i: CartItem): number {
  return Math.round(i.discount * i.quantity * 1e6) / 1e6;
}

function CartRow({ item, format, image, selected, onSelect }: {
  item: CartItem; format: (v: number) => string; image?: string;
  /** The line the keypad's Qty key acts on. */
  selected?: boolean; onSelect?: () => void;
}) {
  const { updateQty, removeItem } = useCartStore();
  const [editingQty, setEditingQty] = useState(false);
  const [qtyInput, setQtyInput] = useState('');
  const lineTotal = (item.price - item.discount) * item.quantity;

  const openQtyEdit = () => { setQtyInput(String(item.quantity)); setEditingQty(true); };
  const confirmQty = () => {
    if (item.sold_by_weight) {
      const n = parseFloat(qtyInput);
      if (!isNaN(n) && n > 0) updateQty(item.line_id, Math.round(n * 1000) / 1000);
      else removeItem(item.line_id);
    } else {
      const n = parseInt(qtyInput, 10);
      if (!isNaN(n) && n > 0) updateQty(item.line_id, n);
      else if (n === 0) removeItem(item.line_id);
    }
    setEditingQty(false);
  };

  const stepBtn = 'w-8 h-8 flex items-center justify-center border border-slate-200 bg-white text-slate-700 hover:bg-blue-50 disabled:opacity-40 disabled:hover:bg-white touch-manipulation';

  // One line from sm up: picture, name, qty, price, total, remove. On a phone
  // (a 360px-wide handheld till) that leaves the name no room at all, so it
  // takes two: name, total and remove on top; unit price and qty below.
  const discountPct = item.discount > 0 && item.price > 0 ? Math.round((item.discount / item.price) * 1000) / 10 : 0;

  return (
    <div
      onClick={onSelect}
      aria-selected={selected}
      className={`flex flex-wrap sm:flex-nowrap items-center gap-x-2 gap-y-1 py-1.5 sm:py-1 pr-4 pl-3 border-b border-slate-100 last:border-b-0 border-l-4 cursor-pointer ${
        selected ? 'bg-blue-50 border-l-blue-600' : 'border-l-transparent hover:bg-slate-50'
      }`}
    >
      <div className="hidden w-8 h-8 rounded-lg overflow-hidden flex-shrink-0 bg-slate-100 sm:flex items-center justify-center">
        {image
          ? <img src={image} alt="" className="w-full h-full object-cover" />
          : <span className="text-sm font-bold text-slate-400">{item.name?.[0]?.toUpperCase() ?? '?'}</span>}
      </div>
      <div className="order-1 sm:order-none flex-1 min-w-0">
        <p className="text-[13px] font-semibold text-slate-800 leading-tight line-clamp-2">{item.name}</p>
        {discountPct > 0 && <p className="text-[11px] font-semibold text-emerald-600 leading-tight">−{discountPct}% discount</p>}
      </div>

      <div className="order-6 sm:order-none sm:w-[112px] flex items-center justify-center flex-shrink-0">
        {item.sold_by_weight ? (
          <button type="button" onClick={openQtyEdit} title="Tap to set weight"
            className="h-9 px-2 min-w-[72px] text-center text-sm font-bold text-slate-900 bg-slate-50 border border-slate-200 rounded-lg hover:bg-blue-50 touch-manipulation">
            {item.quantity.toFixed(3)}kg
          </button>
        ) : (
          <>
            <button type="button" onClick={() => updateQty(item.line_id, item.quantity - 1)} disabled={item.quantity <= 1} aria-label="Decrease quantity" className={`${stepBtn} rounded-l-lg`}>
              <Minus size={14} />
            </button>
            <button type="button" onClick={openQtyEdit} title="Tap to set quantity"
              className="w-10 h-8 text-center text-sm font-bold text-slate-900 border-y border-slate-200 bg-white hover:bg-blue-50 touch-manipulation">
              {item.quantity}
            </button>
            <button type="button" onClick={() => updateQty(item.line_id, item.quantity + 1)} aria-label="Increase quantity" className={`${stepBtn} rounded-r-lg`}>
              <Plus size={14} />
            </button>
          </>
        )}
      </div>

      <p className="order-5 sm:order-none flex-1 sm:flex-none sm:w-[62px] sm:text-right text-[13px] text-slate-600 tabular-nums flex-shrink-0">
        {format(shownPrice(item))}<span className="sm:hidden text-slate-400"> each</span>
      </p>
      <p className="order-2 sm:order-none sm:w-[66px] text-right text-[13px] font-bold text-slate-900 tabular-nums flex-shrink-0">{format(lineTotal)}</p>
      <button type="button" onClick={() => removeItem(item.line_id)} className="order-3 sm:order-none w-9 h-9 flex-shrink-0 flex items-center justify-center rounded-lg text-slate-400 hover:text-white hover:bg-red-500 transition-colors touch-manipulation" title="Remove item">
        <Trash2 size={16} />
      </button>
      {/* Phone only: ends the first line. */}
      <span className="order-4 basis-full h-0 sm:hidden" aria-hidden="true" />

      {/* Qty keypad modal */}
      {editingQty && (
        <NumericKeypad
          modal
          value={qtyInput}
          onChange={setQtyInput}
          onConfirm={confirmQty}
          onClose={() => setEditingQty(false)}
          label={item.sold_by_weight ? `Weight (kg) — ${item.name}` : `Quantity — ${item.name}`}
          allowDecimal={!!item.sold_by_weight}
          confirmLabel="✓ Set Qty"
          confirmCls="bg-blue-600 hover:bg-blue-700 text-white border-blue-600"
        />
      )}
    </div>
  );
}

export default function POSPage() {
  const [search, setSearch] = useState('');
  const [activeCategory, setActiveCategory] = useState('All');
  const [productPage, setProductPage] = useState(0);
  const [showHeldOrders, setShowHeldOrders] = useState(false);
  // AppLayout's top bar slot, where the till's order controls go
  const topbarSlot = useTopbarSlot();
  // Below lg, the product grid and the always-visible payment/ticket panel
  // can't both fit — showing both squeezed the product grid down to a
  // sliver. Below that breakpoint only one panel renders at a time, picked
  // by this tab; at lg+ both render side by side as before, unaffected.
  const [mobileTab, setMobileTab] = useState<'products' | 'ticket'>('products');
  const [showSearchModal, setShowSearchModal] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);
  // Arrow-key highlight over the search results grid — -1 means nothing
  // highlighted yet (plain Enter still falls back to the exact-code lookup
  // below). Tile refs let the highlighted tile scroll into view as the
  // cashier arrows past what's currently on screen.
  const [highlightIndex, setHighlightIndex] = useState(-1);
  const tileRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const qc = useQueryClient();
  const cart = useCartStore();
  const { user, hasPermission, hasRole } = useAuthStore();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const [showWaiterPicker, setShowWaiterPicker] = useState(false);
  const { isServerUp } = useServerHealth();
  const { format: formatCurrency } = useCurrencyStore();
  const {
    showCoversKeypad, setShowCoversKeypad,
    coversInput, setCoversInput,
  } = usePosUIStore();
  const { paymentMethod, setPaymentMethod, cashTendered, setCashTendered, isSplitPayment, setIsSplitPayment, splitPayments, setSplitPayments } = cart;

  const branchId = user?.branch?.id ?? 1;
  const { registerId, registers: fiscalRegisters, needsSelection: needsRegisterSelection, selectRegister } = useSelectedRegister(branchId);
  const hw = useHardwareStore();
  usePrinterReconnect();
  const { activeCurrency, currencies: allCurrencies } = useCurrencyStore();
  const currency = activeCurrency?.symbol ?? '$';
  // Registered weighing scales — a store can run several (one per
  // department), each owning its own list of products (product.scale_id).
  // Connections are managed centrally in lib/hardware/scale.ts; this just
  // makes sure every active scale gets (re)dialled once the list loads.
  const { data: scales = [] } = useQuery<ScaleDevice[]>({
    queryKey: ['weighing-scales'],
    queryFn: () => weighingScalesApi.list().then(r => r.data?.data || []),
  });
  useEffect(() => { if (scales.length) ensureScalesAutoConnected(scales); }, [scales]);
  // Kitchen stations (Grill, Bar, …) — where each product's kitchen ticket prints.
  const { data: kitchenStations } = useKitchenStations();

  // A weight-priced product tapped with no live scale reading — prompts for
  // a hand-entered weight before anything is added to the cart, so a
  // dismissed prompt never leaves a phantom "1 kg" line behind.
  const [pendingWeightProduct, setPendingWeightProduct] = useState<any | null>(null);
  const [weightInput, setWeightInput] = useState('');

  // Live reading for whichever scale the product waiting on the weight
  // keypad is assigned to (null product/scale just reads back "disconnected").
  const pendingScaleReading = useScaleReading(pendingWeightProduct?.scale_id ?? null);
  const liveKg = pendingWeightProduct?.scale_id != null && pendingScaleReading.connected && pendingScaleReading.weight
    ? toKg(pendingScaleReading.weight) : null;

  // Auto-fill the weight prompt the moment its scale settles on a reading —
  // only while the cashier hasn't started typing a value by hand.
  useEffect(() => {
    if (pendingWeightProduct && weightInput === '' && liveKg && liveKg > 0) {
      setWeightInput(String(Math.round(liveKg * 1000) / 1000));
    }
  }, [liveKg, pendingWeightProduct, weightInput]);

  const { data: storeSettings } = useQuery({
    queryKey: ['settings'],
    queryFn: async () => {
      try {
        const data = await settingsApi.get().then(r => r.data?.data || {});
        try { localStorage.setItem('Core-settings-cache', JSON.stringify(data)); } catch {}
        return data;
      } catch {
        const cached = localStorage.getItem('Core-settings-cache');
        return cached ? JSON.parse(cached) : {};
      }
    },
    // Was 5 minutes — meant a change like the tile color theme could sit
    // invisible on an already-open till until that window happened to lapse.
    // Settings are cheap to refetch and rarely change, so just always check
    // on mount (e.g. switching back to this page) instead of trusting a
    // stale cache.
    staleTime: 0,
    // A till left open all day never remounts or regains focus: re-read every
    // minute so a change saved in Settings (receipt parts, label rounding,
    // tax) reaches it without a reload.
    refetchInterval: 60 * 1000,
  });
  const storeName = storeSettings?.company_name || productName();

  const storeAddress = user?.branch?.address || storeSettings?.company_address;
  const storePhone = user?.branch?.phone || storeSettings?.company_phone;

  useEffect(() => { searchRef.current?.focus(); }, []);

  // Barcode scanner - intercepts fast keystroke sequences and routes to product search
  // Not useCallback — it needs a fresh closure over allProducts/storeSettings
  // (both declared further down) on every render for tryAddEmbeddedBarcode to
  // see current data; useBarcodeScanner re-subscribing its listener on every
  // render is cheap (a capture-phase keydown listener), unlike the risk of a
  // stale product list silently missing newly-added PLU codes.
  const handleBarcodeScan = (code: string) => {
    if (!exactCodeMatch(code) && tryAddEmbeddedBarcode(code)) return;
    // Not a product: a loyalty card shows its member and their points.
    if (!exactCodeMatch(code) && loyaltyEnabled(storeSettings) && looksLikeCard(code)) {
      setCardScan({ number: cleanCard(code), notProduct: true });
      return;
    }
    setSearch(code);
    searchRef.current?.focus();
    if (hw.barcodeAutoAdd) {
      // Auto-add handled after product list re-renders (see filteredProducts effect below)
      barcodeRef.current = code;
    }
  };

  const barcodeRef = useRef<string | null>(null);
  useBarcodeScanner({ enabled: hw.barcodeScannerEnabled, onScan: handleBarcodeScan });

  // Keyboard shortcuts - keep latest handlers in a ref to avoid stale closures
  const kbRef = useRef<any>({});
  useEffect(() => {
    kbRef.current = {
      handleProcessSale, handleHoldOrder, cart, holdMutation, openPay, applyQty, runSale, clearOrder,
      showPay, showFunctions, canProcess, needsRegisterSelection,
    };
  });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement).tagName;
      const inInput = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
      const k = kbRef.current;
      if (e.key === 'F2' || (e.key === '/' && !inInput)) {
        e.preventDefault();
        searchRef.current?.focus();
        searchRef.current?.select();
      } else if (e.key === 'F9' || e.key === 'F10') {
        // Pay; once its options are open, process the sale.
        e.preventDefault();
        if (!k.showPay) { if (k.cart.items.length > 0) k.openPay(); }
        else if (k.canProcess) k.runSale();
        else if (k.cart.items.length > 0 && !k.needsRegisterSelection) k.handleProcessSale();
      } else if (e.key === 'F4') {
        e.preventDefault();
        k.applyQty();
      } else if (e.key === 'F8') {
        e.preventDefault();
        if (k.cart.items.length > 0 && !k.holdMutation.isPending) k.handleHoldOrder();
      } else if (e.key === 'F5') {
        e.preventDefault();
        if (k.cart.items.length > 0) k.clearOrder();
      } else if (e.key === 'Escape') {
        if (document.activeElement === searchRef.current) setSearch('');
        else if (k.showPay) setShowPay(false);
        else if (k.showFunctions) setShowFunctions(false);
      } else if (!inInput && k.showPay) {
        if (e.key === '1') setPaymentMethod('cash');
        else if (e.key === '2') setPaymentMethod('card');
        else if (e.key === '3') setPaymentMethod('mobile_money');
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const { data: allProductsData, isLoading: productsLoading } = useQuery({
    queryKey: ['pos-products', user?.branch?.id],
    queryFn: async () => {
      try {
        // Always this till's own branch — even an admin ringing up a sale here
        // should only see what's actually on the shelf at this location.
        // Every page of them: a product past the first 500 would never show or be found.
        const data = await fetchAllProducts({ is_active: 1, branch_id: user?.branch?.id });
        // Keep IndexedDB current as a side-effect of the normal online fetch
        db.products.clear().then(() => db.products.bulkPut(data)).catch(() => {});
        return data;
      } catch {
        // API failed while nominally online - fall back to IndexedDB
        const cached = (await db.products.toArray()).filter((p) => !p.not_for_sale);
        return cached.length > 0 ? cached : [];
      }
    },
    // Product edits (price, color, image, stock) made from the Products page,
    // or stock moved by a sale on another till, must show up here without the
    // cashier needing to reload — don't let this sit stale in the background
    // while the till stays open all shift.
    staleTime: 0,
    refetchInterval: 10000,
    // App-wide default (App.tsx) turns this off so slow-changing lists don't
    // re-fetch on every alt-tab — but a till is often left open in a
    // background tab for a while, where browsers throttle the interval above
    // to a crawl. Force a fresh fetch the moment the tab regains focus so
    // stock/prices catch up immediately instead of waiting out the throttle.
    refetchOnWindowFocus: true,
  });

  const allProducts: any[] = Array.isArray(allProductsData) ? allProductsData : [];

  // Add to Tab before a table is chosen opens this picker; pendingAddToTab
  // carries the intent through the table and waiter pickers.
  const [showTabTablePicker, setShowTabTablePicker] = useState(false);
  const pendingAddToTab = useRef(false);
  const { data: tabTablesData, isLoading: tabTablesLoading } = useQuery({
    queryKey: ['tables', branchId],
    queryFn: () => tablesApi.list({ branch_id: branchId }).then((r) => r.data?.data ?? []),
    enabled: showTabTablePicker,
    staleTime: 0,
  });
  const tabTables: any[] = Array.isArray(tabTablesData) ? tabTablesData : [];
  const canManageTables = hasPermission('manage_tables') || hasRole('admin');
  // With no tables set up yet, the picker offers to create one on the spot.
  const [newTableName, setNewTableName] = useState('');
  const [newTableSeats, setNewTableSeats] = useState('2');

  // Waiters — staff with the "waiter" role, mandatory on every sit-in order.
  const { data: waitersData } = useQuery({
    // Under ['users'] so adding/editing staff on the Users page refreshes it.
    queryKey: ['users', 'role-waiter'],
    queryFn: () => usersApi.waiters().then(r => r.data?.data ?? []),
    staleTime: 60000,
  });
  const waiters: any[] = Array.isArray(waitersData) ? waitersData : [];

  // Arriving from the Tables page with an already-open tab (?sale_id=X) —
  // load its current items into the cart so staff can see what's on the
  // table already and keep adding to it. A free table's cart (table_id +
  // waiter already set) needs no fetch — TablesPage writes that straight
  // into the cart store before navigating here.
  const resumedSaleRef = useRef<string | null>(null);
  useEffect(() => {
    const saleId = searchParams.get('sale_id');
    if (!saleId || resumedSaleRef.current === saleId) return;
    resumedSaleRef.current = saleId;
    salesApi.get(Number(saleId)).then((r) => {
      const sale = r.data?.data;
      if (!sale || sale.status !== 'open') return;
      const items: CartItem[] = (sale.items ?? []).map((it: any) => {
        const qty = parseFloat(it.quantity) || 0;
        return {
          line_id: `resumed-${it.id}`,
          product_id: it.product_id,
          variant_id: it.product_variant_id ?? undefined,
          name: it.product?.name ?? 'Item',
          sku: it.product?.sku ?? '',
          price: parseFloat(it.unit_price),
          label_price: it.label_price != null ? parseFloat(it.label_price) : undefined,
          cost: parseFloat(it.cost_price ?? 0),
          tax_rate: effectiveTaxRate(it.product, storeSettings),
          quantity: qty,
          discount: qty > 0 ? (parseFloat(it.discount_amount ?? 0) / qty) : 0,
          sold_by_weight: !!it.product?.sold_by_weight,
          scale_id: it.scale_id,
          kitchen_sent_qty: qty,
          synced_to_tab: true,
        };
      });
      useCartStore.setState({ items });
      cart.setTableTab({
        tableId: sale.table_id ?? null,
        waiterId: sale.waiter_id ?? null,
        waiterName: sale.waiter?.name ?? '',
        openSaleId: sale.id,
        orderNumber: sale.order_number ?? null,
      });
      cart.setOrderType('sit_in');
      if (sale.table?.name) cart.setTableNumber(sale.table.name);
    }).catch(() => toast.error('Could not load that tab'));
  }, [searchParams]);

  // Derive categories
  const categories = ['All', ...Array.from(new Set(allProducts.map((p: any) => p.category?.name).filter(Boolean))) as string[]];
  // name -> color, so the category strip and product tiles can share a
  // product's category tint when the product itself has no color/image set.
  const categoryColors = new Map<string, string>();
  const categoryImages = new Map<string, string>();
  const categoryIds = new Map<string, number>();
  allProducts.forEach((p: any) => {
    if (!p.category?.name) return;
    if (p.category?.color && !categoryColors.has(p.category.name)) categoryColors.set(p.category.name, p.category.color);
    if (p.category?.image && !categoryImages.has(p.category.name)) categoryImages.set(p.category.name, p.category.image);
    if (p.category?.id !== undefined && !categoryIds.has(p.category.name)) categoryIds.set(p.category.name, p.category.id);
  });
  // Filter products — every word in the name (any order, sizes as whole numbers),
  // the whole search as a SKU / barcode, or a PLU code (typed, or inside a scale label)
  const pluMatches = productsNamedByPlu(search, storeSettings ?? {}, allProducts);
  const filteredProducts = allProducts.filter((p: any) => {
    const matchCat = activeCategory === 'All' || p.category?.name === activeCategory;
    const matchSearch = productMatchesSearch(p, search) || pluMatches.has(p);
    return matchCat && matchSearch;
  });

  // Paginated instead of scrolled — the whole grid stays on screen
  const PRODUCTS_PER_PAGE = 200;
  const pageCount = Math.max(1, Math.ceil(filteredProducts.length / PRODUCTS_PER_PAGE));
  const clampedPage = Math.min(productPage, pageCount - 1);
  const pagedProducts = filteredProducts.slice(clampedPage * PRODUCTS_PER_PAGE, (clampedPage + 1) * PRODUCTS_PER_PAGE);

  // Reset to page 1 whenever the visible product set changes
  useEffect(() => { setProductPage(0); }, [activeCategory, search]);

  // A fresh search/category/page starts with nothing arrow-highlighted —
  // the cashier presses ArrowDown to start navigating the new result set.
  useEffect(() => { setHighlightIndex(-1); }, [search, activeCategory, clampedPage]);

  // Keep the highlighted tile visible as the cashier arrows past the edge of the scroll area
  useEffect(() => {
    if (highlightIndex < 0) return;
    tileRefs.current[highlightIndex]?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [highlightIndex]);

  // Auto-add when barcode scan yields exactly 1 match
  useEffect(() => {
    if (barcodeRef.current && filteredProducts.length === 1) {
      handleAddProduct(filteredProducts[0]);
      setSearch('');
      barcodeRef.current = null;
    }
  }, [filteredProducts]);

  // Broadcast cart to customer display / pole display on every cart change
  useEffect(() => {
    if (!hw.customerDisplayEnabled && !hw.poleDisplayEnabled) return;
    broadcastCart({
      type: cart.items.length > 0 ? 'cart' : 'idle',
      storeName,
      currency,
      items: cart.items.map((i) => ({ name: i.name, qty: i.quantity, price: shownPrice(i), total: i.price * i.quantity })),
      subtotal: cart.subtotal(),
      tax: cart.taxTotal(),
      discount: cart.discount,
      total: cart.total(),
    });
  }, [cart.items, hw.customerDisplayEnabled, hw.poleDisplayEnabled, storeName]);

  // Snapshot of cart data captured at the moment Process Order is clicked.
  // Allows cart to be cleared immediately (no freeze) while mutation is in-flight.
  type CartSnapshot = {
    /** The whole cart as it was — put back if the server refuses the sale. */
    cart: Partial<ReturnType<typeof useCartStore.getState>>;
    items: CartItem[];
    subtotal: number;
    tax: number;
    total: number;
    totalDue: number;
    discount: number;
    paymentMethod: string;
    cashTendered: string;
    /** A split sale: each part as it was paid, in its own currency, and the change in the currency it was given in. */
    split?: { parts: ReceiptSplitPart[]; change?: ReceiptSplitChange };
    orderType: 'sit_in' | 'takeaway' | 'delivery';
    customerName: string;
    tableNumber: string;
    covers: number;
    ticketNum: string;
    note: string;
  };
  const saleSnapshotRef = useRef<CartSnapshot | null>(null);

  /**
   * After the server refused a sale (or a tab's closing): the order goes back
   * in the cart, as it was — unless the cashier has already started the next
   * one, which mustn't be overwritten. Says why it was refused either way.
   */
  const putBackRefusedOrder = (error: any, what: string) => {
    const snap = saleSnapshotRef.current;
    saleSnapshotRef.current = null;
    const reason = String(error?.response?.data?.message ?? error?.message ?? 'no answer from the server').replace(/\.$/, '');
    const restored = !!snap && useCartStore.getState().items.length === 0;
    if (restored) useCartStore.setState(snap!.cart);
    toast.error(`${what} — ${reason}.${restored ? ' The order is back in the cart.' : ''}`, { duration: 7000 });
  };

  // Prints a kitchen ticket for the lines on `items` the kitchen hasn't had yet:
  // each line at its product's kitchen station (or the default one), on this
  // till's printers for that station, and the rest by category — see
  // kitchenLinesFor. Chosen printers each take their share when printing;
  // the other modes' one printer takes its share here.
  // Returns true when kitchen printing is on, i.e. the caller should record
  // these lines as sent — even if none of them were for this till's printers.
  const sendKitchenTicket = (
    items: CartItem[],
    // waiter: the order's assigned waiter; falls back to whoever is logged in (counter orders).
    meta: { ticket: string; table: string; orderType: 'sit_in' | 'takeaway' | 'delivery'; covers: number; customerName: string; note: string; waiter?: string },
  ): boolean => {
    if (!hw.kitchenPrinterEnabled) return false;
    const defaultStation = kitchenStations?.find((s) => s.is_default)?.id;
    // A station deleted since this till was set up is forgotten, so its printer goes back to printing by category.
    const known = kitchenStations ? new Set(kitchenStations.map((s) => s.id)) : null;
    const current = (ids: number[] = []) => (known ? ids.filter((id) => known.has(id)) : ids);
    const printers = hw.kitchenPrinters.map((p) => ({ ...p, stationIds: current(p.stationIds) }));
    const mode = resolveReceiptPrintMode(hw.kitchenPrinterMode);
    const unsent = unsentKitchenItems(items).map((i) => {
      const product = allProducts.find((p: any) => p.id === i.product_id);
      return {
        name: i.name, qty: i.unsent, soldByWeight: i.sold_by_weight,
        categoryId: product?.category_id ?? product?.category?.id,
        stationId: product?.kitchen_station_id ?? defaultStation,
      };
    });
    const route = { categoryIds: hw.kitchenCategoryIds, stationIds: current(hw.kitchenStationIds) };
    const lines = mode === 'system' ? unsent : kitchenLinesFor(route, [route], unsent);
    if (lines.length === 0) return true;
    void printKitchenTicket({
      title: items.some((i) => (i.kitchen_sent_qty ?? 0) > 0) ? 'ADD TO ORDER' : 'NEW ORDER',
      ticket: meta.ticket,
      table: meta.table || undefined,
      orderType: meta.orderType,
      covers: meta.table ? meta.covers : undefined,
      waiter: meta.waiter || user?.name,
      customerName: meta.customerName || undefined,
      items: lines,
      note: meta.note || undefined,
    }, mode, printers).catch((error: any) => {
      toast.error(error?.message ?? 'Kitchen ticket failed to print');
    });
    return true;
  };

  // One name per sale (client_ref): a resend of a sale the server already
  // saved gets that sale back instead of a second one — see lib/saleRef.ts.
  const [saleRefs] = useState(() => new SaleRefKeeper());

  const saleMutation = useMutation({
    mutationFn: (payload: object) => paidWithPoints(payload)
      ? salesApi.create(payload).then((data) => ({ data: data as typeof data | null, offline: false }))
      : offlineMutate(() => salesApi.create(payload), 'sales', 'create', payload as Record<string, unknown>),
    onSuccess: (result, variables) => {
      // Saved, or queued with its name to send later: the next sale is a new one.
      saleRefs.done();
      // offlineMutate wraps the response: result.data is the axios response, its .data the body, the body's .data the sale.
      const sale = (result as any).data?.data?.data;
      const snap = saleSnapshotRef.current;

      // Persist to IndexedDB so My Sales / Cashup / Dashboard work when API is unavailable
      const paymentsFromPayload = (variables as any).payments ?? [];
      const now = actualNow().toISOString();
      db.sales.put({
        id: sale?.id ?? -(Date.now()),
        reference: sale?.reference ?? `OFFLINE-${Date.now()}`,
        status: 'completed',
        total: snap?.total ?? 0,
        subtotal: snap?.subtotal ?? 0,
        tax: snap?.tax ?? 0,
        discount: snap?.discount ?? 0,
        items: (snap?.items ?? []).map(i => ({ name: i.name, qty: i.quantity, price: shownPrice(i), total: (i.price - i.discount) * i.quantity })),
        items_count: snap?.items?.length ?? 0,
        payments: paymentsFromPayload,
        cashier_id: user?.id ?? 0,
        cashier_name: user?.name ?? '',
        branch_id: branchId,
        created_at: now,
        completed_at: now,
        is_offline: !!result.offline,
      }).catch(() => {});

      if (result.offline) toast.success('Sale finalized — saved locally, will sync automatically', { duration: 4000 });
      else toast.success(sale?.order_number != null ? `Sale finalized — Order #${sale.order_number}` : 'Sale finalized', { duration: 4000 });
      qc.invalidateQueries({ queryKey: ['next-order-number'] });

      const snapPayMethod = snap?.paymentMethod ?? 'cash';
      const snapTendered = snap?.cashTendered ?? '';
      const snapTotal = snap?.totalDue ?? snap?.total ?? 0;

      void printReceipt(
        buildReceiptDataFromSale(sale ?? null, {
          settings: storeSettings,
          storeName,
          storeAddress,
          storePhone,
          cashier: user?.name ?? '',
          currency,
          paymentMethod: snapPayMethod,
          amountTendered: snapPayMethod === 'cash' ? parseFloat(snapTendered) || snapTotal : undefined,
          change: snapPayMethod === 'cash' ? Math.max(0, (parseFloat(snapTendered) || 0) - snapTotal) : undefined,
          splitPayments: snap?.split?.parts,
          splitChange: snap?.split?.change,
          itemsFallback: (snap?.items ?? []).map((item) => ({
            name: item.name,
            qty: item.quantity,
            price: shownPrice(item),
            total: item.price * item.quantity,
          })),
          logo: companyLogo(storeSettings),
          vatNumber: storeSettings?.company_vat_number,
          tinNumber: storeSettings?.company_tin_number,
          currencyCode: activeCurrency?.code ?? 'USD',
          currencyRate: activeCurrency?.exchange_rate ?? 1,
          posNumber: String(user?.branch?.id ?? 1),
          orderType: snap?.orderType ?? 'sit_in',
          branchName: user?.branch?.name,
          customerName: snap?.customerName || undefined,
          tableNumber: snap?.tableNumber || undefined,
          covers: snap?.covers,
          deviceId: storeSettings?.fiscal_device_id || undefined,
          fiscalDay: storeSettings?.fiscal_day || undefined,
          recGn: storeSettings?.fiscal_rec_gn || undefined,
          rec68: storeSettings?.fiscal_rec_68 || undefined,
          openDrawer: drawerOpensFor(paymentsFromPayload),
        }),
        resolveReceiptPrintMode(hw.printerMode),
        hw.receiptPrinters
      ).catch((error: any) => {
        toast.error(error?.message ?? 'Sale completed, but receipt printing failed');
      });

      if (snap) {
        sendKitchenTicket(snap.items, {
          ticket: kitchenOrderLabel(sale, snap.ticketNum),
          table: snap.tableNumber,
          orderType: snap.orderType,
          covers: snap.covers,
          customerName: snap.customerName,
          note: snap.note,
          waiter: sale?.waiter?.name,
        });
      }

      broadcastCart({
        type: 'thankyou', storeName, currency,
        total: snap?.total,
        change: snapPayMethod === 'cash' ? Math.max(0, (parseFloat(snapTendered) || 0) - snapTotal)
          // The customer display shows the till's currency: split change given in another one isn't shown there.
          : snap?.split?.change && snap.split.change.code === activeCurrency?.code ? snap.split.change.amount : undefined,
      });
      setTimeout(() => broadcastCart({ type: 'idle', storeName, currency }), 4000);
      saleSnapshotRef.current = null;

      qc.invalidateQueries({ queryKey: ['dashboard'] });
      qc.invalidateQueries({ queryKey: ['pos-products'] });
      qc.invalidateQueries({ queryKey: ['products'] });
      qc.invalidateQueries({ queryKey: ['inventory'] });
      qc.invalidateQueries({ queryKey: ['inventory-low-count'] });
      qc.invalidateQueries({ queryKey: ['inventory-out-count'] });
    },
    // (Offline isn't an error: offlineMutate queues the sale instead.)
    onError: (error: any) => putBackRefusedOrder(error, 'Sale not saved'),
  });

  const holdMutation = useMutation({
    mutationFn: (payload: object) => offlineMutate(() => salesApi.hold(payload), 'sales', 'hold', payload as Record<string, unknown>),
    onSuccess: (_result) => {
      qc.invalidateQueries({ queryKey: ['held-sales-dashboard'] });
      // Cart already cleared in handleHoldOrder — nothing more to do here
    },
  });

  // "Add to Tab" — punches the cart's not-yet-synced lines onto the table's
  // open, unpaid Sale (creating it on the first punch), sends a kitchen
  // ticket, and leaves the tab open for more items / eventual payment.
  const addToTabMutation = useMutation({
    mutationFn: async (vars: {
      unsyncedItems: CartItem[]; tableId: number | null; waiterId: number | null;
      openSaleId: number | null; orderType: 'sit_in' | 'takeaway' | 'delivery';
      customerId: number | null; note: string;
    }) => {
      const payloadItems = vars.unsyncedItems.map((i) => ({
        product_id: i.product_id,
        product_variant_id: i.variant_id,
        quantity: i.quantity,
        unit_price: i.price,
        label_price: i.label_price ?? null,
        sold_by_weight: !!i.sold_by_weight,
        discount_type: i.discount > 0 ? 'fixed' : null,
        discount_value: i.discount > 0 ? lineDiscount(i) : 0,
      }));
      if (vars.openSaleId) {
        return salesApi.addItems(vars.openSaleId, { items: payloadItems });
      }
      return salesApi.create({
        branch_id: branchId,
        register_id: registerId,
        customer_id: vars.customerId,
        table_id: vars.tableId,
        waiter_id: vars.waiterId,
        order_type: vars.orderType,
        status: 'open',
        items: payloadItems,
        notes: vars.note,
      });
    },
    onSuccess: (result, vars) => {
      const sale = (result as any).data?.data;
      sendKitchenTicket(vars.unsyncedItems, {
        ticket: kitchenOrderLabel(sale, cart.ticketNum),
        table: cart.tableNumber !== 'Walk-in' ? cart.tableNumber : '',
        orderType: vars.orderType,
        covers: cart.covers,
        customerName: cart.customerName,
        note: vars.note,
        waiter: sale?.waiter?.name ?? cart.waiterName,
      });
      useCartStore.setState({
        items: useCartStore.getState().items.map((i) =>
          vars.unsyncedItems.some((u) => u.line_id === i.line_id) ? { ...i, synced_to_tab: true, kitchen_sent_qty: i.quantity } : i
        ),
      });
      cart.setTableTab({
        tableId: sale?.table_id ?? vars.tableId,
        openSaleId: sale?.id ?? vars.openSaleId,
        orderNumber: sale?.order_number ?? useCartStore.getState().orderNumber,
      });
      qc.invalidateQueries({ queryKey: ['next-order-number'] });
      toast.success(sale?.order_number != null ? `Order #${sale.order_number} sent to kitchen — tab stays open` : 'Sent to kitchen — tab stays open');
      qc.invalidateQueries({ queryKey: ['tables'] });
      qc.invalidateQueries({ queryKey: ['pos-products'] });
    },
    onError: (e: any) => toast.error(e?.response?.data?.message ?? 'Could not add to tab'),
  });

  // "Pay & Close Tab" — syncs any last unsynced lines, takes payment, and
  // settles the table's open Sale (SaleController::closeTab), freeing the table.
  const closeTabMutation = useMutation({
    mutationFn: async (vars: { saleId: number; unsyncedItems: CartItem[]; payments: SalePaymentLine[]; customerId: number | null }) => {
      if (vars.unsyncedItems.length > 0) {
        await salesApi.addItems(vars.saleId, {
          items: vars.unsyncedItems.map((i) => ({
            product_id: i.product_id,
            product_variant_id: i.variant_id,
            quantity: i.quantity,
            unit_price: i.price,
            label_price: i.label_price ?? null,
            sold_by_weight: !!i.sold_by_weight,
            discount_type: i.discount > 0 ? 'fixed' : null,
            discount_value: i.discount > 0 ? lineDiscount(i) : 0,
          })),
        });
      }
      const till = useCurrencyStore.getState().activeCurrency;
      return salesApi.closeTab(vars.saleId, {
        payments: vars.payments,
        currency_code: till?.code ?? 'USD',
        exchange_rate: till?.exchange_rate ?? 1,
        ...(vars.customerId ? { customer_id: vars.customerId } : {}),
      });
    },
    onSuccess: (result, vars) => {
      const sale = (result as any).data?.data;
      const snap = saleSnapshotRef.current;

      toast.success(sale?.order_number != null ? `Order #${sale.order_number} closed — payment received` : 'Tab closed — payment received');
      qc.invalidateQueries({ queryKey: ['next-order-number'] });

      const snapPayMethod = snap?.paymentMethod ?? 'cash';
      const snapTendered = snap?.cashTendered ?? '';
      const snapTotal = snap?.totalDue ?? snap?.total ?? 0;

      void printReceipt(
        buildReceiptDataFromSale(sale ?? null, {
          settings: storeSettings,
          storeName,
          storeAddress,
          storePhone,
          cashier: user?.name ?? '',
          currency,
          paymentMethod: snapPayMethod,
          amountTendered: snapPayMethod === 'cash' ? parseFloat(snapTendered) || snapTotal : undefined,
          change: snapPayMethod === 'cash' ? Math.max(0, (parseFloat(snapTendered) || 0) - snapTotal) : undefined,
          splitPayments: snap?.split?.parts,
          splitChange: snap?.split?.change,
          itemsFallback: (snap?.items ?? []).map((item) => ({
            name: item.name,
            qty: item.quantity,
            price: shownPrice(item),
            total: item.price * item.quantity,
          })),
          logo: companyLogo(storeSettings),
          vatNumber: storeSettings?.company_vat_number,
          tinNumber: storeSettings?.company_tin_number,
          currencyCode: activeCurrency?.code ?? 'USD',
          currencyRate: activeCurrency?.exchange_rate ?? 1,
          posNumber: String(user?.branch?.id ?? 1),
          orderType: snap?.orderType ?? 'sit_in',
          branchName: user?.branch?.name,
          customerName: snap?.customerName || undefined,
          tableNumber: snap?.tableNumber || undefined,
          covers: snap?.covers,
          deviceId: storeSettings?.fiscal_device_id || undefined,
          fiscalDay: storeSettings?.fiscal_day || undefined,
          recGn: storeSettings?.fiscal_rec_gn || undefined,
          rec68: storeSettings?.fiscal_rec_68 || undefined,
          openDrawer: drawerOpensFor(vars.payments),
        }),
        resolveReceiptPrintMode(hw.printerMode),
        hw.receiptPrinters
      ).catch((error: any) => {
        toast.error(error?.message ?? 'Tab closed, but receipt printing failed');
      });

      if (snap) {
        sendKitchenTicket(snap.items, {
          ticket: kitchenOrderLabel(sale, snap.ticketNum),
          table: snap.tableNumber,
          orderType: snap.orderType,
          covers: snap.covers,
          customerName: snap.customerName,
          note: snap.note,
          waiter: sale?.waiter?.name,
        });
      }

      saleSnapshotRef.current = null;
      qc.invalidateQueries({ queryKey: ['dashboard'] });
      qc.invalidateQueries({ queryKey: ['pos-products'] });
      qc.invalidateQueries({ queryKey: ['products'] });
      qc.invalidateQueries({ queryKey: ['inventory'] });
      qc.invalidateQueries({ queryKey: ['inventory-low-count'] });
      qc.invalidateQueries({ queryKey: ['inventory-out-count'] });
      qc.invalidateQueries({ queryKey: ['tables'] });
      navigate('/tables');
    },
    onError: (e: any) => putBackRefusedOrder(e, 'Tab not closed'),
  });

  // Shared by both the direct-add path (live scale reading, or a plain
  // count item) and the manual-weight-entry path below — keeps the price
  // check / stock check / toast messaging identical for both.
  const addProductWithQty = (product: any, qty: number, soldByWeight: boolean, priceOverride?: number, labelPrice?: number): boolean => {
    const price = priceOverride ?? parseFloat(product.selling_price);
    if (!price || Number.isNaN(price) || price <= 0) {
      toast.error(`${product.name} has no price set — add a price before selling it`, { duration: 3000 });
      return false;
    }
    // Tapping/scanning a product already in the cart adds a new line rather
    // than bumping an existing one — so the stock check here must sum every
    // line already in the cart for this product, not just look up one.
    const existingQty = cart.items.filter((i) => i.product_id === product.id).reduce((s, i) => s + i.quantity, 0);
    const stock = product.total_stock ?? product.stock_quantity ?? product.quantity_in_stock ?? null;
    const blockNegStock = storeSettings?.block_negative_stock !== 'false' && storeSettings?.block_negative_stock !== false;
    if (blockNegStock && product.track_stock !== false && stock !== null && existingQty + qty > stock) {
      toast.error(stock <= 0 ? `${product.name} is out of stock` : `Only ${stock} ${product.name} in stock`, { duration: 3000 });
      return false;
    }
    cart.addItem({
      product_id: product.id,
      name: product.name,
      sku: product.sku,
      price,
      cost: parseFloat(product.cost_price || 0),
      tax_rate: effectiveTaxRate(product, storeSettings),
      sold_by_weight: soldByWeight,
      scale_id: soldByWeight ? (product.scale_id ?? null) : undefined,
      label_price: labelPrice,
    }, qty);
    return true;
  };

  // Scale-printed barcode whose digits encode a PLU code plus a weight or
  // price (Settings → Barcodes), rather than being a literal product
  // barcode. Tried after the exact SKU/barcode lookup, so a product's own
  // barcode that starts with the scale's flag still rings up as itself;
  // returns false (and does nothing) for any code that doesn't match the
  // configured format.
  const exactCodeMatch = (code: string) =>
    allProducts.find((p: any) => (p.sku ?? '') === code || (p.barcode ?? '') === code);
  const tryAddEmbeddedBarcode = (code: string): boolean => {
    const label = resolveEmbeddedBarcode(code, storeSettings ?? {}, allProducts);
    if (!label) return false;
    const { decoded, product } = label;
    if (!product) {
      toast.error(label.conflict
        ? 'This scale label could be two different items — scan it in Settings → Barcodes → Test a label to fix the layout'
        : `No product with PLU code ${decoded.pluCode}`, { duration: 5000 });
      return true; // matched the barcode format — don't also fall through to a literal-barcode lookup
    }
    const line = embeddedCartLine(decoded, parseFloat(product.selling_price), storeSettings ?? {});
    if (addProductWithQty(product, line.qty, line.soldByWeight, line.price, line.labelPrice)) {
      toast.success(line.soldByWeight
        ? `Added ${product.name} (${line.qty.toFixed(3)} kg)`
        : `Added ${product.name}`, { duration: 800 });
    }
    return true;
  };

  const handleAddProduct = (product: any) => {
    const soldByWeight = !!product.sold_by_weight;
    if (soldByWeight) {
      // Read straight off this product's own assigned scale (not whichever
      // scale a previous weigh-in left "pending") — every product only ever
      // weighs on the one scale it's assigned to.
      const reading = product.scale_id != null ? getScaleReading(product.scale_id) : null;
      const productLiveKg = reading?.connected && reading.weight ? toKg(reading.weight) : null;
      const kg = productLiveKg && productLiveKg > 0 ? Math.round(productLiveKg * 1000) / 1000 : null;
      if (kg === null) {
        if (product.scale_id != null && !reading?.connected) toast.error(`${product.name} is sold by weight — its scale isn't connected, enter the weight manually`);
        setPendingWeightProduct(product);
        setWeightInput('');
        return;
      }
      if (addProductWithQty(product, kg, true)) toast.success(`Added ${product.name} (${kg.toFixed(3)} kg)`, { duration: 800 });
      return;
    }
    if (addProductWithQty(product, 1, false)) toast.success(`Added ${product.name}`, { duration: 800 });
  };

  const confirmPendingWeight = () => {
    if (!pendingWeightProduct) return;
    const n = parseFloat(weightInput);
    if (!isNaN(n) && n > 0) {
      const qty = Math.round(n * 1000) / 1000;
      if (addProductWithQty(pendingWeightProduct, qty, true)) toast.success(`Added ${pendingWeightProduct.name} (${qty.toFixed(3)} kg)`, { duration: 800 });
    }
    setPendingWeightProduct(null);
  };

  // Search-box Enter — an arrow-highlighted tile wins first (cashier navigated
  // the results with the keyboard), otherwise fall back to an exact SKU/barcode
  // match (or a single filtered result), so a cashier can key in a code without
  // touching the grid at all.
  const handleSearchEnter = () => {
    if (highlightIndex >= 0 && pagedProducts[highlightIndex]) {
      handleAddProduct(pagedProducts[highlightIndex]);
      setSearch('');
      return;
    }
    const code = search.trim();
    if (!code) return;
    const exact = exactCodeMatch(code);
    if (exact) { handleAddProduct(exact); setSearch(''); return; }
    if (tryAddEmbeddedBarcode(code)) { setSearch(''); return; }
    if (filteredProducts.length === 1) { handleAddProduct(filteredProducts[0]); setSearch(''); return; }
    toast.error(`No exact match for "${code}"`);
  };

  // ArrowUp/ArrowDown while the search box is focused move the highlight
  // through the currently visible page of results instead of doing nothing
  // (global ArrowUp/ArrowDown panel-scrolling in AppLayout already backs off
  // for focused inputs, so this is the only handler that sees them here).
  const handleSearchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (pagedProducts.length === 0) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setHighlightIndex((i) => Math.min(pagedProducts.length - 1, i + 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setHighlightIndex((i) => Math.max(0, i - 1));
    }
  };

  // A waiter is only required for a sit-in order at a table — walk-in,
  // takeaway and delivery orders never need one.
  const needsWaiter = cart.orderType === 'sit_in' && !!cart.tableId;

  const handleProcessSale = () => {
    // The payment as it is now, not as this render saw it.
    const { paymentMethod, cashTendered, isSplitPayment, splitPayments } = useCartStore.getState();
    if (cart.items.length === 0) return;
    if (needsWaiter && !cart.waiterId) {
      toast.error('Select a waiter before processing a sit-in order');
      setShowWaiterPicker(true);
      return;
    }

    // Points pay their part first (the server prices them); the rest is paid as usual.
    const pointsLine = pointsUsd > 0 ? [{ method: 'loyalty_points', points: loyaltyRedeem.points, amount: pointsUsd, ...(loyaltyRedeem.card ? { card: loyaltyRedeem.card } : {}) }] : [];
    let paymentsPayload: SalePaymentLine[];
    let splitPaid: CartSnapshot['split'];
    if (isSplitPayment) {
      // Each part is typed in its own currency; the server gets it in USD with
      // that currency, the change already taken off the cash it came out of.
      const parts = splitPartsOf(splitPayments);
      const s = summariseSplit(parts, dueUsd, shopCurrencies, splitChangeCode);
      if (s.problem) { toast.error(s.problem); return; }
      paymentsPayload = [...pointsLine, ...s.payments];
      splitPaid = {
        parts: parts.filter((p) => amountOf(p) > 0).map((p) => ({ method: p.method, code: p.code, symbol: symbolOf(shopCurrencies, p.code), amount: amountOf(p) })),
        change: s.change > 0 && s.changeCode ? { code: s.changeCode, symbol: symbolOf(shopCurrencies, s.changeCode), amount: s.change } : undefined,
      };
    } else {
      if (paymentMethod === 'cash' && payDue > 0 && (!cashTendered || parseFloat(cashTendered) < payDue)) {
        toast.error('Enter cash amount — must cover the total');
        return;
      }
      const rest = Math.max(0, cart.total() - pointsUsd);
      paymentsPayload = [...pointsLine, ...(rest > 0.0000005 || pointsLine.length === 0 ? [{ method: paymentMethod, amount: rest }] : [])];
    }

    // Capture snapshot BEFORE clearing — allows immediate cart reset without freezing
    const c = useCartStore.getState();
    const snap: CartSnapshot = {
      cart: {
        items: [...c.items], customerId: c.customerId, customerName: c.customerName, discount: c.discount, note: c.note,
        tableNumber: c.tableNumber, covers: c.covers, orderType: c.orderType, ticketNum: c.ticketNum,
        tableId: c.tableId, waiterId: c.waiterId, waiterName: c.waiterName, openSaleId: c.openSaleId, orderNumber: c.orderNumber,
        paymentMethod: c.paymentMethod, cashTendered: c.cashTendered, isSplitPayment: c.isSplitPayment, splitPayments: [...c.splitPayments],
      },
      items: [...cart.items],
      subtotal: cart.subtotal(),
      tax: cart.taxTotal(),
      total: cart.total(),
      totalDue: payDue,
      discount: cart.discount,
      paymentMethod: isSplitPayment ? 'split' : paymentMethod,
      cashTendered,
      split: splitPaid,
      orderType: cart.orderType,
      customerName: cart.customerName,
      tableNumber: cart.tableNumber !== 'Walk-in' ? cart.tableNumber : '',
      covers: cart.covers,
      ticketNum: cart.ticketNum,
      note: cart.note,
    };
    saleSnapshotRef.current = snap;

    // A tab already open on this table (via Add to Tab, or resumed from the
    // Tables page) — settle it instead of ringing up a brand new sale.
    if (cart.openSaleId) {
      const unsyncedItems = snap.items.filter((i) => !i.synced_to_tab);
      const openSaleId = cart.openSaleId;
      const customerId = cart.customerId;
      cart.newTicket();
      setCashTendered('');
      setSplitPayments([]);
      setIsSplitPayment(false);
      setLoyaltyRedeem(NO_POINTS);
      closeTabMutation.mutate({ saleId: openSaleId, unsyncedItems, payments: paymentsPayload, customerId });
      return;
    }

    // No warehouse_id: the server takes the stock from the branch's own warehouse.
    const salePayload = {
      branch_id: branchId,
      register_id: registerId,
      customer_id: cart.customerId,
      table_number: cart.tableNumber !== 'Walk-in' ? cart.tableNumber : null,
      table_id: cart.tableId,
      waiter_id: cart.waiterId,
      order_type: cart.orderType,
      items: snap.items.map((i) => ({
        product_id: i.product_id,
        product_variant_id: i.variant_id,
        quantity: i.quantity,
        unit_price: i.price,
        label_price: i.label_price ?? null,
        sold_by_weight: !!i.sold_by_weight,
        discount_type: i.discount > 0 ? 'fixed' : null,
        discount_value: i.discount > 0 ? lineDiscount(i) : 0,
      })),
      payments: paymentsPayload,
      // The currency the till took the payment in, so cash is counted per currency at cash-up.
      currency_code: activeCurrency?.code ?? 'USD',
      exchange_rate: activeCurrency?.exchange_rate ?? 1,
      discount_value: snap.discount,
      notes: cart.note,
    };

    // Clear UI immediately so cashier can start next sale without waiting for API
    cart.newTicket();
    setCashTendered('');
    setSplitPayments([]);
    setIsSplitPayment(false);
    setLoyaltyRedeem(NO_POINTS);

    // A retry of an order put back after an error keeps its name (same payload).
    saleMutation.mutate({ ...salePayload, client_ref: saleRefs.refFor(salePayload) });
  };

  const handleAddToTab = () => {
    // Live state, not this render's snapshot — the table/waiter pickers call
    // back into here right after changing the cart.
    const now = useCartStore.getState();
    if (now.items.length === 0) return;
    // A tab lives on a table — with none picked yet, choose one first; the
    // picker comes back here (via pendingAddToTab) once table + waiter are set.
    if (!now.tableId && !now.openSaleId) {
      pendingAddToTab.current = true;
      setShowTabTablePicker(true);
      return;
    }
    if (now.orderType === 'sit_in' && now.tableId && !now.waiterId) {
      pendingAddToTab.current = true;
      toast.error('Select a waiter before sending this order');
      setShowWaiterPicker(true);
      return;
    }
    pendingAddToTab.current = false;
    const unsyncedItems = now.items.filter((i) => !i.synced_to_tab);
    if (unsyncedItems.length === 0) {
      toast.error('Nothing new to send');
      return;
    }
    addToTabMutation.mutate({
      unsyncedItems,
      tableId: now.tableId,
      waiterId: now.waiterId,
      openSaleId: now.openSaleId,
      orderType: now.orderType,
      customerId: now.customerId,
      note: now.note,
    });
  };

  // Table chosen from the Add to Tab picker: a free table starts a new tab
  // there (asking for a waiter if none is set yet); an occupied one adds these
  // items to that table's existing tab under its waiter.
  const pickTableForTab = (table: any) => {
    setShowTabTablePicker(false);
    cart.setOrderType('sit_in');
    if (table.open_sale) {
      cart.setTableTab({
        tableId: table.id, openSaleId: table.open_sale.id, orderNumber: table.open_sale.order_number ?? null,
        waiterId: table.open_sale.waiter_id ?? null, waiterName: table.open_sale.waiter_name ?? '',
      });
    } else {
      cart.setTableTab({ tableId: table.id, openSaleId: null });
    }
    cart.setTableNumber(table.name);
    if (!useCartStore.getState().waiterId) {
      setShowWaiterPicker(true); // choosing a waiter continues the Add to Tab
      return;
    }
    handleAddToTab();
  };

  // New table created from the Add to Tab picker — it's free, so it goes
  // straight through pickTableForTab to start the tab there.
  const createTableForTabMutation = useMutation({
    // Not branchId, which falls back to 1 — a branch that may not exist. With
    // no branch of its own the server puts the table in the main branch.
    mutationFn: (payload: { name: string; seats: number }) =>
      tablesApi.create({ ...(user?.branch?.id ? { branch_id: user.branch.id } : {}), ...payload }).then((r) => r.data?.data),
    onSuccess: (table: any) => {
      toast.success('Table added');
      qc.invalidateQueries({ queryKey: ['tables'] });
      setNewTableName('');
      setNewTableSeats('2');
      if (table?.id) pickTableForTab(table);
    },
    onError: (e: any) => toast.error(e?.response?.data?.message ?? 'Could not add table'),
  });

  const submitNewTableForTab = () => {
    if (!newTableName.trim()) { toast.error('Table name is required'); return; }
    createTableForTabMutation.mutate({ name: newTableName.trim(), seats: parseInt(newTableSeats, 10) || 2 });
  };

  const handleHoldOrder = () => {
    if (cart.items.length === 0) return;
    // Holding prints nothing: the kitchen gets its ticket when the order is
    // paid (or sent with Add to Tab), for whatever lines it hasn't had yet.
    const heldItems = cart.items;
    // Save current cart to local held orders and clear cart immediately
    const holdPayload = {
      branch_id: branchId,
      customer_id: cart.customerId,
      table_number: cart.tableNumber !== 'Walk-in' ? cart.tableNumber : null,
      order_type: cart.orderType,
      cart_data: {
        items: heldItems,
        subtotal: cart.subtotal(),
        tax: cart.taxTotal(),
        total: cart.total(),
        discount: cart.discount,
      },
      note: cart.note,
    };
    cart.holdCurrentCart();
    cart.newTicket();
    setCashTendered('');
    setSplitPayments([]);
    setIsSplitPayment(false);
    toast.success('Order held — start a new order or tap a held order to resume', { duration: 3000 });
    // Sync to server in background (non-blocking)
    holdMutation.mutate(holdPayload);
  };

  const handleRestoreHeld = (heldId: string) => {
    if (cart.items.length > 0) {
      // Hold current cart first, then restore the selected one
      cart.holdCurrentCart();
    }
    cart.restoreHeldOrder(heldId);
    setShowHeldOrders(false);
    toast.success('Order resumed');
  };

  // cart.total() is always in the base currency (USD). Cash is tendered and
  // compared in whatever currency the cashier has selected (the note buttons,
  // "Exact", and split-payment amounts are all in that currency) — every
  // comparison against the amount due must use the converted figure, not the
  // raw USD total, or "Exact"/change/split-payment validation all break the
  // moment a non-USD currency is active.
  // Rounded to cents: prices are kept in USD to 6 decimals, so R28.50 at R17/$
  // comes back as R28.500007 — exact cash (R28.50) would count as short.
  // The customer's loyalty points paying part of this sale (Pay window).
  const loyaltyOn = loyaltyEnabled(storeSettings);
  const [loyaltyRedeem, setLoyaltyRedeem] = useState<LoyaltyRedeem>(NO_POINTS);
  // A loyalty card scanned on the till: its member and points (LoyaltyCardDialog).
  const [cardScan, setCardScan] = useState<{ number: string; notProduct: boolean } | null>(null);
  const total = cart.total();
  const exchangeRate = activeCurrency?.exchange_rate ?? 1;
  const totalDue = Math.round(total * exchangeRate * 100) / 100;
  // Loyalty points paid with come off first; cash, card or a split pays what's left (payDue).
  const pointsUsd = loyaltyOn && cart.customerId ? loyaltyRedeem.value : 0;
  const payDue = pointsUsd > 0 ? Math.max(0, Math.round((total - pointsUsd) * exchangeRate * 100) / 100) : totalDue;
  const change = paymentMethod === 'cash' && parseFloat(cashTendered) > payDue
    ? parseFloat(cashTendered) - payDue : 0;
  const fmtActive = (n: number) => `${activeCurrency?.symbol ?? '$'}${(Number.isFinite(n) ? n : 0).toFixed(2)}`;

  // Split: the customer pays in parts, each its own way and in its own
  // currency (the till's unless changed), against what's due in USD. Paid
  // over the bill, the change comes out of the cash in one currency.
  const tillCode = activeCurrency?.code ?? 'USD';
  const shopCurrencies = splitCurrencies(allCurrencies, activeCurrency);
  const dueUsd = Math.max(0, total - pointsUsd);
  const splitPartsOf = (ps: CartSplitPayment[]): SplitPart[] =>
    ps.map((p, i) => ({ id: i, method: p.method as SplitMethod, code: p.code ?? tillCode, amount: p.amount }));
  const [splitChangeCode, setSplitChangeCode] = useState<string | null>(null);
  // The part the keypad types into; its amounts before each key, for Undo; and
  // whether its amount was filled in for the cashier ("Exact", or a new part's
  // remainder) — the next digit then starts it afresh.
  const [splitSel, setSplitSel] = useState(0);
  const [splitEdit, setSplitEdit] = useState<{ history: string[]; fresh: boolean }>({ history: [], fresh: false });
  const splitParts = splitPartsOf(isSplitPayment ? splitPayments : []);
  const split = summariseSplit(splitParts, dueUsd, shopCurrencies, splitChangeCode);
  const selIdx = Math.max(0, Math.min(splitSel, splitParts.length - 1));
  const splitMoney = (code: string, n: number) => `${symbolOf(shopCurrencies, code)}${n.toFixed(2)}`;
  const setPartAmount = (idx: number, amount: string) => setSplitPayments((ps) => ps.map((p, i) => (i === idx ? { ...p, amount } : p)));
  const pickPart = (idx: number) => {
    if (idx !== selIdx) setSplitEdit({ history: [], fresh: false });
    setSplitSel(idx);
  };
  /** Another part, in a currency: it starts with what's still owed, in that currency. */
  const addPart = (code: string) => {
    const part: SplitPart = { id: splitParts.length, method: 'cash', code, amount: '' };
    const owed = exactFor(part, [...splitParts, part], shopCurrencies, dueUsd);
    setSplitPayments((ps) => [...ps, { method: 'cash', code, amount: owed > 0 ? owed.toFixed(2) : '' }]);
    setSplitEdit({ history: [], fresh: owed > 0 });
    setSplitSel(splitParts.length);
  };
  /** Split starts with one part to type into, in the till's currency. */
  const startSplit = () => {
    setIsSplitPayment(true);
    setSplitPayments([{ method: 'cash', code: tillCode, amount: '' }]);
    setSplitSel(0);
    setSplitChangeCode(null);
    setSplitEdit({ history: [], fresh: false });
  };
  const removePart = (idx: number) => {
    // The last part isn't taken away, only emptied: there's always one to type into.
    setSplitPayments((ps) => (ps.length > 1 ? ps.filter((_, i) => i !== idx) : [{ method: 'cash', code: tillCode, amount: '' }]));
    if (idx <= selIdx) setSplitSel(Math.max(0, selIdx - 1));
    setSplitEdit({ history: [], fresh: false });
  };

  /** The keypad on a split: it types into the picked part, "Exact" fills in what that part has left to pay. */
  const tenderSplit = (key: string) => {
    const part = splitParts[selIdx];
    if (!part) return;
    const cur = part.amount ?? '';
    if (key === 'undo') {
      const prev = splitEdit.history[splitEdit.history.length - 1];
      if (prev !== undefined) setPartAmount(selIdx, prev);
      setSplitEdit({ history: splitEdit.history.slice(0, -1), fresh: false });
      return;
    }
    const history = [...splitEdit.history, cur].slice(-30);
    const base = splitEdit.fresh ? '' : cur;
    let fresh = false;
    if (key === 'clear') setPartAmount(selIdx, '');
    else if (key === 'back') setPartAmount(selIdx, base.slice(0, -1));
    else if (key === 'exact') {
      const owed = exactFor(part, splitParts, shopCurrencies, dueUsd);
      setPartAmount(selIdx, owed > 0 ? owed.toFixed(2) : '');
      fresh = owed > 0;
    } else if (key === '.') { if (!base.includes('.')) setPartAmount(selIdx, (base || '0') + '.'); }
    else if (!/\.\d{2}$/.test(base)) setPartAmount(selIdx, base + key);
    setSplitEdit({ history, fresh });
  };

  // Keypad for Cash Tendered (or a split's part). Every change first pushes the previous value so "Undo" can step back.
  const tenderHistory = useRef<string[]>([]);
  const tender = (key: string) => {
    if (isSplitPayment) { tenderSplit(key); return; }
    const cur = cashTendered ?? '';
    const push = () => { tenderHistory.current.push(cur); if (tenderHistory.current.length > 30) tenderHistory.current.shift(); };
    if (key === 'undo') {
      const prev = tenderHistory.current.pop();
      if (prev !== undefined) setCashTendered(prev);
      return;
    }
    push();
    if (key === 'clear') setCashTendered('');
    else if (key === 'back') setCashTendered(cur.slice(0, -1));
    else if (key === 'exact') setCashTendered(payDue > 0 ? payDue.toFixed(2) : '');
    else if (key === '.') { if (!cur.includes('.')) setCashTendered((cur || '0') + '.'); }
    else if (!/\.\d{2}$/.test(cur)) setCashTendered(cur + key);
  };

  // ── The order panel's keypad ─────────────────────────────────────────────
  // A number typed on it is a quantity (Qty) or the cash handed over (Pay).
  // Qty acts on the selected line — the last one rung up, unless the cashier
  // taps another.
  const [entry, setEntry] = useState('');
  const [selectedLineId, setSelectedLineId] = useState<string | null>(null);
  const [showPay, setShowPay] = useState(false);
  const [showFunctions, setShowFunctions] = useState(false);
  // The last cash sale's change (with its currency), on the keypad's display until the next key.
  const [lastChange, setLastChange] = useState<string | null>(null);

  const lastLineId = cart.items[cart.items.length - 1]?.line_id ?? null;
  const prevLineCount = useRef(cart.items.length);
  useEffect(() => {
    const grew = cart.items.length > prevLineCount.current;
    prevLineCount.current = cart.items.length;
    if (grew) setLastChange(null);
    if (grew || !cart.items.some((i) => i.line_id === selectedLineId)) setSelectedLineId(lastLineId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cart.items.length, lastLineId]);
  const selectedLine = cart.items.find((i) => i.line_id === selectedLineId) ?? cart.items[cart.items.length - 1];
  const entryValue = entry === '' || entry === '.' ? null : parseFloat(entry);
  const busy = saleMutation.isPending || closeTabMutation.isPending;
  const readyToSell = cart.items.length > 0 && !busy && !needsRegisterSelection;
  const itemCount = cart.items.reduce((n, i) => n + (i.sold_by_weight ? 1 : i.quantity), 0);

  const press = (key: string) => {
    setLastChange(null);
    setEntry((cur) => {
      if (key === 'back') return cur.slice(0, -1);
      if (key === '.') return cur.includes('.') ? cur : (cur || '0') + '.';
      if (cur.length >= 9 || /\.\d{3}$/.test(cur)) return cur;
      return cur === '0' ? key : cur + key;
    });
  };

  const applyQty = () => {
    const line = selectedLine;
    if (!line) { toast.error('Add an item first'); return; }
    if (entryValue == null) { toast('Type the quantity on the keypad, then press Qty', { icon: '#️⃣' }); return; }
    if (!line.sold_by_weight && !Number.isInteger(entryValue)) { toast.error(`${line.name} is sold by the piece — type a whole number`); return; }
    if (entryValue <= 0) cart.removeItem(line.line_id);
    else cart.updateQty(line.line_id, line.sold_by_weight ? Math.round(entryValue * 1000) / 1000 : entryValue);
    setEntry('');
  };

  /** Opens the payment options; a number typed first is the cash handed over. */
  const openPay = (split = false) => {
    if (cart.items.length === 0) { toast.error('Add items first'); return; }
    if (split) {
      startSplit();
    } else if (entryValue != null) {
      setIsSplitPayment(false);
      setSplitPayments([]);
      setPaymentMethod('cash');
      setCashTendered(entry);
    }
    setEntry('');
    setLastChange(null);
    setShowPay(true);
  };

  /** Runs the sale as the payment stands; true when it went through (the till is on a new ticket). */
  const runSale = (): boolean => {
    if (!readyToSell) return false;
    const { paymentMethod: method, cashTendered: tendered, isSplitPayment: isSplit } = useCartStore.getState();
    const changeDue = isSplit
      ? (split.changeCode && split.change > 0 ? splitMoney(split.changeCode, split.change) : null)
      : method === 'cash' ? fmtActive(Math.max(0, (parseFloat(tendered) || 0) - payDue)) : null;
    handleProcessSale();
    if (useCartStore.getState().items.length > 0) return false;
    setLastChange(changeDue);
    setShowPay(false);
    return true;
  };

  const clearOrder = () => {
    cart.clearCart();
    setEntry('');
  };

  const productImages = new Map<number, string>();
  allProducts.forEach((p: any) => { if (p.image) productImages.set(p.id, p.image); });

  // External keyboard: land the cursor in Cash tendered whenever the payment
  // options open on cash, so the cashier can type the amount and press Enter.
  const cashInputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (showPay && paymentMethod === 'cash' && !isSplitPayment) cashInputRef.current?.focus();
  }, [showPay, paymentMethod, isSplitPayment]);

  const railRef = useRef<HTMLElement>(null);
  const railScroll = useScrollState(railRef, [categories.length]);
  const NAVY = '#0d2350';
  const NAVY_TILE = '#173463';
  const BLUE = '#2f6df6';
  // min-h matches the clamp's floor: Chrome before 79 (Android handheld tills)
  // ignores clamp(), and the keys would shrink to the height of their text.
  const KEY_CLS = 'min-h-[34px] rounded-xl font-semibold text-[21px] touch-manipulation transition-colors active:scale-[0.97] flex items-center justify-center';
  const KEY_H = 'clamp(34px, 4.5vh, 58px)';
  // The order panel's keypad (a slim amount row, then 4 rows of digits and an action key),
  // kept short so the order's lines get the room; min-height for Chrome before 79, which ignores clamp().
  const PAD_H = 'clamp(210px, 30vh, 300px)';
  const canProcess = !(cart.items.length === 0 || saleMutation.isPending || closeTabMutation.isPending || needsRegisterSelection || (needsWaiter && !cart.waiterId) || (isSplitPayment && !!split.problem) || (!isSplitPayment && paymentMethod === 'cash' && payDue > 0 && (!cashTendered || parseFloat(cashTendered) < payDue)));

  // The till's order controls, shown in the top bar (AppLayout's slot) beside its other buttons.
  const showAddToTab = cart.orderType === 'sit_in' && cart.items.some((i) => !i.synced_to_tab);
  const heldCount = cart.heldOrders.length;
  const topbarControls = (
    <>
      {/* The cashier connects and changes this till's printers here, without a manager */}
      <PrinterButton />
      {/* Phones reach held orders from Functions, so the bar keeps room for the rest */}
      <button
        type="button"
        onClick={() => setShowHeldOrders(true)}
        title={heldCount > 0 ? `${heldCount} held order${heldCount === 1 ? '' : 's'}` : 'Held orders'}
        className="hidden sm:flex items-center gap-2 h-11 px-3 flex-shrink-0 text-white text-sm font-semibold hover:brightness-125 touch-manipulation"
        style={{ background: '#16305e' }}
      >
        <ClipboardList size={20} className="text-blue-200" />
        <span className="hidden 2xl:inline whitespace-nowrap">Held orders</span>
        {heldCount > 0 && (
          <span className="min-w-[20px] h-5 px-1 bg-amber-400 text-[11px] font-bold text-slate-900 flex items-center justify-center tabular-nums">{heldCount}</span>
        )}
      </button>
      {needsWaiter && (
        <button
          type="button"
          onClick={() => setShowWaiterPicker(true)}
          disabled={!!cart.openSaleId}
          title={cart.openSaleId ? 'Waiter is locked once a tab is open' : cart.waiterId ? `Waiter: ${cart.waiterName}` : 'Select waiter (required)'}
          className={`flex items-center gap-2 h-11 px-3 flex-shrink-0 text-sm font-semibold touch-manipulation hover:brightness-110 disabled:opacity-70 ${cart.waiterId ? 'text-white' : 'text-slate-900'}`}
          style={{ background: cart.waiterId ? '#16305e' : '#fbbf24' }}
        >
          <Users size={18} className={cart.waiterId ? 'text-blue-200' : ''} />
          <span className="hidden sm:inline whitespace-nowrap max-w-[150px] truncate">{cart.waiterId ? cart.waiterName : 'Select waiter'}</span>
        </button>
      )}
      {showAddToTab && (
        <button
          type="button"
          onClick={handleAddToTab}
          disabled={addToTabMutation.isPending}
          title="Add to Tab — send these lines to the table's tab and the kitchen"
          className="flex items-center gap-2 h-11 px-3 sm:px-4 flex-shrink-0 text-white text-sm font-bold hover:brightness-110 disabled:opacity-50 touch-manipulation"
          style={{ background: BLUE }}
        >
          {addToTabMutation.isPending ? <Loader2 size={18} className="animate-spin" /> : <PauseCircle size={18} />}
          <span className="whitespace-nowrap"><span className="hidden sm:inline">Add to </span>Tab</span>
        </button>
      )}
    </>
  );

  return (
    <>
      {/* Fixed height against the viewport (matching CashierPage's approach) rather than
          relying on AppLayout's <main> to propagate a bounded height through flex-1 —
          that element scrolls the whole page instead of just this page's own regions. */}
      <div className="pos-screen -m-3 sm:-m-5 lg:-m-6 flex flex-col overflow-hidden" style={{ height: 'calc(100vh - 64px)', background: '#eef2f8' }}>

      {/* Below lg only one of products / ticket fits at a time — this tab picks which. */}
      <div className="flex lg:hidden items-stretch gap-2 px-2 sm:px-3 pt-2 flex-shrink-0">
        {(['products', 'ticket'] as const).map((tab) => (
          <button
            key={tab}
            type="button"
            onClick={() => setMobileTab(tab)}
            className={`flex-1 flex items-center justify-center gap-1.5 py-2.5 rounded-xl text-sm font-bold transition-colors touch-manipulation ${
              mobileTab === tab ? 'text-white' : 'bg-white text-slate-500 border border-slate-200'
            }`}
            style={mobileTab === tab ? { background: BLUE } : undefined}
          >
            {tab === 'products' ? <><LayoutGrid size={15} /> Products</> : (
              <>
                <ShoppingCart size={15} /> Ticket
                {cart.items.length > 0 && (
                  <span className={`ml-1 px-1.5 py-0.5 rounded-full text-[10px] font-bold tabular-nums ${mobileTab === 'ticket' ? 'bg-white text-blue-700' : 'bg-blue-600 text-white'}`}>
                    {cart.items.length} &middot; {formatCurrency(total)}
                  </span>
                )}
              </>
            )}
          </button>
        ))}
      </div>

      <div className="flex-1 flex min-h-0 overflow-hidden">

        {/* Category rail — big icon tiles on navy (lg+) */}
        <div className="hidden lg:flex flex-col w-[156px] flex-shrink-0 min-h-0" style={{ background: NAVY }}>
        <aside ref={railRef} className="flex-1 min-h-0 flex flex-col gap-2.5 overflow-y-auto p-2.5">
          {categories.map((cat) => {
            const Icon = iconForCategory(cat);
            const catImage = cat === 'All' ? undefined : categoryImages.get(cat);
            const active = activeCategory === cat;
            return (
              <button
                key={cat}
                type="button"
                onClick={() => setActiveCategory(cat)}
                title={cat === 'All' ? 'All Products' : cat}
                className={`flex-shrink-0 flex flex-col items-center justify-center gap-2 rounded-2xl min-h-[92px] px-2 ${catImage ? 'py-1.5' : 'py-3'} text-white text-[15px] font-semibold leading-tight text-center transition-colors touch-manipulation hover:brightness-125`}
                style={{ background: active ? BLUE : NAVY_TILE, boxShadow: active ? '0 6px 16px rgba(47,109,246,.35)' : undefined }}
              >
                {catImage
                  ? <img src={catImage} alt="" draggable={false} className="w-[68px] h-[68px] rounded-xl object-cover bg-white/10" />
                  : <Icon size={30} strokeWidth={1.6} />}
                <span className="line-clamp-2">{cat === 'All' ? 'All Items' : cat}</span>
              </button>
            );
          })}
        </aside>
        <ScrollArrows targetRef={railRef} state={railScroll} variant="rail" />
        </div>

        {/* Products: search + scan, then the grid */}
        <div className={`${mobileTab === 'products' ? 'flex' : 'hidden'} lg:flex flex-col flex-1 min-w-0 min-h-0 gap-3 p-3`}>
          <div className="flex items-stretch gap-3 flex-shrink-0">
            <form onSubmit={(e) => { e.preventDefault(); handleSearchEnter(); }} className="relative flex-1">
              <Search size={20} className="absolute left-4 top-1/2 -translate-y-1/2 text-slate-500 pointer-events-none" />
              <input
                ref={searchRef}
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                onKeyDown={handleSearchKeyDown}
                placeholder="Search product by name or SKU..."
                className="w-full h-[52px] pl-12 pr-14 bg-white border border-slate-200 focus:border-blue-400 rounded-xl text-[15px] focus:outline-none transition-colors shadow-sm"
              />
              <button
                type="button"
                onClick={() => setShowSearchModal(true)}
                className="absolute right-3 top-1/2 -translate-y-1/2 w-8 h-8 flex items-center justify-center text-slate-500 hover:text-blue-600 touch-manipulation"
                title="Open on-screen keyboard"
              >
                <Keyboard size={20} />
              </button>
            </form>
            <button
              type="button"
              onClick={() => { searchRef.current?.focus(); searchRef.current?.select(); }}
              title="Scan a barcode — the scanner types into the search box"
              className="flex items-center gap-2 px-5 h-[52px] rounded-xl bg-white border border-slate-200 text-[15px] font-semibold hover:bg-blue-50 transition-colors shadow-sm touch-manipulation flex-shrink-0"
              style={{ color: '#173463' }}
            >
              <ScanLine size={20} /> Scan
            </button>
          </div>

          {/* Category pills — small screens only; the rail above takes over at lg+ */}
          <div className="flex lg:hidden items-center gap-2 overflow-x-auto flex-shrink-0">
            {categories.map((cat) => (
              <button
                key={cat}
                type="button"
                onClick={() => setActiveCategory(cat)}
                className={`flex-shrink-0 px-3.5 py-2 rounded-xl text-xs font-semibold touch-manipulation ${activeCategory === cat ? 'text-white' : 'bg-white text-slate-600 border border-slate-200'}`}
                style={activeCategory === cat ? { background: BLUE } : undefined}
              >
                {cat === 'All' ? 'All Items' : cat}
              </button>
            ))}
          </div>

          <div className="flex-1 min-h-0 flex flex-col gap-2">
            {productsLoading ? (
              <div className="flex-1 flex items-center justify-center"><Loader2 size={28} className="animate-spin text-blue-500" /></div>
            ) : filteredProducts.length === 0 ? (
              <div className="flex-1 flex flex-col items-center justify-center text-slate-400 gap-2">
                <Search size={32} className="text-slate-300" />
                <p className="text-sm">No products found</p>
              </div>
            ) : (
              <div className="flex-1 grid grid-cols-2 md:grid-cols-3 xl:grid-cols-5 auto-rows-max content-start gap-2.5 overflow-y-auto min-h-0 pr-1">
                {pagedProducts.map((product: any, tileIndex: number) => {
                  // A product's own colour wins, then its category's colour — used only as
                  // the backdrop when there's no photo to show.
                  const tint = product.color
                    || (product.category?.name ? categoryColors.get(product.category.name) : undefined)
                    || undefined;
                  // Same "out of stock" rule handleAddProduct blocks on — grey the card out
                  // to match, so it reads as unavailable before the cashier even taps it.
                  const stock = product.total_stock ?? product.stock_quantity ?? product.quantity_in_stock ?? null;
                  const blockNegStock = storeSettings?.block_negative_stock !== 'false' && storeSettings?.block_negative_stock !== false;
                  const isOutOfStock = blockNegStock && product.track_stock !== false && stock !== null && stock <= 0;
                  return (
                    <PosProductTile
                      key={product.id}
                      product={product}
                      onClick={() => handleAddProduct(product)}
                      tint={tint ? `${tint}33` : undefined}
                      isOutOfStock={isOutOfStock}
                      highlighted={tileIndex === highlightIndex}
                      priceLabel={`${formatCurrency(parseFloat(product.selling_price))}${product.sold_by_weight ? '/kg' : ''}`}
                      innerRef={(el) => { tileRefs.current[tileIndex] = el; }}
                    />
                  );
                })}
              </div>
            )}

            {pageCount > 1 && (
              <div className="flex items-center justify-center gap-3 flex-shrink-0">
                <button type="button" onClick={() => setProductPage((p) => Math.max(0, p - 1))} disabled={clampedPage === 0}
                  className="w-11 h-11 flex items-center justify-center rounded-xl text-white disabled:opacity-30 disabled:cursor-not-allowed touch-manipulation" style={{ background: BLUE }} title="Previous page">
                  <ChevronLeft size={16} />
                </button>
                <span className="text-xs font-semibold text-slate-500 tabular-nums">Page {clampedPage + 1} of {pageCount}</span>
                <button type="button" onClick={() => setProductPage((p) => Math.min(pageCount - 1, p + 1))} disabled={clampedPage >= pageCount - 1}
                  className="w-11 h-11 flex items-center justify-center rounded-xl text-white disabled:opacity-30 disabled:cursor-not-allowed touch-manipulation" style={{ background: BLUE }} title="Next page">
                  <ChevronRight size={16} />
                </button>
              </div>
            )}
          </div>
        </div>

        {/* Right: the current order — its lines, the total, and the keypad with
            Pay / Qty / Clear / Functions. Below lg it is shown full-screen instead. */}
        <div className={`${mobileTab === 'ticket' ? 'flex' : 'hidden'} lg:flex flex-col w-full lg:w-[480px] xl:w-[560px] lg:flex-shrink-0 min-h-0 bg-white lg:border-l border-slate-200`}>

          {/* Header — held orders, the waiter and Add to Tab are up in the top bar */}
          <div className="flex items-center pl-4 pr-2 h-[60px] flex-shrink-0 text-white" style={{ background: NAVY }}>
            <div className="min-w-0 leading-tight">
              <p className="text-[19px] font-bold">Current order</p>
              <p className="text-[12px] font-semibold text-white/70 truncate">
                {cart.items.length} {cart.items.length === 1 ? 'line' : 'lines'}
                {cart.orderNumber != null ? ` · Order #${cart.orderNumber}` : ''}
                {/* Tables are usually named "Table 4" already — no "Table Table 4" */}
                {cart.tableId ? ` · ${/^table\b/i.test(cart.tableNumber.trim()) ? cart.tableNumber : `Table ${cart.tableNumber}`}` : ''}
              </p>
            </div>
          </div>

          {/* Lines */}
          <div className="flex-1 min-h-[120px] overflow-y-auto" style={{ background: '#f7f9fc' }}>
            {cart.items.length === 0 ? (
              <div className="flex flex-col items-center justify-center h-full text-slate-400 gap-1.5 py-6">
                <ShoppingCart size={44} strokeWidth={1.5} className="text-slate-300 mb-1" />
                <p className="text-[17px] font-bold text-slate-400">No items yet</p>
                <p className="text-[13px]">Tap a product to add it.</p>
              </div>
            ) : (
              cart.items.map((item) => (
                <CartRow
                  key={item.line_id}
                  item={item}
                  format={formatCurrency}
                  image={productImages.get(item.product_id)}
                  selected={item.line_id === selectedLine?.line_id}
                  onSelect={() => setSelectedLineId(item.line_id)}
                />
              ))
            )}
          </div>

          {/* Total bar: how many items, what it comes to */}
          <div className="flex items-stretch h-[56px] flex-shrink-0">
            <div className="flex-1 min-w-0 flex items-center gap-3 px-5 text-white" style={{ background: BLUE }}>
              <span className="relative flex-shrink-0" title={`${itemCount} item${itemCount === 1 ? '' : 's'}`}>
                <ShoppingCart size={30} strokeWidth={1.8} />
                <span className="absolute -top-2 -right-2.5 min-w-[22px] h-[22px] px-1 rounded-full bg-white text-[12px] font-bold flex items-center justify-center tabular-nums" style={{ color: BLUE }}>
                  {itemCount}
                </span>
              </span>
            </div>
            <div className="flex items-center justify-end px-4 text-white flex-shrink-0" style={{ background: NAVY }}>
              <span className="text-[28px] font-bold tabular-nums whitespace-nowrap leading-none">
                {activeCurrency?.code ? `${activeCurrency.code} ${totalDue.toFixed(2)}` : formatCurrency(total)}
              </span>
            </div>
          </div>

          {/* Keypad: the amount across the top, then rows of three digits, each
              with one action key the same size beside it (Pay, Qty, Clear, Functions).
              Rows are Fragments, not display:contents wrappers, which Chrome before 65
              draws as one cell per row with its keys stacked. */}
          <div className="grid grid-cols-4 grid-rows-[40px_repeat(4,minmax(0,1fr))] gap-px flex-shrink-0 border-t border-slate-200 bg-slate-200" style={{ height: PAD_H, minHeight: 210 }}>
            <div className="col-span-4 flex items-center justify-between gap-2 px-4 bg-white min-w-0">
              {entry !== '' ? (
                <>
                  <span className="text-[12px] font-semibold text-slate-400 truncate">
                    {entryValue != null && cart.items.length > 0 && entryValue >= totalDue ? `Change ${fmtActive(entryValue - totalDue)}` : ''}
                  </span>
                  <span className="text-[24px] leading-none font-bold tabular-nums text-slate-900">{entry}</span>
                </>
              ) : lastChange != null ? (
                <>
                  <span className="text-[12px] font-bold uppercase tracking-wider text-emerald-600">Change</span>
                  <span className="text-[24px] leading-none font-bold tabular-nums text-emerald-600">{lastChange}</span>
                </>
              ) : (
                <span className="ml-auto text-[13px] font-bold uppercase tracking-wider text-slate-400">Qty or cash</span>
              )}
            </div>
            {[['7', '8', '9'], ['4', '5', '6'], ['1', '2', '3'], ['.', '0', 'back']].map((row, r) => (
              <Fragment key={r}>
                {row.map((k) => (
                  <button
                    key={k}
                    type="button"
                    onClick={() => press(k)}
                    aria-label={k === 'back' ? 'Backspace' : k === '.' ? 'Decimal point' : k}
                    className="bg-white hover:bg-slate-50 active:bg-slate-100 text-[26px] font-bold text-slate-900 flex items-center justify-center touch-manipulation"
                  >
                    {k === 'back' ? <Delete size={30} strokeWidth={1.7} /> : k}
                  </button>
                ))}
                {[
                  <PadKey key="pay" label="Pay" fkey="F9" icon={CreditCard} onClick={() => openPay()} disabled={!readyToSell} tone="pay" />,
                  <PadKey key="qty" label="Qty" fkey="F4" icon={Hash} onClick={applyQty} disabled={cart.items.length === 0} />,
                  <PadKey key="clear" label="Clear" fkey="F5" icon={XCircle} onClick={clearOrder} disabled={cart.items.length === 0 && entry === ''} tone="danger" />,
                  <PadKey key="functions" label="Functions" icon={LayoutGrid} onClick={() => setShowFunctions(true)} />,
                ][r]}
              </Fragment>
            ))}
          </div>
        </div>
      </div>

      {/* Status bar */}
      <div className="bg-white border-t border-slate-200 px-3 sm:px-5 h-9 flex items-center flex-shrink-0 text-sm whitespace-nowrap">
        <span className="flex items-center gap-2 font-semibold flex-1 sm:flex-none sm:w-1/3" style={{ color: isServerUp ? '#0f9d6b' : '#d97706' }}>
          <span className="w-2.5 h-2.5 rounded-full" style={{ background: isServerUp ? '#10b981' : '#f59e0b' }} />
          {isServerUp ? 'Online' : 'Offline'}
        </span>
        <span className="hidden sm:inline w-1/3 text-center text-slate-600"><span className="font-semibold text-slate-800">{productFullName()}</span> &nbsp;v{APP_VERSION}</span>
        {/* Phones: icon-only actions, no version, so the bar fits a narrow screen */}
        <span className="sm:w-1/3 flex items-center justify-end gap-5 sm:gap-6 text-slate-600">
          {(hasPermission('manage_day_end') || hasRole('admin')) && (
            <button type="button" onClick={() => navigate('/day-end')} className="flex items-center gap-2 hover:text-blue-700 touch-manipulation">
              <CalendarCheck size={18} /> <span className="hidden sm:inline">End Day</span>
            </button>
          )}
          {(hasPermission('manage_settings') || hasRole('admin')) && (
            <button type="button" onClick={() => navigate('/settings')} className="flex items-center gap-2 hover:text-blue-700 touch-manipulation">
              <Settings size={18} /> <span className="hidden sm:inline">Settings</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => toast(SHORTCUTS, { icon: '⌨️', duration: 7000 })}
            className="flex items-center gap-2 hover:text-blue-700 touch-manipulation"
          >
            <HelpCircle size={18} /> <span className="hidden sm:inline">Help</span>
          </button>
        </span>
      </div>
    </div>

    {/* Pay — how the customer pays: cash (with change), card, mobile, or split */}
    {showPay && (
      <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-3" onClick={() => setShowPay(false)}>
        <div className="bg-white rounded-2xl shadow-2xl w-full max-w-[470px] max-h-[95vh] overflow-y-auto p-3" onClick={(e) => e.stopPropagation()}>
          <div className="flex items-center gap-3 px-1 pb-3">
            <div className="mr-auto">
              <p className="text-[12px] font-semibold uppercase tracking-wide text-slate-500">Amount due</p>
              <p className="text-[32px] font-bold tabular-nums leading-tight" style={{ color: NAVY }}>{fmtActive(payDue)}</p>
              {pointsUsd > 0 && <p className="text-[12px] font-semibold text-emerald-700">{fmtActive(totalDue)} less {loyaltyRedeem.points.toLocaleString()} points</p>}
            </div>
            <button type="button" onClick={() => setShowPay(false)} aria-label="Close" className="w-11 h-11 flex items-center justify-center rounded-xl text-slate-400 hover:text-slate-700 hover:bg-slate-100 touch-manipulation">
              <X size={22} />
            </button>
          </div>

          {loyaltyOn && (
            <div className="mb-2">
              <LoyaltyCheckoutPanel
                key={cart.customerId ?? 0}
                total={total}
                branchId={user?.branch?.id ?? null}
                customerId={cart.customerId}
                customerName={cart.customerName}
                onCustomer={(id, name) => cart.setCustomer(id, name)}
                redeem={loyaltyRedeem}
                onRedeem={setLoyaltyRedeem}
                format={formatCurrency}
              />
            </div>
          )}

          <div className="grid grid-cols-4 gap-2 mb-2">
            {PAYMENT_METHODS.map(({ value, label, icon: Icon }, idx) => {
              const active = !isSplitPayment && paymentMethod === value;
              return (
                <button
                  type="button"
                  key={value}
                  onClick={() => { if (isSplitPayment) { setIsSplitPayment(false); setSplitPayments([]); } setPaymentMethod(value); }}
                  aria-label={`Pay by ${label} (${idx + 1})`}
                  aria-pressed={active}
                  className={`h-[clamp(44px,5.4vh,72px)] min-h-[44px] flex flex-col items-center justify-center gap-1 rounded-xl text-[15px] font-semibold transition-colors touch-manipulation ${active ? 'text-white shadow-md' : 'text-slate-700 hover:brightness-95'}`}
                  style={{ background: active ? '#1f63e6' : '#eef3fb' }}
                >
                  <Icon size={22} strokeWidth={1.7} />
                  {label}
                </button>
              );
            })}
            <button
              type="button"
              onClick={() => { if (isSplitPayment) { setIsSplitPayment(false); setSplitPayments([]); } else startSplit(); }}
              aria-pressed={isSplitPayment}
              className={`h-[clamp(44px,5.4vh,72px)] min-h-[44px] flex flex-col items-center justify-center gap-1 rounded-xl text-[15px] font-semibold transition-colors touch-manipulation ${isSplitPayment ? 'text-white shadow-md' : 'text-slate-700 hover:brightness-95'}`}
              style={{ background: isSplitPayment ? '#1f63e6' : '#eef3fb' }}
            >
              <ArrowLeftRight size={22} strokeWidth={1.7} />
              Split
            </button>
          </div>

          {isSplitPayment ? (
            // Each part paid its own way and in its own currency; the keypad types into the picked one.
            <div role="group" aria-label="Split payment" className="space-y-2 mb-3">
              {splitParts.map((part, idx) => {
                const picked = idx === selIdx;
                return (
                  <div
                    key={idx}
                    onClick={() => pickPart(idx)}
                    className={`flex items-center gap-1.5 rounded-xl pl-2 pr-1 py-1 border-2 cursor-pointer transition-colors ${picked ? 'border-blue-400 bg-blue-50' : 'border-transparent bg-slate-50 hover:border-blue-200'}`}
                  >
                    <span className="w-4 flex-shrink-0 text-[11px] font-bold text-slate-400">{idx + 1}</span>
                    {shopCurrencies.length > 1 && (
                      <select
                        value={part.code}
                        onChange={(e) => { const code = e.target.value; setSplitPayments((ps) => ps.map((p, i) => (i === idx ? { ...p, code } : p))); pickPart(idx); }}
                        onClick={(e) => e.stopPropagation()}
                        aria-label={`Part ${idx + 1} currency`}
                        className="h-10 px-1 rounded-lg bg-white text-sm font-bold text-slate-700 focus:outline-none"
                      >
                        {shopCurrencies.map((c) => <option key={c.code} value={c.code}>{c.code}</option>)}
                      </select>
                    )}
                    <select
                      value={part.method}
                      onChange={(e) => { const method = e.target.value; setSplitPayments((ps) => ps.map((p, i) => (i === idx ? { ...p, method } : p))); pickPart(idx); }}
                      onClick={(e) => e.stopPropagation()}
                      aria-label={`Part ${idx + 1} paid by`}
                      className="h-10 px-1 rounded-lg bg-white text-sm font-semibold text-slate-700 focus:outline-none"
                    >
                      {PAYMENT_METHODS.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}
                    </select>
                    <span className="ml-auto pl-1 text-base font-semibold text-slate-400">{symbolOf(shopCurrencies, part.code).trim()}</span>
                    <input
                      type="text"
                      inputMode="decimal"
                      value={part.amount}
                      placeholder="0.00"
                      aria-label={`Part ${idx + 1} amount`}
                      onFocus={() => pickPart(idx)}
                      onChange={(e) => {
                        let v = e.target.value.replace(/[^0-9.]/g, '');
                        const bits = v.split('.');
                        if (bits.length > 2) v = bits[0] + '.' + bits.slice(1).join('');
                        if (/\.\d{3,}$/.test(v)) v = v.slice(0, v.indexOf('.') + 3);
                        if (splitEdit.fresh) setSplitEdit({ ...splitEdit, fresh: false });
                        setPartAmount(idx, v);
                      }}
                      onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); if (canProcess) runSale(); else if (cart.items.length > 0 && !needsRegisterSelection) handleProcessSale(); } }}
                      className="min-w-0 w-28 text-right bg-transparent text-[20px] font-semibold tabular-nums text-slate-800 placeholder:text-slate-300 focus:outline-none"
                    />
                    <button
                      type="button"
                      onClick={(e) => { e.stopPropagation(); removePart(idx); }}
                      aria-label={`Remove part ${idx + 1}`}
                      className="w-9 h-9 flex-shrink-0 flex items-center justify-center rounded-lg text-red-400 hover:text-white hover:bg-red-500 transition-colors touch-manipulation"
                    >
                      <X size={14} />
                    </button>
                  </div>
                );
              })}

              {/* Another part, in any currency the shop takes — it starts with what's still owed. */}
              <div className="flex gap-1.5">
                {shopCurrencies.map((c) => (
                  <button
                    key={c.code}
                    type="button"
                    onClick={() => addPart(c.code)}
                    aria-label={`Add a part paid in ${c.code}`}
                    className="flex-1 min-h-11 border-2 border-dashed border-slate-200 rounded-xl text-xs font-semibold text-slate-500 hover:text-blue-600 transition-colors flex items-center justify-center gap-1.5 touch-manipulation"
                  >
                    <Plus size={14} /> {shopCurrencies.length > 1 ? c.code : 'Add payment method'}
                  </button>
                ))}
              </div>

              {/* Where the payment stands: still to pay, or the change and the currency it's given in. */}
              {split.leftUsd > 0 && dueUsd > 0 ? (
                <div className="flex items-center justify-between gap-3 rounded-xl px-3 py-2 bg-amber-50">
                  <span className="text-[12px] font-bold uppercase tracking-wide text-amber-700">Still to pay</span>
                  <span className="text-right font-bold tabular-nums text-amber-700">
                    {[...new Set([splitParts[selIdx]?.code ?? tillCode, tillCode])].map((code, i) => (
                      <span key={code} className={i === 0 ? 'text-[22px]' : 'block text-[13px] opacity-80'}>{splitMoney(code, split.leftUsd * rateOf(shopCurrencies, code))}</span>
                    ))}
                  </span>
                </div>
              ) : split.change > 0 && split.changeCode ? (() => {
                const cashCodes = [...new Set(splitParts.filter((p) => p.method === 'cash' && amountOf(p) > 0).map((p) => p.code))];
                return (
                  <div className="rounded-xl px-3 py-2 bg-emerald-50">
                    <div className="flex items-center justify-between gap-3">
                      <span className="text-[12px] font-bold uppercase tracking-wide text-emerald-700">Change due</span>
                      <span className="text-[22px] font-bold tabular-nums text-emerald-700">{splitMoney(split.changeCode, split.change)}</span>
                    </div>
                    {cashCodes.length > 1 && (
                      <div role="group" aria-label="Give change in" className="flex items-center gap-1.5 mt-1.5">
                        <span className="text-[11px] font-semibold text-emerald-700" aria-hidden>Give change in</span>
                        {cashCodes.map((code) => (
                          <button
                            key={code}
                            type="button"
                            onClick={() => setSplitChangeCode(code)}
                            aria-pressed={code === split.changeCode}
                            className={`h-8 px-3 rounded-lg text-xs font-bold touch-manipulation ${code === split.changeCode ? 'bg-emerald-600 text-white' : 'bg-white text-emerald-700 hover:bg-emerald-100'}`}
                          >
                            {code}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })() : null}
              {split.problem && split.covered && (
                <p className="rounded-xl px-3 py-2 bg-red-50 text-sm font-semibold text-red-700">{split.problem}</p>
              )}
            </div>
          ) : paymentMethod === 'cash' ? (
            <div className="mb-2">
              <div className="flex items-center h-[clamp(40px,5.2vh,54px)] min-h-[40px] rounded-xl border border-slate-200 bg-white pl-4 pr-2">
                <span className="flex flex-col leading-tight">
                  <span className="text-[12px] font-medium text-slate-500 uppercase tracking-wide">Cash tendered</span>
                  {cashTendered && (
                    <span className={`text-[11px] font-semibold ${change > 0 ? 'text-emerald-600' : parseFloat(cashTendered) < payDue ? 'text-amber-600' : 'text-slate-500'}`}>
                      {parseFloat(cashTendered) < payDue ? `Short by ${fmtActive(payDue - parseFloat(cashTendered))}` : `Change: ${fmtActive(change)}`}
                    </span>
                  )}
                </span>
                <input
                  ref={cashInputRef}
                  type="text"
                  inputMode="decimal"
                  value={cashTendered}
                  placeholder="0.00"
                  aria-label="Cash tendered"
                  onChange={(e) => {
                    let v = e.target.value.replace(/[^0-9.]/g, '');
                    const parts = v.split('.');
                    if (parts.length > 2) v = parts[0] + '.' + parts.slice(1).join('');
                    if (/\.\d{3,}$/.test(v)) v = v.slice(0, v.indexOf('.') + 3);
                    setCashTendered(v);
                  }}
                  onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); if (canProcess) runSale(); else if (cart.items.length > 0 && !needsRegisterSelection) handleProcessSale(); } }}
                  className="ml-auto min-w-0 w-40 text-right bg-transparent text-[24px] font-medium tabular-nums text-slate-700 placeholder:text-slate-300 pr-3 focus:outline-none"
                />
                <button type="button" onClick={() => tender('clear')} aria-label="Clear cash tendered" className="w-9 h-9 flex items-center justify-center text-slate-500 hover:text-red-500 touch-manipulation">
                  <XCircle size={22} strokeWidth={1.6} />
                </button>
              </div>
            </div>
          ) : null}

          {/* Keypad — digits type into Cash Tendered; Process runs the sale (F9) for any method. */}
          <div className="grid grid-cols-4 gap-2">
            {[['7', '8', '9'], ['4', '5', '6'], ['1', '2', '3']].map((row, r) => (
              <Fragment key={r}>
                {row.map((d) => (
                  <button key={d} type="button" onClick={() => tender(d)} className={KEY_CLS} style={{ height: KEY_H, background: '#e6eefb', color: '#0f2a5c' }}>{d}</button>
                ))}
                {(() => {
                  const side = [
                    { label: 'Exact', act: () => tender('exact') },
                    { label: 'Undo', act: () => tender('undo') },
                    { label: 'Clear', act: () => tender('clear') },
                  ][r];
                  return (
                    <button type="button" onClick={side.act} className={`${KEY_CLS} !text-[17px]`} style={{ height: KEY_H, background: '#cfe0fb', color: '#1b4fbf' }}>{side.label}</button>
                  );
                })()}
              </Fragment>
            ))}
            <button type="button" onClick={() => tender('back')} aria-label="Backspace" className={KEY_CLS} style={{ height: KEY_H, background: '#d9e2ef', color: '#334155' }}><Delete size={24} strokeWidth={1.7} /></button>
            <button type="button" onClick={() => tender('0')} className={KEY_CLS} style={{ height: KEY_H, background: '#e6eefb', color: '#0f2a5c' }}>0</button>
            <button type="button" onClick={() => tender('.')} className={KEY_CLS} style={{ height: KEY_H, background: '#e6eefb', color: '#0f2a5c' }}>.</button>
            <button
              type="button"
              onClick={() => { if (canProcess) runSale(); else if (!needsRegisterSelection) handleProcessSale(); }}
              disabled={cart.items.length === 0 || busy}
              aria-label="Process sale (F9)"
              aria-keyshortcuts="F9"
              className={`${KEY_CLS} !text-[20px] gap-1.5 text-white disabled:opacity-40 disabled:cursor-not-allowed`}
              style={{ height: KEY_H, background: '#10a37f' }}
            >
              {busy ? <Loader2 size={22} className="animate-spin" /> : <><ChevronRight size={24} strokeWidth={2.4} /> {cart.openSaleId ? 'Close Tab' : 'Process'}</>}
            </button>
          </div>
        </div>
      </div>
    )}

    {/* Functions — everything else the till does */}
    {showFunctions && (
      <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-3" onClick={() => setShowFunctions(false)}>
        <div className="bg-white rounded-2xl shadow-2xl w-full max-w-md p-4" onClick={(e) => e.stopPropagation()}>
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-lg font-bold text-slate-900">Functions</h2>
            <button type="button" onClick={() => setShowFunctions(false)} aria-label="Close" className="w-10 h-10 flex items-center justify-center rounded-xl text-slate-400 hover:text-slate-700 hover:bg-slate-100 touch-manipulation">
              <X size={20} />
            </button>
          </div>
          <div className="grid grid-cols-2 gap-2">
            {([
              { label: 'Hold order', hint: 'F8', icon: PauseCircle, disabled: cart.items.length === 0 || holdMutation.isPending, act: handleHoldOrder },
              { label: `Held orders${cart.heldOrders.length ? ` (${cart.heldOrders.length})` : ''}`, icon: ClipboardList, act: () => setShowHeldOrders(true) },
              { label: 'Split payment', icon: ArrowLeftRight, disabled: !readyToSell, act: () => openPay(true) },
              { label: 'Remove line', icon: Trash2, disabled: !selectedLine, act: () => { if (selectedLine) cart.removeItem(selectedLine.line_id); } },
              { label: 'On-screen keyboard', icon: Keyboard, act: () => setShowSearchModal(true) },
              ...(needsWaiter ? [{ label: cart.waiterId ? `Waiter: ${cart.waiterName}` : 'Select waiter', icon: Users, disabled: !!cart.openSaleId, act: () => setShowWaiterPicker(true) }] : []),
              { label: 'Keyboard shortcuts', icon: HelpCircle, act: () => toast(SHORTCUTS, { icon: '⌨️', duration: 7000 }) },
            ] as Array<{ label: string; hint?: string; icon: typeof CreditCard; disabled?: boolean; act: () => void }>).map(({ label, hint, icon: Icon, disabled, act }) => (
              <button
                key={label}
                type="button"
                disabled={disabled}
                onClick={() => { setShowFunctions(false); act(); }}
                className="flex items-center gap-3 h-14 px-4 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-left text-[15px] font-semibold text-slate-800 disabled:opacity-40 disabled:cursor-not-allowed touch-manipulation"
              >
                <Icon size={20} className="flex-shrink-0 text-slate-500" />
                <span className="flex-1 min-w-0 truncate">{label}</span>
                {hint && <span className="text-[11px] font-bold text-slate-400">{hint}</span>}
              </button>
            ))}
          </div>
        </div>
      </div>
    )}

    {/* Held Orders Panel */}
    {showHeldOrders && (
      <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
        <div className="bg-white rounded-xl shadow-2xl w-full max-w-md max-h-[80vh] flex flex-col">
          <div className="flex items-center justify-between px-5 py-4 border-b border-gray-100">
            <div className="flex items-center gap-2">
              <PauseCircle size={18} className="text-amber-600" />
              <h2 className="font-bold text-gray-900">Held Orders</h2>
              <span className="text-xs bg-amber-100 text-amber-700 px-2 py-0.5 rounded-full font-semibold">{cart.heldOrders.length}</span>
            </div>
            <button type="button" onClick={() => setShowHeldOrders(false)} className="w-8 h-8 flex items-center justify-center text-gray-400 hover:text-gray-600 rounded-none hover:bg-gray-100">
              <X size={16} />
            </button>
          </div>
          <div className="flex-1 overflow-y-auto p-4 space-y-3">
            {cart.heldOrders.length === 0 ? (
              <p className="text-center text-gray-400 py-8 text-sm">No held orders</p>
            ) : (
              cart.heldOrders.map((held: HeldOrder) => (
                <div key={held.id} className="flex items-center justify-between bg-amber-50 border border-amber-200 rounded-lg px-4 py-3 gap-3">
                  <div className="flex-1 min-w-0">
                    <p className="font-semibold text-gray-900 text-sm truncate">{held.label}</p>
                    <p className="text-xs text-gray-500 flex items-center gap-1 mt-0.5">
                      <Clock size={11} />
                      {new Date(held.heldAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                      &nbsp;·&nbsp;{held.items.length} item{held.items.length !== 1 ? 's' : ''}
                      &nbsp;·&nbsp;{formatCurrency(held.items.reduce((s, i) => s + (i.price - i.discount) * i.quantity, 0))}
                    </p>
                  </div>
                  <div className="flex items-center gap-2 flex-shrink-0">
                    <button
                      type="button"
                      onClick={() => handleRestoreHeld(held.id)}
                      className="flex items-center gap-1.5 px-3 py-2 bg-amber-600 hover:bg-amber-700 text-white rounded-none text-xs font-semibold transition-colors touch-manipulation"
                    >
                      <PlayCircle size={13} /> Resume
                    </button>
                    <button
                      type="button"
                      onClick={() => cart.removeHeldOrder(held.id)}
                      className="w-8 h-8 flex items-center justify-center text-red-400 hover:text-red-600 hover:bg-red-50 rounded-none transition-colors touch-manipulation"
                      title="Discard held order"
                    >
                      <X size={14} />
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
          <div className="px-4 py-3 border-t border-gray-100">
            <p className="text-xs text-gray-400 text-center">Tap Resume to restore a held order. Your current cart will be held automatically if not empty.</p>
          </div>
        </div>
      </div>
    )}

    {/* Touch keyboard search modal */}
    {showSearchModal && (
      <OnScreenKeyboard
        value={search}
        onChange={setSearch}
        onClose={() => { setShowSearchModal(false); searchRef.current?.focus(); }}
        placeholder="Search products by name or SKU..."
        label="Product Search"
      />
    )}

    {/* Change Covers keypad */}
    {showCoversKeypad && (
      <NumericKeypad
        modal
        value={coversInput}
        onChange={setCoversInput}
        onConfirm={() => {
          const n = parseInt(coversInput, 10);
          if (!isNaN(n) && n > 0) cart.setCovers(n);
          setShowCoversKeypad(false);
        }}
        onClose={() => setShowCoversKeypad(false)}
        label="Covers"
        allowDecimal={false}
        confirmLabel="✓ Set Covers"
        confirmCls="bg-blue-600 hover:bg-blue-700 text-white border-blue-600"
      />
    )}

    {/* Table picker for Add to Tab */}
    {showTabTablePicker && (
      <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 p-4">
        <div className="bg-white rounded-lg shadow-xl w-full max-w-2xl p-6 max-h-[85vh] flex flex-col">
          <div className="flex items-center justify-between mb-1">
            <h2 className="font-bold text-gray-900">Add to Tab — choose a table</h2>
            <button onClick={() => { setShowTabTablePicker(false); pendingAddToTab.current = false; }} className="text-gray-400 hover:text-gray-600"><X size={18} /></button>
          </div>
          <p className="text-xs text-gray-500 mb-4">A free table starts a new tab. An occupied table adds these items to its open tab.</p>
          {tabTablesLoading ? (
            <div className="flex justify-center py-8"><Loader2 size={20} className="animate-spin text-blue-500" /></div>
          ) : tabTables.length === 0 ? (
            canManageTables ? (
              <form onSubmit={(e) => { e.preventDefault(); submitNewTableForTab(); }} className="py-2">
                <p className="text-sm text-amber-600 mb-3">No tables set up yet — add one to start this tab.</p>
                <div className="flex gap-2 items-end">
                  <label className="flex-1 text-xs font-semibold text-gray-600">
                    Table name
                    <input autoFocus value={newTableName} onChange={(e) => setNewTableName(e.target.value)} maxLength={50}
                      placeholder="e.g. Table 1"
                      className="mt-1 w-full border border-gray-300 rounded-lg px-3 py-2 text-sm font-normal text-gray-900 focus:outline-none focus:ring-2 focus:ring-blue-500" />
                  </label>
                  <label className="w-24 text-xs font-semibold text-gray-600">
                    Seats
                    <input type="number" min={1} value={newTableSeats} onChange={(e) => setNewTableSeats(e.target.value)}
                      className="mt-1 w-full border border-gray-300 rounded-lg px-3 py-2 text-sm font-normal text-gray-900 focus:outline-none focus:ring-2 focus:ring-blue-500" />
                  </label>
                  <button type="submit" disabled={createTableForTabMutation.isPending}
                    className="flex items-center gap-1.5 px-4 py-2 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-sm font-semibold disabled:opacity-60 touch-manipulation">
                    {createTableForTabMutation.isPending ? <Loader2 size={15} className="animate-spin" /> : <Plus size={15} />} Add table
                  </button>
                </div>
              </form>
            ) : (
              <p className="text-sm text-amber-600 py-6 text-center">No tables set up yet — ask a manager to add them on the Tables page.</p>
            )
          ) : (
            <div className="grid grid-cols-3 sm:grid-cols-4 gap-2.5 overflow-y-auto">
              {tabTables.map((t: any) => (
                <button key={t.id} type="button" onClick={() => pickTableForTab(t)}
                  className={`rounded-xl border-2 p-3 text-left touch-manipulation transition-colors ${
                    t.open_sale ? 'border-amber-300 bg-amber-50 hover:bg-amber-100' : 'border-emerald-300 bg-emerald-50 hover:bg-emerald-100'
                  }`}>
                  <p className="font-bold text-gray-900">{t.name}</p>
                  {t.open_sale ? (
                    <>
                      <p className="text-xs text-amber-700 font-semibold mt-0.5">Open · {formatCurrency(Number(t.open_sale.total) || 0)}</p>
                      <p className="text-[11px] text-gray-500 truncate">{t.open_sale.waiter_name ?? 'No waiter'}</p>
                    </>
                  ) : (
                    <p className="text-xs text-emerald-700 font-semibold mt-0.5">Free · {t.seats} seats</p>
                  )}
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
    )}

    {/* Waiter picker — mandatory for every sit-in order */}
    {showWaiterPicker && (
      <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 p-4">
        <div className="bg-white rounded-lg shadow-xl w-full max-w-sm p-6">
          <div className="flex items-center justify-between mb-4">
            <h2 className="font-bold text-gray-900">Select Waiter</h2>
            <button onClick={() => { setShowWaiterPicker(false); pendingAddToTab.current = false; }} className="text-gray-400 hover:text-gray-600"><X size={18} /></button>
          </div>
          {waiters.length === 0 ? (
            <p className="text-xs text-amber-600 mb-4">No staff have the "waiter" role yet — assign it from Users.</p>
          ) : (
            <div className="space-y-1.5 mb-4 max-h-64 overflow-y-auto">
              {waiters.map((w: any) => (
                <button
                  key={w.id}
                  type="button"
                  onClick={() => {
                    cart.setWaiter(w.id, w.name);
                    setShowWaiterPicker(false);
                    if (pendingAddToTab.current) handleAddToTab();
                  }}
                  className={`w-full text-left px-3 py-2.5 rounded-lg text-sm font-semibold border touch-manipulation ${
                    cart.waiterId === w.id ? 'border-blue-500 bg-blue-50 text-blue-700' : 'border-slate-200 text-slate-700 hover:bg-slate-50'
                  }`}
                >
                  {w.name}
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
    )}

    {/* Manual weight entry — a weight-priced product tapped with no live scale reading */}
    {pendingWeightProduct && (
      <NumericKeypad
        modal
        value={weightInput}
        onChange={setWeightInput}
        onConfirm={confirmPendingWeight}
        onClose={() => setPendingWeightProduct(null)}
        label={`Weight (kg) — ${pendingWeightProduct.name}${pendingWeightProduct.scale_id != null ? (pendingScaleReading.connected ? ' — place on scale or type weight' : ' — scale not connected') : ''}`}
        allowDecimal
        quickAmounts={liveKg && liveKg > 0 ? [Math.round(liveKg * 1000) / 1000] : undefined}
        confirmLabel="✓ Add to Cart"
        confirmCls="bg-blue-600 hover:bg-blue-700 text-white border-blue-600"
      />
    )}

    {needsRegisterSelection && <SelectTillModal registers={fiscalRegisters} onSelect={selectRegister} />}

    {cardScan && (
      <LoyaltyCardDialog
        key={cardScan.number}
        number={cardScan.number}
        notProduct={cardScan.notProduct}
        currentCustomerId={cart.customerId}
        format={formatCurrency}
        onCustomerChosen={(id, name, card) => { cart.setCustomer(id, name); setLoyaltyRedeem({ points: 0, value: 0, card }); }}
        onClose={() => setCardScan(null)}
      />
    )}
    {topbarSlot && createPortal(topbarControls, topbarSlot)}
    </>
  );
}
