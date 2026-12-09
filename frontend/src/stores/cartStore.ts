import { create } from 'zustand';
import { persist } from 'zustand/middleware';

export interface CartItem {
  // Unique per cart line — the same product can appear on more than one line
  // (each tap/scan adds a new line rather than bumping an existing one), so
  // product_id alone can no longer identify a specific row.
  line_id: string;
  product_id: number;
  variant_id?: number;
  name: string;
  sku: string;
  price: number;
  cost: number;
  tax_rate: number;
  quantity: number;
  discount: number;
  // Butchery/deli/produce items priced per kg — quantity is a live scale
  // reading (fractional kg) instead of a unit count, and the qty keypad
  // allows decimals for this line.
  sold_by_weight?: boolean;
  // Which registered scale this line is weighed on (products.scale_id) — lets
  // the qty-edit keypad keep suggesting live readings from the right scale.
  scale_id?: number | null;
  // A scale label rounded to 0.05 (Settings → Barcodes): the price per kg the
  // label prints, while `price` is nudged so quantity × price is the label's
  // rounded total. Shown and printed in place of `price` (see shownPrice), so
  // the line reads like the label: 0.526 kg × 3.49 = 1.85. Dropped when the
  // weight is changed by hand — the label's total no longer applies.
  label_price?: number;
  // How much of this line the kitchen has already been sent a ticket for. An
  // open table is held and resumed many times; only the difference between
  // quantity and this goes on the next kitchen ticket. Travels with the line
  // through hold/resume (it's part of the held cart_data).
  kitchen_sent_qty?: number;
  // True once this line has actually been punched onto the backend's open
  // tab Sale (via "Add to Tab" or by resuming one) — an unsynced line still
  // needs to go through addToTab before the tab can be closed/paid.
  synced_to_tab?: boolean;
}

/** The price a line shows and prints: the scale label's price per kg, if it came from one. */
export function shownPrice(item: { price: number; label_price?: number | null }): number {
  return item.label_price ?? item.price;
}

/** The part of each line the kitchen hasn't had a ticket for yet. */
export function unsentKitchenItems(items: CartItem[]): Array<CartItem & { unsent: number }> {
  return items
    .map((i) => ({ ...i, unsent: Math.round((i.quantity - (i.kitchen_sent_qty ?? 0)) * 1000) / 1000 }))
    .filter((i) => i.unsent > 0);
}

let lineIdCounter = 0;
function newLineId(): string {
  lineIdCounter += 1;
  return `line-${Date.now()}-${lineIdCounter}`;
}

export interface HeldOrder {
  id: string;
  label: string;
  items: CartItem[];
  customerId: number | null;
  customerName: string;
  discount: number;
  note: string;
  heldAt: string;
  tableNumber: string;
  // Kept so a resumed table's add-on kitchen tickets carry the same ticket number.
  ticketNum?: string;
  covers?: number;
}

export const TABLES = ['Walk-in', ...Array.from({ length: 20 }, (_, i) => `T-${i + 1}`)];

function randomTicketNum(): string {
  return `#${Math.floor(Math.random() * 9000) + 1000}`;
}

/** One part of a split payment on the Advanced POS: how it's paid, in which currency (the till's when unset), and the amount as typed in it. */
export interface CartSplitPayment {
  method: string;
  amount: string;
  code?: string;
}

