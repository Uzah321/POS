import api from '../lib/axios';

export const authApi = {
  login: (data: { username: string; password: string }) => api.post('/auth/login', data),
  logout: () => api.post('/auth/logout'),
  me: () => api.get('/auth/me'),
  updateProfile: (data: FormData | object) => api.put('/auth/profile', data),
};

export const productsApi = {
  list: (params?: object) => api.get('/products', { params }),
  search: (q: string) => api.get('/products/search', { params: { q } }),
  get: (id: number) => api.get(`/products/${id}`),
  create: (data: object) => api.post('/products', data),
  update: (id: number, data: object) => api.put(`/products/${id}`, data),
  delete: (id: number) => api.delete(`/products/${id}`),
  getIngredients: (id: number) => api.get(`/products/${id}/ingredients`),
  syncIngredients: (id: number, ingredients: Array<{ ingredient_id: number; quantity: number }>) =>
    api.put(`/products/${id}/ingredients`, { ingredients }),
  getCaseUnit: (id: number) => api.get(`/products/${id}/case-unit`),
  setCaseUnit: (id: number, data: { unit_product_id: number; units_per_case: number }) =>
    api.put(`/products/${id}/case-unit`, data),
  pendingCaseBreaks: () => api.get('/case-units/pending-breaks'),
  dismissBulkFlag: (id: number) => api.post(`/products/${id}/dismiss-bulk-flag`),
};

/** Production runs: a batch of a product made from ingredients (and raw materials kept as products). */
export const productionApi = {
  /** The product's recipe, and what each ingredient (recipe + `ingredient_ids`) has in stock at the warehouse. */
  plan: (params: { product_id: number; warehouse_id: number; ingredient_ids?: number[] }) => api.get('/production/plan', { params }),
  record: (data: object) => api.post('/production', data),
};

export const ingredientsApi = {
  list: (params?: object) => api.get('/ingredients', { params }),
  get: (id: number) => api.get(`/ingredients/${id}`),
  create: (data: object) => api.post('/ingredients', data),
  update: (id: number, data: object) => api.put(`/ingredients/${id}`, data),
  delete: (id: number) => api.delete(`/ingredients/${id}`),
  vendors: (id: number) => api.get(`/ingredients/${id}/vendors`),
  syncVendors: (id: number, vendors: Array<{ supplier_id: number; vendor_sku?: string; vendor_cost?: number }>) =>
    api.put(`/ingredients/${id}/vendors`, { vendors }),
  ordering: (id: number) => api.get(`/ingredients/${id}/ordering`),
  syncOrdering: (id: number, settings: Array<{ branch_id: number; recommended_quantity?: number; minimum_quantity?: number }>) =>
    api.put(`/ingredients/${id}/ordering`, { settings }),
  addStock: (id: number, data: { warehouse_id: number; quantity: number; reason?: string; delivery?: boolean; supplier_id?: number; invoice_number?: string }) =>
    api.post(`/ingredients/${id}/add-stock`, data),
  subtractStock: (id: number, data: { warehouse_id: number; quantity: number; reason: string }) =>
    api.post(`/ingredients/${id}/subtract-stock`, data),
  stockHistory: (id: number, params?: object) => api.get(`/ingredients/${id}/stock-history`, { params }),
};

export const salesApi = {
  list: (params?: object) => api.get('/sales', { params }),
  get: (id: number) => api.get(`/sales/${id}`),
  create: (data: object) => api.post('/sales', data),
  hold: (data: object) => api.post('/sales/hold', data),
  listHeld: (params?: object) => api.get('/sales/held', { params }),
  heldSales: () => api.get('/sales/held'),
  // The branch's next order number, shown on the till before the sale is rung up.
  nextOrderNumber: (params?: object) => api.get('/sales/next-order-number', { params }),
  deleteHeld: (id: number) => api.delete(`/sales/held/${id}`),
  updateHeldStatus: (id: number, status: string) => api.patch(`/sales/held/${id}/status`, { order_status: status }),
  receipt: (id: number) => api.get(`/sales/${id}/receipt`),
  cancel: (id: number, reason?: string) => api.patch(`/sales/${id}/cancel`, reason ? { reason } : {}),
  addItems: (id: number, data: object) => api.post(`/sales/${id}/add-items`, data),
  closeTab: (id: number, data: object) => api.post(`/sales/${id}/close-tab`, data),
};

export const tablesApi = {
  list: (params?: object) => api.get('/tables', { params }),
  create: (data: object) => api.post('/tables', data),
  update: (id: number, data: object) => api.put(`/tables/${id}`, data),
  remove: (id: number) => api.delete(`/tables/${id}`),
};

export const refundsApi = {
  list: (params?: object) => api.get('/refunds', { params }),
  get: (id: number) => api.get(`/refunds/${id}`),
  create: (data: object) => api.post('/refunds', data),
};

export const customersApi = {
  list: (params?: object) => api.get('/customers', { params }),
  get: (id: number) => api.get(`/customers/${id}`),
  create: (data: object) => api.post('/customers', data),
  update: (id: number, data: object) => api.put(`/customers/${id}`, data),
  delete: (id: number) => api.delete(`/customers/${id}`),
  history: (id: number, params?: object) => api.get(`/customers/${id}/purchase-history`, { params }),
};

// The loyalty programme — the till's lookups, a customer's points, the dashboard.
export const loyaltyApi = {
  // What the till shows for a customer on a sale of this total (base currency).
  // `card`: the loyalty card the till scanned, when redeeming needs it.
  checkout: (customerId: number, params: { total: number; branch_id?: number; card?: string }) => api.get(`/loyalty/customers/${customerId}/checkout`, { params }),
  // A new customer, joined to the programme; 409 with the existing one when their phone or email is already on file.
  register: (data: MemberDetails & { name: string; branch_id?: number }) => api.post('/loyalty/customers', data),
  // An existing customer joins; any details sent (date of birth, card…) are saved first.
  enrol: (customerId: number, data?: MemberDetails) => api.post(`/loyalty/customers/${customerId}/enrol`, data ?? {}),
  // The member holding a loyalty card (404 when no one does).
  card: (number: string) => api.get(`/loyalty/cards/${encodeURIComponent(number)}`),
  // A card number no one holds, for a card the store prints.
  newCard: () => api.get('/loyalty/cards/new'),
  profile: (customerId: number, params?: object) => api.get(`/loyalty/customers/${customerId}`, { params }),
  adjust: (customerId: number, data: { points: number; reason: string; request_key: string }) => api.post(`/loyalty/customers/${customerId}/adjust`, data),
  preview: (data: { amount: number; settings: Record<string, string> }) => api.post('/loyalty/preview', data),
  dashboard: (params?: object) => api.get('/loyalty/dashboard', { params }),
  activity: (params?: object) => api.get('/loyalty/activity', { params }),
  notifications: (params?: object) => api.get('/loyalty/notifications', { params }),
  retryNotification: (id: number) => api.post(`/loyalty/notifications/${id}/retry`),
};

export const suppliersApi = {
  list: (params?: object) => api.get('/suppliers', { params }),
  get: (id: number) => api.get(`/suppliers/${id}`),
  create: (data: object) => api.post('/suppliers', data),
  update: (id: number, data: object) => api.put(`/suppliers/${id}`, data),
  delete: (id: number) => api.delete(`/suppliers/${id}`),
};

export const purchaseOrdersApi = {
  list: (params?: object) => api.get('/purchase-orders', { params }),
  get: (id: number) => api.get(`/purchase-orders/${id}`),
  create: (data: object) => api.post('/purchase-orders', data),
  approve: (id: number) => api.post(`/purchase-orders/${id}/approve`),
  delete: (id: number) => api.delete(`/purchase-orders/${id}`),
  receive: (id: number, data: object) => api.post(`/purchase-orders/${id}/receive`, data),
};

export const inventoryApi = {
  stockLevels:     (params?: object)          => api.get('/inventory/stock-levels', { params }),
  adjust:          (data: object)             => api.post('/inventory/adjust', data),
  adjustments:     (params?: object)          => api.get('/inventory/adjustments', { params }),
  /** Issue Stock: { warehouse_id, issued_to, reason?, items: [{ product_id | ingredient_id, quantity }] } */
  issue:           (data: object)             => api.post('/inventory/issue', data),
  issueOptions:    ()                         => api.get('/inventory/issue-options'),
  createTransfer:  (data: object)             => api.post('/inventory/transfers', data),
  receiveTransfer: (id: number, data: object) => api.post(`/inventory/transfers/${id}/receive`, data),
  importStock:     (data: object)             => api.post('/inventory/import', data),
  importTemplate:  ()                         => api.get('/inventory/import-template', { responseType: 'blob' }),
};