interface CartState {
  items: CartItem[];
  customerId: number | null;
  customerName: string;
  discount: number;
  note: string;
  heldOrders: HeldOrder[];
  // Current-order attributes — shared globally so both the POS page and the
  // app shell (top nav) can display/edit them without prop drilling.
  tableNumber: string;
  covers: number;
  orderType: 'sit_in' | 'takeaway' | 'delivery';
  ticketNum: string;
  // Set when this order was opened from the Tables page — ties the cart to a
  // real restaurant_table + the waiter assigned for this visit. openSaleId is
  // set once the tab actually exists as a Sale (status='open') on the
  // backend — null while still building the first punch of a new tab.
  tableId: number | null;
  waiterId: number | null;
  waiterName: string;
  openSaleId: number | null;
  /** The open tab's order number — fixed by the server when the tab was first saved. */
  orderNumber: number | null;
  // Payment-form state — also shared so "New Ticket" from the top nav can
  // reset it, even though the form itself renders inside POSPage.
  paymentMethod: string;
  cashTendered: string;
  isSplitPayment: boolean;
  splitPayments: CartSplitPayment[];
  addItem: (item: Omit<CartItem, 'line_id' | 'quantity' | 'discount'>, quantity?: number) => CartItem;
  updateQty: (line_id: string, qty: number) => void;
  updateDiscount: (line_id: string, discount: number) => void;
  removeItem: (line_id: string) => void;
  setCustomer: (id: number | null, name: string) => void;
  setDiscount: (d: number) => void;
  setNote: (n: string) => void;
  setTableNumber: (t: string) => void;
  setCovers: (c: number) => void;
  setOrderType: (t: 'sit_in' | 'takeaway' | 'delivery') => void;
  cycleOrderType: () => void;
  setWaiter: (id: number | null, name: string) => void;
  setTableTab: (v: { tableId: number | null; waiterId?: number | null; waiterName?: string; openSaleId?: number | null; orderNumber?: number | null }) => void;
  setPaymentMethod: (m: string) => void;
  setCashTendered: (v: string) => void;
  setIsSplitPayment: (v: boolean) => void;
  setSplitPayments: (v: CartSplitPayment[] | ((prev: CartSplitPayment[]) => CartSplitPayment[])) => void;
  clearCart: () => void;
  newTicket: () => void;
  holdCurrentCart: (label?: string) => string;
  markSentToKitchen: () => void;
  restoreHeldOrder: (id: string) => void;
  removeHeldOrder: (id: string) => void;
  subtotal: () => number;
  taxTotal: () => number;
  total: () => number;
}