export const expensesApi = {
  list: (params?: object) => api.get('/expenses', { params }),
  get: (id: number) => api.get(`/expenses/${id}`),
  create: (data: object) => api.post('/expenses', data),
  update: (id: number, data: object) => api.put(`/expenses/${id}`, data),
  delete: (id: number) => api.delete(`/expenses/${id}`),
  categories: () => api.get('/expense-categories'),
  /** Balance sheet money lines it can be paid from, and the leases the branch pays rent on. */
  paymentOptions: (params?: object) => api.get('/expenses/payment-options', { params }),
  pay: (id: number, data: object) => api.post(`/expenses/${id}/pay`, data),
  unpay: (id: number) => api.post(`/expenses/${id}/unpay`),
};

export const reportsApi = {
  dashboard: (params?: object) => api.get('/reports/dashboard', { params }),
  /** { from, to: yyyy-mm-dd, group: day|week|month, branch_id? } — the dashboard's Sales Trend. */
  salesTrend: (params: object) => api.get('/reports/sales-trend', { params }),
  sales: (params?: object) => api.get('/reports/sales', { params }),
  inventory: (params?: object) => api.get('/reports/inventory', { params }),
  // The stock reports, each { from, to: yyyy-mm-dd, branch_id?, warehouse_id? }
  /** …and category_id?, items? ('internal': only products marked Not for sale) — Inventory Transactions Movement. */
  stockMovement: (params: object) => api.get('/reports/stock-movement', { params }),
  /** …and supplier_id: the same, of one supplier's items. */
  supplierMovement: (params: object) => api.get('/reports/supplier-movement', { params }),
  /** Goods received from suppliers, by invoice. */
  grv: (params: object) => api.get('/reports/grv', { params }),
  ingredientMovement: (params: object) => api.get('/reports/ingredient-movement', { params }),
  production: (params: object) => api.get('/reports/production', { params }),
  /** …and items? ('products' | 'internal' | 'ingredients') — who took what (Issue Stock). */
  stockIssues: (params: object) => api.get('/reports/stock-issues', { params }),
  stockValuation: (params?: object) => api.get('/reports/stock-valuation', { params }),
  profitLoss: (params?: object) => api.get('/reports/profit-loss', { params }),
  cashierPerformance: (params?: object) => api.get('/reports/cashier-performance', { params }),
  categories: (params?: object) => api.get('/reports/categories', { params }),
  scales: (params?: object) => api.get('/reports/scales', { params }),
  branchComparison: (params?: object) => api.get('/reports/branch-comparison', { params }),
  salesByTable: (params?: object) => api.get('/reports/sales-by-table', { params }),
  salesByWaiter: (params?: object) => api.get('/reports/sales-by-waiter', { params }),
  payments: (params?: object) => api.get('/reports/payments', { params }),
  tenders: (params?: object) => api.get('/reports/tenders', { params }),
  dayComparison: (params?: object) => api.get('/reports/day-comparison', { params }),
  discountsVoids: (params?: object) => api.get('/reports/discounts-voids', { params }),
};

/** A product on the "Scan to rate us" page. */
export interface FeedbackProduct {
  id: number;
  name: string;
  image: string | null;
  price: number;
  per_kg: boolean;
  category: string | null;
}

/** What the rating page (/rate) shows — GET /feedback/page. */
export interface FeedbackPage {
  business: { name: string; logo: string | null; branch: string | null; address: string | null; phone: string | null };
  heading: string;
  intro: string | null;
  accent: string;
  tags: string[];
  currency_symbol: string;
  /** The shop's own photos (links), the first behind the heading. */
  photos: string[];
  products: FeedbackProduct[];
  /** The receipt the link came from, when it names one. */
  receipt: { date: string; rated: boolean } | null;
}

export interface FeedbackSubmission {
  ref?: string;
  t?: string;
  rating: number;
  tags?: string[];
  comment?: string;
  name?: string;
  phone?: string;
  products?: { id: number; rating: number }[];
}

/** "Scan to rate us": the public page's reads and posts, and Reports > Customer Feedback. */
export const feedbackApi = {
  page: (params: { ref?: string; t?: string }) => api.get('/feedback/page', { params }),
  submit: (data: FeedbackSubmission) => api.post('/feedback', data),
  /** { days?, rating?, page?, branch_id? } */
  list: (params?: object) => api.get('/feedback', { params }),
  remove: (id: number) => api.delete(`/feedback/${id}`),
  /** Settings > Customer Feedback: the page's photos ({ id, image: link }), saved as soon as they're added. */
  photos: () => api.get('/feedback/photos'),
  addPhoto: (image: string) => api.post('/feedback/photos', { image }, { timeout: 60000 }),
  orderPhotos: (ids: number[]) => api.post('/feedback/photos/order', { ids }),
  removePhoto: (id: number) => api.delete(`/feedback/photos/${id}`),
};

export const weighingScalesApi = {
  list: () => api.get('/weighing-scales'),
  create: (data: object) => api.post('/weighing-scales', data),
  update: (id: number, data: object) => api.put(`/weighing-scales/${id}`, data),
  delete: (id: number) => api.delete(`/weighing-scales/${id}`),
};

export const kitchenStationsApi = {
  list: () => api.get('/kitchen-stations'),
  create: (data: object) => api.post('/kitchen-stations', data),
  update: (id: number, data: object) => api.put(`/kitchen-stations/${id}`, data),
  delete: (id: number) => api.delete(`/kitchen-stations/${id}`),
};

export const usersApi = {
  waiters: () => api.get('/waiters'),
  list: (params?: object) => api.get('/users', { params }),
  get: (id: number) => api.get(`/users/${id}`),
  create: (data: object) => api.post('/users', data),
  update: (id: number, data: object) => api.put(`/users/${id}`, data),
  delete: (id: number) => api.delete(`/users/${id}`),
};

/** A loyalty member's details, as signing up sends them. */
export interface MemberDetails {
  phone?: string;
  email?: string;
  date_of_birth?: string;
  loyalty_card_number?: string;
  issue_card?: boolean;
  loyalty_emails?: boolean;
  loyalty_whatsapp?: boolean;
}

/** Settings > WhatsApp: the connection to Meta's WhatsApp Cloud API. */
export const whatsappApi = {
  status: () => api.get('/whatsapp/status'),
  submitTemplates: () => api.post('/whatsapp/templates'),
  test: (to: string, template: string) => api.post('/whatsapp/test', { to, template }),
  subscribe: () => api.post('/whatsapp/webhook/subscribe'),
};

export const settingsApi = {
  get: () => api.get('/settings'),
  // For the Settings page: what's saved now, never the service worker's offline copy.
  current: () => api.get('/settings/current'),
  zimraVat: () => api.get('/settings/zimra-vat'),
  // Send only the settings to change; the others stay as they are.
  update: (data: object) => api.post('/settings', data),
  // A short email sent with what's saved on Settings > Email.
  testEmail: (to: string) => api.post('/settings/test-email', { to }),
};

export const categoriesApi = {
  list: (params?: object) => api.get('/categories', { params }),
  create: (data: object) => api.post('/categories', data),
  update: (id: number, data: object) => api.put(`/categories/${id}`, data),
  delete: (id: number) => api.delete(`/categories/${id}`),
};

export const brandsApi = {
  list: () => api.get('/brands'),
  create: (data: object) => api.post('/brands', data),
  update: (id: number, data: object) => api.put(`/brands/${id}`, data),
  delete: (id: number) => api.delete(`/brands/${id}`),
};

export const unitsApi = {
  list: () => api.get('/units'),
  create: (data: object) => api.post('/units', data),
  update: (id: number, data: object) => api.put(`/units/${id}`, data),
  delete: (id: number) => api.delete(`/units/${id}`),
};

export const branchesApi = {
  list: () => api.get('/branches'),
  create: (data: object) => api.post('/branches', data),
  update: (id: number, data: object) => api.put(`/branches/${id}`, data),
  delete: (id: number) => api.delete(`/branches/${id}`),
};

export const departmentsApi = {
  list: () => api.get('/departments'),
  create: (data: object) => api.post('/departments', data),
  update: (id: number, data: object) => api.put(`/departments/${id}`, data),
  delete: (id: number) => api.delete(`/departments/${id}`),
};

export const auditLogsApi = {
  list: (params?: object) => api.get('/audit-logs', { params }),
};

export const currenciesApi = {
  list: () => api.get('/currencies'),           // public — active only
  all: () => api.get('/currencies/all'),         // protected — all
  create: (data: object) => api.post('/currencies', data),
  update: (id: number, data: object) => api.put(`/currencies/${id}`, data),
  delete: (id: number) => api.delete(`/currencies/${id}`),
};