export const useCartStore = create<CartState>()(
  persist(
    (set, get) => ({
      items: [],
      customerId: null,
      customerName: '',
      discount: 0,
      note: '',
      heldOrders: [],
      tableNumber: 'Walk-in',
      covers: 1,
      orderType: 'sit_in',
      ticketNum: randomTicketNum(),
      tableId: null,
      waiterId: null,
      waiterName: '',
      openSaleId: null,
      orderNumber: null,
      paymentMethod: 'cash',
      cashTendered: '',
      isSplitPayment: false,
      splitPayments: [],
      // Every tap/scan adds its own new line, even for a product already in the
      // cart — the cart reads as a running list of what was rung up, in order,
      // rather than one row per product with a running quantity.
      addItem: (item, quantity = 1) => {
        const newItem: CartItem = { ...item, line_id: newLineId(), quantity, discount: 0 };
        set({ items: [...get().items, newItem] });
        return newItem;
      },
      updateQty: (id, qty) => set({
        items: qty <= 0
          ? get().items.filter((i) => i.line_id !== id)
          : get().items.map((i) => {
              if (i.line_id !== id) return i;
              // A scale label's line re-weighed by hand: its rounded total no
              // longer applies, so it's kg × the price per kg again.
              if (i.label_price != null && qty !== i.quantity) return { ...i, quantity: qty, price: i.label_price, label_price: undefined };
              return { ...i, quantity: qty };
            }),
      }),
      updateDiscount: (id, discount) => set({ items: get().items.map((i) => i.line_id === id ? { ...i, discount } : i) }),
      removeItem: (id) => set({ items: get().items.filter((i) => i.line_id !== id) }),
      setCustomer: (id, name) => set({ customerId: id, customerName: name }),
      setDiscount: (d) => set({ discount: d }),
      setNote: (n) => set({ note: n }),
      setTableNumber: (t) => set({ tableNumber: t }),
      setCovers: (c) => set({ covers: c }),
      setOrderType: (t) => set({ orderType: t }),
      cycleOrderType: () => {
        const order: Array<'sit_in' | 'takeaway' | 'delivery'> = ['sit_in', 'takeaway', 'delivery'];
        set({ orderType: order[(order.indexOf(get().orderType) + 1) % order.length] });
      },
      setWaiter: (id, name) => set({ waiterId: id, waiterName: name }),
      setTableTab: (v) => set({
        tableId: v.tableId,
        ...(v.waiterId !== undefined ? { waiterId: v.waiterId } : {}),
        ...(v.waiterName !== undefined ? { waiterName: v.waiterName } : {}),
        ...(v.openSaleId !== undefined ? { openSaleId: v.openSaleId } : {}),
        // A different tab (or none yet) has a different number — or none.
        ...(v.orderNumber !== undefined ? { orderNumber: v.orderNumber } : v.openSaleId !== undefined ? { orderNumber: null } : {}),
      }),
      setPaymentMethod: (m) => set({ paymentMethod: m }),
      setCashTendered: (v) => set({ cashTendered: v }),
      setIsSplitPayment: (v) => set({ isSplitPayment: v }),
      setSplitPayments: (v) => set({ splitPayments: typeof v === 'function' ? v(get().splitPayments) : v }),
      clearCart: () => set({ items: [], customerId: null, customerName: '', discount: 0, note: '' }),
      newTicket: () => set({
        items: [], customerId: null, customerName: '', discount: 0, note: '',
        tableNumber: 'Walk-in', covers: 1, orderType: 'sit_in', ticketNum: randomTicketNum(),
        tableId: null, waiterId: null, waiterName: '', openSaleId: null, orderNumber: null,
        paymentMethod: 'cash', cashTendered: '', isSplitPayment: false, splitPayments: [],
      }),
      holdCurrentCart: (label?: string) => {
        const { items, customerId, customerName, discount, note, tableNumber, ticketNum, covers } = get();
        const id = `hold-${Date.now()}`;
        const holdLabel = label || (customerName ? customerName : `Order ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`);
        const held: HeldOrder = { id, label: holdLabel, items: [...items], customerId, customerName, discount, note, heldAt: new Date().toISOString(), tableNumber, ticketNum, covers };
        set({ heldOrders: [...get().heldOrders, held], items: [], customerId: null, customerName: '', discount: 0, note: '', tableNumber: 'Walk-in' });
        return id;
      },
      restoreHeldOrder: (id: string) => {
        const held = get().heldOrders.find((h) => h.id === id);
        if (!held) return;
        set({
          items: held.items,
          customerId: held.customerId,
          customerName: held.customerName,
          discount: held.discount,
          note: held.note,
          tableNumber: held.tableNumber || 'Walk-in',
          ...(held.ticketNum ? { ticketNum: held.ticketNum } : {}),
          ...(held.covers ? { covers: held.covers } : {}),
          heldOrders: get().heldOrders.filter((h) => h.id !== id),
        });
      },
      removeHeldOrder: (id: string) => set({ heldOrders: get().heldOrders.filter((h) => h.id !== id) }),
      markSentToKitchen: () => set({ items: get().items.map((i) => ({ ...i, kitchen_sent_qty: i.quantity })) }),
      // Prices are VAT-inclusive — tax_rate is already baked into i.price, so
      // taxTotal below extracts the VAT portion out of subtotal rather than
      // adding it on top (must mirror SaleController::store's calculation).
      subtotal: () => get().items.reduce((sum, i) => sum + i.price * i.quantity - i.discount * i.quantity, 0),
      taxTotal: () => get().items.reduce((sum, i) => {
        const taxable = (i.price - i.discount) * i.quantity;
        return sum + (taxable - taxable / (1 + i.tax_rate / 100));
      }, 0),
      total: () => get().subtotal() - get().discount,
    }),
    {
      name: 'cart-storage',
      partialize: (s) => ({ heldOrders: s.heldOrders }),
    }
  )
);