export const warehousesApi = {
  list: (params?: object) => api.get('/warehouses', { params }),
};

export const taxRatesApi = {
  list: () => api.get('/tax-rates'),
};

export const registersApi = {
  list: (params?: object) => api.get('/registers', { params }),
  // Names only, for a till to pick itself — readable without manage_settings.
  tills: (params?: object) => api.get('/tills', { params }),
  get: (id: number) => api.get(`/registers/${id}`),
  create: (data: object) => api.post('/registers', data),
  update: (id: number, data: object) => api.put(`/registers/${id}`, data),
  delete: (id: number) => api.delete(`/registers/${id}`),
};

// ZIMRA fiscalisation — device registration/config live under manage_settings;
// sync is open to any authenticated session (see routes/api.php).
export const fiscalApi = {
  verifyTaxpayer: (registerId: number, data: object) => api.post(`/fiscal/registers/${registerId}/verify-taxpayer`, data),
  registerDevice: (registerId: number, data: object) => api.post(`/fiscal/registers/${registerId}/register-device`, data),
  refreshConfig: (fiscalDeviceId: number) => api.post(`/fiscal/devices/${fiscalDeviceId}/refresh-config`),
  renewCertificate: (fiscalDeviceId: number, data?: object) => api.post(`/fiscal/devices/${fiscalDeviceId}/renew-certificate`, data ?? {}),
  openDay: (fiscalDeviceId: number) => api.post(`/fiscal/devices/${fiscalDeviceId}/open-day`),
  closeDay: (fiscalDeviceId: number) => api.post(`/fiscal/devices/${fiscalDeviceId}/close-day`),
  status: (fiscalDeviceId: number) => api.get(`/fiscal/devices/${fiscalDeviceId}/status`),
  updateTaxMapping: (id: number, data: { local_tax_rate_id: number | null }) => api.patch(`/fiscal/tax-mappings/${id}`, data),
  sync: (branchId?: number, force = false) => api.post('/fiscal/sync', { ...(branchId ? { branch_id: branchId } : {}), ...(force ? { force: true } : {}) }),
};

// GoFiscal — the engine that fiscalises receipts for tills linked to its
// devices. The API key goes in once and never comes back (only its last 4).
export const goFiscalApi = {
  get: () => api.get('/fiscal/gofiscal'),
  update: (data: { api_key?: string; default_hs_code?: string | null }) => api.put('/fiscal/gofiscal', data, { timeout: 45000 }),
  devices: () => api.get('/fiscal/gofiscal/devices', { timeout: 45000 }),
  linkRegister: (registerId: number, deviceId: number | null) => api.put(`/fiscal/gofiscal/registers/${registerId}`, { device_id: deviceId }),
  status: (deviceId: number, refresh = false) => api.get(`/fiscal/gofiscal/devices/${deviceId}/status`, { params: refresh ? { refresh: 1 } : {}, timeout: 58000 }),
  openDay: (deviceId: number) => api.post(`/fiscal/gofiscal/devices/${deviceId}/open-day`, {}, { timeout: 58000 }),
  closeDay: (deviceId: number) => api.post(`/fiscal/gofiscal/devices/${deviceId}/close-day`, {}, { timeout: 58000 }),
  // The server waits up to 45 s on the engine, under Nginx's 60 s.
  submit: (receiptId: number) => api.post(`/fiscal/gofiscal/receipts/${receiptId}/submit`, {}, { timeout: 55000 }),
};

export const ecocashApi = {
  list:    (params?: object) => api.get('/ecocash', { params }),
  create:  (data: object)    => api.post('/ecocash', data),
  reverse: (id: number)      => api.post(`/ecocash/${id}/reverse`),
  summary: (params?: object) => api.get('/ecocash/summary', { params }),
  exportCsv: (params?: object) =>
    api.get('/ecocash', { params: { ...params, export: 'csv' }, responseType: 'blob' }),
};

export const cashflowApi = {
  list:    (params?: object)          => api.get('/cashflow', { params }),
  create:  (data: object)             => api.post('/cashflow', data),
  update:  (id: number, data: object) => api.put(`/cashflow/${id}`, data),
  delete:  (id: number)               => api.delete(`/cashflow/${id}`),
  exportCsv: (params?: object) =>
    api.get('/cashflow', { params: { ...params, export: 'csv' }, responseType: 'blob' }),
};

export const salariesApi = {
  list:     (params?: object)          => api.get('/salaries', { params }),
  create:   (data: object)             => api.post('/salaries', data),
  update:   (id: number, data: object) => api.put(`/salaries/${id}`, data),
  delete:   (id: number)               => api.delete(`/salaries/${id}`),
  markPaid: (id: number, data: object) => api.post(`/salaries/${id}/mark-paid`, data),
  exportCsv:(params?: object)          => api.get('/salaries', { params: { ...params, export: 'csv' }, responseType: 'blob' }),
};

export const rentalsApi = {
  list:       (params?: object)          => api.get('/rentals', { params }),
  create:     (data: object)             => api.post('/rentals', data),
  update:     (id: number, data: object) => api.put(`/rentals/${id}`, data),
  delete:     (id: number)               => api.delete(`/rentals/${id}`),
  addPayment: (id: number, data: object) => api.post(`/rentals/${id}/payments`, data),
  payments:   (id: number)               => api.get(`/rentals/${id}/payments`),
  exportCsv:  (params?: object)          => api.get('/rentals', { params: { ...params, export: 'csv' }, responseType: 'blob' }),
};

export const stockReconciliationApi = {
  reconcile: (params?: object) => api.get('/stock-reconciliation', { params }),
  exportCsv: (params?: object) => api.get('/stock-reconciliation', { params: { ...params, export: 'csv' }, responseType: 'blob' }),
};

// The balance sheet: the figures the system works out, the lines entered by
// hand (amounts in base currency), and dated copies kept as they were.
export const balanceSheetApi = {
  get: (params?: object) => api.get('/balance-sheet', { params }),
  addLine: (data: { section: string; name: string; amount: number; notes?: string | null; branch_id?: number | null }) => api.post('/balance-sheet/items', data),
  updateLine: (id: number, data: { section?: string; name?: string; amount?: number; notes?: string | null; branch_id?: number | null }) => api.put(`/balance-sheet/items/${id}`, data),
  removeLine: (id: number) => api.delete(`/balance-sheet/items/${id}`),
  snapshots: (params?: object) => api.get('/balance-sheet/snapshots', { params }),
  snapshot: (id: number) => api.get(`/balance-sheet/snapshots/${id}`),
  save: (data: { label?: string; branch_id?: number }) => api.post('/balance-sheet/snapshots', data),
  removeSnapshot: (id: number) => api.delete(`/balance-sheet/snapshots/${id}`),
};

// Currency exchanges: cash changed between a currency and USD (never a sale).
export const currencyExchangeApi = {
  list: (params?: object) => api.get('/currency-exchanges', { params }),
  // What a drawer should hold in each currency now (none: the caller's own).
  drawer: (cashierId?: number | null) => api.get('/currency-exchanges/drawer', { params: cashierId ? { cashier_id: cashierId } : {} }),
  cashiers: (params?: object) => api.get('/currency-exchanges/cashiers', { params }),
  create: (data: { from_currency: string; to_currency: string; from_amount: number; rate: number; cashier_id: number | null; branch_id?: number; notes?: string | null }) =>
    api.post('/currency-exchanges', data),
  void: (id: number, reason: string) => api.post(`/currency-exchanges/${id}/void`, { reason }),
};

export const financialReportApi = {
  summary:      (params?: object) => api.get('/reports/financial-summary', { params }),
  exportCsv:    (params?: object) =>
    api.get('/reports/financial-summary', { params: { ...params, export: 'csv' }, responseType: 'blob' }),
  dailyCsv:     (params?: object) =>
    api.get('/reports/daily/csv', { params, responseType: 'blob' }),
  monthlyCsv:   (params?: object) =>
    api.get('/reports/monthly/csv', { params, responseType: 'blob' }),
};

export const licenseApi = {
  status: () => api.get('/license/status'),
  activate: (key: string) => api.post('/license/activate', { key }),
  // Vendor server only (LICENSE_SERVER=true)
  list: () => api.get('/licenses'),
  issue: (data: { client_name: string; months?: number; notes?: string }) => api.post('/licenses', data),
  renew: (id: number, months = 1) => api.post(`/licenses/${id}/renew`, { months }),
  revoke: (id: number) => api.post(`/licenses/${id}/revoke`),
};
