<?php

use Illuminate\Support\Facades\Route;
use App\Http\Controllers\Api\AuthController;
use App\Http\Controllers\Api\UserController;
use App\Http\Controllers\Api\ProductController;
use App\Http\Controllers\Api\SaleController;
use App\Http\Controllers\Api\RefundController;
use App\Http\Controllers\Api\CustomerController;
use App\Http\Controllers\Api\SupplierController;
use App\Http\Controllers\Api\PurchaseOrderController;
use App\Http\Controllers\Api\InventoryController;
use App\Http\Controllers\Api\ExpenseController;
use App\Http\Controllers\Api\ReportController;
use App\Http\Controllers\Api\BalanceSheetController;
use App\Http\Controllers\Api\CurrencyController;
use App\Http\Controllers\Api\LaybyController;
use App\Http\Controllers\Api\QuotationController;
use App\Http\Controllers\Api\StockTransferController;
use App\Http\Controllers\Api\StocktakeController;
use App\Http\Controllers\Api\ProductBatchController;
use App\Http\Controllers\Api\CommissionController;
use App\Http\Controllers\Api\WebhookController;
use App\Http\Controllers\Api\RolePermissionController;
use App\Http\Controllers\Api\BackupController;
use App\Http\Controllers\Api\ScheduledReportController;
use App\Http\Controllers\Api\EcocashController;
use App\Http\Controllers\Api\CashflowController;
use App\Http\Controllers\Api\SalaryController;
use App\Http\Controllers\Api\RentalController;
use App\Http\Controllers\Api\StockReconciliationController;
use App\Http\Controllers\Api\ProductIngredientController;
use App\Http\Controllers\Api\IngredientController;
use App\Http\Controllers\Api\StockReportController;
use App\Http\Controllers\Api\ProductCaseUnitController;
use App\Http\Controllers\Api\LicenseController;
use App\Http\Controllers\Api\TableController;

// Public routes
Route::get('/currencies', [CurrencyController::class, 'index']); // public — needed for POS currency selector
// The actual time and the shop's time zone: tills time their own clocks against it (frontend lib/clock.ts).
Route::get('/time', fn () => response()
    ->json(['now_ms' => (int) floor(microtime(true) * 1000), 'timezone' => \App\Support\ShopTime::zone()])
    ->header('Cache-Control', 'no-store'));
// Which version this site runs — Core or Nexa (App\Support\Edition) — for the sign-in page's name and logo.
Route::get('/edition', fn () => response()
    ->json(['edition' => \App\Support\Edition::current(), 'name' => \App\Support\Edition::name()])
    ->header('Cache-Control', 'no-store'));

// "Scan to rate us" — the QR code on a receipt opens /rate, which reads and
// posts these. Public: it's the shop's customers, on their own phones.
Route::middleware('edition:feedback')->group(function () {
    Route::get('/feedback/page', [\App\Http\Controllers\Api\FeedbackController::class, 'page'])->middleware('throttle:60,1');
    Route::post('/feedback', [\App\Http\Controllers\Api\FeedbackController::class, 'store'])->middleware('throttle:10,1');
    Route::get('/feedback/photos/{photo}/image', [\App\Http\Controllers\Api\ImageController::class, 'feedbackPhoto']);
});

// Downloadable desktop shortcut that opens this Core POS site in the browser,
// one per kind of computer: .url for Windows, .webloc for Mac, .desktop for
// Linux. Offered from "Add Core to this device" (InstallAppDialog) where the
// browser can't install the site as an app itself. Routed under /api since
// the production nginx config only proxies /api (and /sanctum) to PHP-FPM —
// every other path falls through to the static SPA.
Route::get('/download/core-shortcut.{type}', function (string $type) {
    $url = url('/');
    // "Core POS" or "Nexa POS", as the site runs (App\Support\Edition).
    $name = \App\Support\Edition::name() . ' POS';
    [$content, $mime] = match ($type) {
        'url' => ["[InternetShortcut]\r\nURL={$url}\r\n", 'application/internet-shortcut'],
        'webloc' => [
            "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n"
            . "<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n"
            . "<plist version=\"1.0\">\n<dict>\n\t<key>URL</key>\n\t<string>" . e($url) . "</string>\n</dict>\n</plist>\n",
            'application/x-apple-plist',
        ],
        'desktop' => ["[Desktop Entry]\nVersion=1.0\nType=Link\nName={$name}\nURL={$url}\nIcon=web-browser\n", 'application/x-desktop'],
    };

    return response($content)
        ->header('Content-Type', $mime)
        ->header('Content-Disposition', "attachment; filename=\"{$name}.{$type}\"");
})->whereIn('type', ['url', 'webloc', 'desktop']);

// The Core POS Android app for handheld tills (the Flutter project in mobile/),
// offered from "Add Core to this device" on Android. A new release is built
// with `flutter build apk` and committed here — see mobile/README.md.
Route::get('/download/core-pos.apk', function () {
    $path = resource_path('downloads/core-pos.apk');
    abort_unless(is_file($path), 404, 'The Android app is not available on this server yet.');

    return response()->download($path, 'Core POS.apk', ['Content-Type' => 'application/vnd.android.package-archive']);
});

// Product/category pictures — public because <img> tags can't send the Bearer
// token; responses link here instead of inlining the picture (ServesImageByUrl).
Route::get('/products/{product}/image', [\App\Http\Controllers\Api\ImageController::class, 'product']);
Route::get('/categories/{category}/image', [\App\Http\Controllers\Api\ImageController::class, 'category']);

// KDS — public so kitchen/queue screens don't need to log in
Route::get('/kds/orders', [\App\Http\Controllers\Api\KdsController::class, 'orders']);
Route::patch('/kds/orders/{sale}/status', [\App\Http\Controllers\Api\KdsController::class, 'updateStatus']);
Route::get('/network-info', [\App\Http\Controllers\Api\KdsController::class, 'networkInfo']);

// Protected routes
Route::post('/auth/login', [AuthController::class, 'login'])->middleware('throttle:5,1');

// License check-in — clients call this on the vendor's server (LICENSE_SERVER=true). Public but throttled; answers are signed.
Route::post('/license/check', [LicenseController::class, 'check'])->middleware('throttle:30,1');

// WhatsApp's webhook: Meta checks the address (GET) and sends message reports
// and customers' replies (POST, signed with the app secret — see WhatsAppController).
Route::get('/whatsapp/webhook', [\App\Http\Controllers\Api\WhatsAppController::class, 'verify'])->middleware('throttle:30,1');
Route::post('/whatsapp/webhook', [\App\Http\Controllers\Api\WhatsAppController::class, 'receive'])->middleware('throttle:600,1');

// Protected routes
Route::middleware(['auth:sanctum', 'license'])->group(function () {
    // License — status is visible to everyone signed in; changing it is admin-only.
    Route::get('/license/status', [LicenseController::class, 'status']);
    Route::middleware('permission:manage_settings')->group(function () {
        Route::post('/license/activate', [LicenseController::class, 'activate']);
        Route::get('/licenses', [LicenseController::class, 'index']);
        Route::post('/licenses', [LicenseController::class, 'store']);
        Route::post('/licenses/{license}/renew', [LicenseController::class, 'renew']);
        Route::post('/licenses/{license}/revoke', [LicenseController::class, 'revoke']);
    });

    // Auth
    Route::post('/auth/logout', [AuthController::class, 'logout']);
    Route::get('/auth/me', [AuthController::class, 'me']);
    Route::put('/auth/profile', [AuthController::class, 'updateProfile']);

    // Users
    Route::middleware('permission:manage_users')->group(function () {
        Route::apiResource('users', UserController::class);
        Route::apiResource('departments', \App\Http\Controllers\Api\DepartmentController::class);
    });

    // Products
    Route::get('/products/search', [ProductController::class, 'search']);
    Route::middleware('edition:ingredients')->group(function () {
        Route::get('/products/{product}/ingredients', [ProductIngredientController::class, 'index']);
        Route::put('/products/{product}/ingredients', [ProductIngredientController::class, 'sync']);
    });
    Route::middleware('edition:production')->group(function () {
        Route::get('/products/{product}/case-unit', [ProductCaseUnitController::class, 'show']);
        Route::put('/products/{product}/case-unit', [ProductCaseUnitController::class, 'set']);
        Route::get('/case-units/pending-breaks', [ProductCaseUnitController::class, 'pendingBreaks']);
        Route::post('/products/{product}/dismiss-bulk-flag', [ProductCaseUnitController::class, 'dismiss']);
    });
    Route::apiResource('products', ProductController::class);

    // Ingredients — raw materials consumed by recipes, a separate entity from Products
    Route::middleware('edition:ingredients')->group(function () {
        Route::get('/ingredients/{ingredient}/vendors', [IngredientController::class, 'vendors']);
        Route::put('/ingredients/{ingredient}/vendors', [IngredientController::class, 'syncVendors']);
        Route::get('/ingredients/{ingredient}/ordering', [IngredientController::class, 'ordering']);
        Route::put('/ingredients/{ingredient}/ordering', [IngredientController::class, 'syncOrdering']);
        Route::post('/ingredients/{ingredient}/add-stock', [IngredientController::class, 'addStock']);
        Route::post('/ingredients/{ingredient}/subtract-stock', [IngredientController::class, 'subtractStock']);
        Route::get('/ingredients/{ingredient}/stock-history', [IngredientController::class, 'stockHistory']);
        Route::apiResource('ingredients', IngredientController::class);
    });

    // Sales
    Route::get('/sales/held', [SaleController::class, 'heldSales']);
    Route::get('/sales/next-order-number', [SaleController::class, 'nextOrderNumber']);
    Route::post('/sales/hold', [SaleController::class, 'hold']);
    Route::delete('/sales/held/{id}', [SaleController::class, 'deleteHeld']);
    Route::patch('/sales/held/{id}/status', [SaleController::class, 'updateHeldStatus']);
    Route::get('/sales/{sale}/receipt', [SaleController::class, 'receipt']);
    Route::patch('/sales/{sale}/cancel', [SaleController::class, 'cancel']);
    Route::post('/sales/{sale}/add-items', [SaleController::class, 'addToTab']);
    Route::post('/sales/{sale}/close-tab', [SaleController::class, 'closeTab']);
    Route::apiResource('sales', SaleController::class)->only(['index', 'store', 'show']);

    // Restaurant tables — tile grid + open tabs
    Route::get('/tables', [TableController::class, 'index']);
    // Waiter picker on the POS — readable by anyone who takes orders (see UserController::waiters).
    Route::get('/waiters', [UserController::class, 'waiters']);
    Route::middleware('permission:manage_tables')->group(function () {
        Route::post('/tables', [TableController::class, 'store']);
        Route::put('/tables/{table}', [TableController::class, 'update']);
        Route::delete('/tables/{table}', [TableController::class, 'destroy']);
    });

    // Refunds
    Route::middleware('permission:process_refunds')->group(function () {
        Route::apiResource('refunds', RefundController::class)->only(['store']);
    });
    Route::apiResource('refunds', RefundController::class)->only(['index', 'show']);

    // Customers
    Route::get('/customers/{customer}/purchase-history', [CustomerController::class, 'purchaseHistory']);
    Route::apiResource('customers', CustomerController::class);

    // Loyalty — each action checks its own permission (LoyaltyController):
    // the till's (create_sales / manage_customers), history (view_customers /
    // view_loyalty), adjustments (adjust_loyalty), dashboard (view_loyalty).
    Route::prefix('loyalty')->middleware('edition:loyalty')->controller(\App\Http\Controllers\Api\LoyaltyController::class)->group(function () {
        Route::post('/customers', 'register');
        Route::get('/customers/{customer}', 'show');
        Route::get('/customers/{customer}/checkout', 'checkout');
        Route::post('/customers/{customer}/enrol', 'enrol');
        Route::post('/customers/{customer}/adjust', 'adjust');
        Route::get('/cards/new', 'newCard');
        Route::get('/cards/{number}', 'card');
        Route::get('/dashboard', 'dashboard');
        Route::get('/activity', 'activity');
        Route::get('/notifications', 'notifications');
        Route::post('/notifications/{notification}/retry', 'retry');
        Route::post('/preview', 'preview')->middleware('permission:manage_settings');
    });

    // Suppliers
    Route::middleware('edition:purchases')->group(function () {
        Route::apiResource('suppliers', SupplierController::class);

        // Purchase Orders
        Route::post('/purchase-orders/{purchaseOrder}/approve', [PurchaseOrderController::class, 'approve']);
        Route::post('/purchase-orders/{purchaseOrder}/receive', [PurchaseOrderController::class, 'receive']);
        Route::apiResource('purchase-orders', PurchaseOrderController::class)->except(['update', 'destroy']);
        Route::delete('/purchase-orders/{purchaseOrder}', [PurchaseOrderController::class, 'destroy'])->middleware('permission:manage_purchase_orders');
    });

    // Production runs: ingredients / raw materials in, finished goods out (ProductionController)
    Route::middleware('edition:production')->group(function () {
        Route::get('/production/plan', [\App\Http\Controllers\Api\ProductionController::class, 'plan'])->middleware('permission:view_inventory');
        Route::post('/production', [\App\Http\Controllers\Api\ProductionController::class, 'store'])->middleware('permission:manage_inventory');
    });

    // Inventory
    Route::get('/inventory/stock-levels', [InventoryController::class, 'stockLevels']);
    Route::post('/inventory/adjust', [InventoryController::class, 'adjust']);
    Route::get('/inventory/adjustments', [InventoryController::class, 'adjustments']);
    Route::middleware('edition:stock_issues')->group(function () {
        Route::get('/inventory/issue-options', [\App\Http\Controllers\Api\StockIssueController::class, 'options'])->middleware('permission:view_inventory');
        Route::post('/inventory/issue', [\App\Http\Controllers\Api\StockIssueController::class, 'store'])->middleware('permission:manage_inventory');
    });
    Route::middleware('edition:transfers')->group(function () {
        Route::get('/inventory/transfers', [InventoryController::class, 'transferIndex']);
        Route::post('/inventory/transfers', [InventoryController::class, 'createTransfer']);
        Route::post('/inventory/transfers/{stockTransfer}/receive', [InventoryController::class, 'receiveTransfer']);
    });
    Route::post('/inventory/import', [InventoryController::class, 'importStock']);
    Route::get('/inventory/import-template', [InventoryController::class, 'importTemplate']);

    // Expenses — matches /expenses frontend route's view_expenses gate
    Route::middleware('permission:view_expenses')->group(function () {
        Route::get('/expense-categories', [ExpenseController::class, 'categories']);
        Route::get('/expenses/payment-options', [ExpenseController::class, 'paymentOptions']);
        Route::post('/expenses/{expense}/pay', [ExpenseController::class, 'pay']);
        Route::post('/expenses/{expense}/unpay', [ExpenseController::class, 'unpay']);
        Route::apiResource('expenses', ExpenseController::class)->except(['show']);
    });

    // Reports & Dashboard — dashboard uses its own permission (matches the "/" frontend
    // route's view_dashboard gate; storekeeper has view_dashboard but not view_reports,
    // so it must stay separate or their dashboard breaks). Everything else under
    // view_reports, matching every other /reports/* frontend route's gate.
    Route::middleware('permission:view_dashboard')->group(function () {
        Route::get('/reports/dashboard', [ReportController::class, 'dashboard']);
        Route::get('/reports/sales-trend', [ReportController::class, 'salesTrend']);
    });
    Route::middleware('permission:view_reports')->group(function () {
        // Nexa's reports: Sales, Payments, Daily Summary, Inventory (and Stock Levels' valuation).
        Route::get('/reports/sales', [ReportController::class, 'salesReport']);
        Route::get('/reports/inventory', [ReportController::class, 'inventoryReport']);
        Route::get('/reports/stock-valuation', [ReportController::class, 'stockValuation']);
        Route::get('/reports/payments', [ReportController::class, 'paymentsReport']);
        Route::get('/reports/daily', [ReportController::class, 'dailyReport']);
        Route::get('/reports/daily/pdf', [ReportController::class, 'dailyPdf']);

        // Reports > Customer Feedback: what customers said on the "Scan to rate us" page.
        Route::middleware('edition:feedback')->group(function () {
            Route::get('/feedback', [\App\Http\Controllers\Api\FeedbackController::class, 'index']);
            Route::delete('/feedback/{feedback}', [\App\Http\Controllers\Api\FeedbackController::class, 'destroy'])->middleware('permission:manage_settings');
        });
        Route::get('/reports/scales', [ReportController::class, 'scalesReport'])->middleware('edition:scales');

        // Core's own reports.
        Route::middleware('edition:advanced_reports')->group(function () {
            Route::get('/reports/stock-movement', [StockReportController::class, 'movement']);
            Route::get('/reports/supplier-movement', [StockReportController::class, 'supplierMovement']);
            Route::get('/reports/grv', [StockReportController::class, 'grv']);
            Route::get('/reports/ingredient-movement', [StockReportController::class, 'ingredients']);
            Route::get('/reports/production', [StockReportController::class, 'production']);
            Route::get('/reports/stock-issues', [StockReportController::class, 'issues']);
            Route::get('/reports/profit-loss', [ReportController::class, 'profitLoss']);
            Route::get('/reports/cashier-performance', [ReportController::class, 'cashierPerformance']);
            Route::get('/reports/sales-by-table', [ReportController::class, 'salesByTable']);
            Route::get('/reports/sales-by-waiter', [ReportController::class, 'salesByWaiter']);
            Route::get('/reports/day-comparison', [ReportController::class, 'dayComparison']);
            Route::get('/reports/tenders', [ReportController::class, 'tenderReport']);
            Route::get('/reports/discounts-voids', [ReportController::class, 'discountsVoids']);
            Route::get('/reports/categories', [ReportController::class, 'categoryReport']);
            Route::get('/reports/monthly', [ReportController::class, 'monthlyReport']);
            Route::get('/reports/stock-variances', [ReportController::class, 'stockVariances']);
            Route::get('/reports/monthly/pdf', [ReportController::class, 'monthlyPdf']);
        });
    });

    // Branch comparison — admin-only, deliberately spans every branch so an
    // admin can see at a glance which branch is doing well.
    Route::middleware(['role:admin', 'edition:branches'])->group(function () {
        Route::get('/reports/branch-comparison', [ReportController::class, 'branchComparison']);
    });

    // Shift End (Cashup)
    Route::get('/shift-end/summary', [\App\Http\Controllers\Api\ShiftEndController::class, 'summary']);
    Route::get('/shift-end', [\App\Http\Controllers\Api\ShiftEndController::class, 'index']);
    // A manager's password, typed on a cashier's till, opens that cashier's cash-up (a few tries a minute).
    Route::post('/shift-end/open', [\App\Http\Controllers\Api\ShiftEndController::class, 'open'])->middleware('throttle:6,1');
    Route::post('/shift-end', [\App\Http\Controllers\Api\ShiftEndController::class, 'store']);
    Route::patch('/shift-end/{shiftEnd}/approve', [\App\Http\Controllers\Api\ShiftEndController::class, 'approve']);
    Route::patch('/shift-end/{shiftEnd}/reject', [\App\Http\Controllers\Api\ShiftEndController::class, 'reject']);
    // An approved/rejected cash-up back to pending, with a reason (approve_cash_ups, checked in the controller).
    Route::patch('/shift-end/{shiftEnd}/reopen', [\App\Http\Controllers\Api\ShiftEndController::class, 'reopen']);

    // Currency exchanges — cash changed between a currency and USD; never a sale.
    Route::middleware(['permission:convert_currency', 'edition:currency_exchange'])->group(function () {
        Route::get('/currency-exchanges', [\App\Http\Controllers\Api\CurrencyExchangeController::class, 'index']);
        Route::get('/currency-exchanges/drawer', [\App\Http\Controllers\Api\CurrencyExchangeController::class, 'drawer']);
        Route::get('/currency-exchanges/cashiers', [\App\Http\Controllers\Api\CurrencyExchangeController::class, 'cashiers']);
        Route::post('/currency-exchanges', [\App\Http\Controllers\Api\CurrencyExchangeController::class, 'store']);
        Route::post('/currency-exchanges/{exchange}/void', [\App\Http\Controllers\Api\CurrencyExchangeController::class, 'void']);
    });
    Route::get('/shift-end/{shiftEnd}', [\App\Http\Controllers\Api\ShiftEndController::class, 'show']);
    Route::put('/shift-end/{shiftEnd}', [\App\Http\Controllers\Api\ShiftEndController::class, 'update']);
    Route::delete('/shift-end/{shiftEnd}', [\App\Http\Controllers\Api\ShiftEndController::class, 'destroy']);

    // End of Day — matches /day-end frontend route's manage_day_end gate
    Route::middleware('permission:manage_day_end')->group(function () {
        Route::get('/end-of-day/summary', [\App\Http\Controllers\Api\EndOfDayController::class, 'summary']);
        // Every sale, item, refund and expense behind the day's figures — for the PDF and Excel downloads.
        Route::get('/end-of-day/report', [\App\Http\Controllers\Api\EndOfDayController::class, 'report']);
        Route::get('/end-of-day', [\App\Http\Controllers\Api\EndOfDayController::class, 'index']);
        Route::post('/end-of-day', [\App\Http\Controllers\Api\EndOfDayController::class, 'store']);
    });

    // Branches — matches /branches frontend route's manage_settings gate
    // Nexa is one shop: its branch list stays readable (filters, staff, tills), adding to it doesn't.
    Route::middleware('permission:manage_settings')->group(function () {
        Route::apiResource('branches', \App\Http\Controllers\Api\BranchController::class)->only(['index', 'show']);
        Route::apiResource('branches', \App\Http\Controllers\Api\BranchController::class)->only(['store', 'update', 'destroy'])
            ->middleware('edition:branches');
    });

    // Categories, Brands, Units, etc.
    Route::apiResource('categories', \App\Http\Controllers\Api\CategoryController::class);
    Route::apiResource('brands', \App\Http\Controllers\Api\BrandController::class);
    Route::apiResource('units', \App\Http\Controllers\Api\UnitController::class);
    Route::apiResource('warehouses', \App\Http\Controllers\Api\WarehouseController::class);
    Route::apiResource('weighing-scales', \App\Http\Controllers\Api\WeighingScaleController::class);
    // Every till routes kitchen tickets by these; Hardware (manage_settings) edits them.
    Route::get('/kitchen-stations', [\App\Http\Controllers\Api\KitchenStationController::class, 'index']);
    Route::middleware('permission:manage_settings')->group(function () {
        Route::apiResource('kitchen-stations', \App\Http\Controllers\Api\KitchenStationController::class)->except(['index', 'show']);
    });
    Route::get('/tax-rates', [\App\Http\Controllers\Api\TaxRateController::class, 'index']);

    // ZIMRA fiscalisation — retry-sync stays open to any authenticated session
    // (it's called automatically by the frontend's offline-sync poll and only
    // resubmits receipts that were already built and signed); every device
    // registration/config action is manage_settings-gated.
    Route::post('/fiscal/sync', [\App\Http\Controllers\Api\FiscalController::class, 'sync']);
    Route::get('/tills', [\App\Http\Controllers\Api\RegisterController::class, 'tills']);
    // The till finishing a GoFiscal receipt before printing it (idempotent — the engine dedups by invoice number).
    Route::post('/fiscal/gofiscal/receipts/{goFiscalReceipt}/submit', [\App\Http\Controllers\Api\GoFiscalController::class, 'submit']);
    Route::middleware('permission:manage_settings')->group(function () {
        Route::get('/fiscal/gofiscal', [\App\Http\Controllers\Api\GoFiscalController::class, 'show']);
        Route::put('/fiscal/gofiscal', [\App\Http\Controllers\Api\GoFiscalController::class, 'update']);
        Route::get('/fiscal/gofiscal/devices', [\App\Http\Controllers\Api\GoFiscalController::class, 'devices']);
        Route::get('/fiscal/gofiscal/devices/{device}/status', [\App\Http\Controllers\Api\GoFiscalController::class, 'status'])->whereNumber('device');
        Route::post('/fiscal/gofiscal/devices/{device}/open-day', [\App\Http\Controllers\Api\GoFiscalController::class, 'openDay'])->whereNumber('device');
        Route::post('/fiscal/gofiscal/devices/{device}/close-day', [\App\Http\Controllers\Api\GoFiscalController::class, 'closeDay'])->whereNumber('device');
        Route::put('/fiscal/gofiscal/registers/{register}', [\App\Http\Controllers\Api\GoFiscalController::class, 'linkRegister']);
        Route::apiResource('registers', \App\Http\Controllers\Api\RegisterController::class);
        Route::post('/fiscal/registers/{register}/verify-taxpayer', [\App\Http\Controllers\Api\FiscalController::class, 'verifyTaxpayer']);
        Route::post('/fiscal/registers/{register}/register-device', [\App\Http\Controllers\Api\FiscalController::class, 'registerDevice']);
        Route::post('/fiscal/devices/{fiscalDevice}/refresh-config', [\App\Http\Controllers\Api\FiscalController::class, 'refreshConfig']);
        Route::post('/fiscal/devices/{fiscalDevice}/renew-certificate', [\App\Http\Controllers\Api\FiscalController::class, 'renewCertificate']);
        Route::post('/fiscal/devices/{fiscalDevice}/open-day', [\App\Http\Controllers\Api\FiscalController::class, 'openDay']);
        Route::post('/fiscal/devices/{fiscalDevice}/close-day', [\App\Http\Controllers\Api\FiscalController::class, 'closeDay']);
        Route::get('/fiscal/devices/{fiscalDevice}/status', [\App\Http\Controllers\Api\FiscalController::class, 'status']);
        Route::patch('/fiscal/tax-mappings/{fiscalTaxMapping}', [\App\Http\Controllers\Api\FiscalController::class, 'updateTaxMapping']);
    });

    // QZ Tray — silent printing from the browser on a till (see App\Support\QzTraySigning).
    Route::get('/qz-tray/certificate', [\App\Http\Controllers\Api\QzTrayController::class, 'certificate']);
    Route::get('/qz-tray/override-certificate', [\App\Http\Controllers\Api\QzTrayController::class, 'trustCertificate']);
    Route::post('/qz-tray/sign', [\App\Http\Controllers\Api\QzTrayController::class, 'sign'])->middleware('throttle:600,1');

    // Settings — saving matches the /settings frontend route's manage_settings gate.
    // Reading is open to everyone signed in (non-managers get only the
    // non-secret keys — see SettingController::PUBLIC_KEYS); saving isn't.
    Route::get('/settings', [\App\Http\Controllers\Api\SettingController::class, 'index']);
    Route::middleware('permission:manage_settings')->group(function () {
        // The same as GET /settings, for the Settings page: the service worker
        // keeps a copy of /settings for a till that's offline, and hands that
        // back when the line is slow — the page must show what's saved now.
        Route::get('/settings/current', [\App\Http\Controllers\Api\SettingController::class, 'index']);
        Route::get('/settings/zimra-vat', [\App\Http\Controllers\Api\SettingController::class, 'zimraVat']);
        Route::post('/settings', [\App\Http\Controllers\Api\SettingController::class, 'update']);
        Route::post('/settings/test-email', [\App\Http\Controllers\Api\SettingController::class, 'testEmail'])->middleware(['throttle:10,1', 'edition:email']);
        // Settings > Customer Feedback: the shop's photos on the rating page.
        Route::middleware('edition:feedback')->group(function () {
            Route::get('/feedback/photos', [\App\Http\Controllers\Api\FeedbackController::class, 'photos']);
            Route::post('/feedback/photos', [\App\Http\Controllers\Api\FeedbackController::class, 'addPhoto']);
            Route::post('/feedback/photos/order', [\App\Http\Controllers\Api\FeedbackController::class, 'orderPhotos']);
            Route::delete('/feedback/photos/{photo}', [\App\Http\Controllers\Api\FeedbackController::class, 'removePhoto']);
        });
        // Settings > WhatsApp
        Route::middleware('edition:whatsapp')->group(function () {
            Route::get('/whatsapp/status', [\App\Http\Controllers\Api\WhatsAppController::class, 'status']);
            Route::post('/whatsapp/templates', [\App\Http\Controllers\Api\WhatsAppController::class, 'submitTemplates'])->middleware('throttle:10,1');
            Route::post('/whatsapp/test', [\App\Http\Controllers\Api\WhatsAppController::class, 'test'])->middleware('throttle:10,1');
            Route::post('/whatsapp/webhook/subscribe', [\App\Http\Controllers\Api\WhatsAppController::class, 'subscribe'])->middleware('throttle:10,1');
        });
    });

    // Audit log — matches /audit-logs frontend route's manage_settings gate
    Route::middleware(['permission:manage_settings', 'edition:audit_log'])->group(function () {
        Route::get('/audit-logs', [\App\Http\Controllers\Api\AuditLogController::class, 'index']);
        Route::get('/audit-logs/users', [\App\Http\Controllers\Api\AuditLogController::class, 'filterUsers']);
        Route::get('/audit-logs/types', [\App\Http\Controllers\Api\AuditLogController::class, 'filterTypes']);
        Route::get('/audit-logs/pdf', [\App\Http\Controllers\Api\AuditLogController::class, 'exportPdf']);
    });

    // Currencies — read stays open (needed broadly, e.g. POS currency selector);
    // mutations match /currencies frontend route's manage_settings gate
    Route::get('/currencies/all', [CurrencyController::class, 'all']);
    Route::middleware('permission:manage_settings')->group(function () {
        Route::post('/currencies', [CurrencyController::class, 'store']);
        Route::put('/currencies/{currency}', [CurrencyController::class, 'update']);
        Route::delete('/currencies/{currency}', [CurrencyController::class, 'destroy']);
    });

    // Notifications
    Route::get('/notifications', fn() => response()->json(auth()->user()->notifications()->paginate(20)));
    Route::post('/notifications/mark-all-read', fn() => auth()->user()->unreadNotifications()->update(['read_at' => now()]));

    // Laybys
    Route::middleware('edition:layby')->group(function () {
        Route::post('/laybys/{layby}/payment', [LaybyController::class, 'addPayment']);
        Route::post('/laybys/{layby}/cancel', [LaybyController::class, 'cancel']);
        Route::apiResource('laybys', LaybyController::class)->only(['index','store','show']);
    });

    // Quotations
    Route::apiResource('quotations', QuotationController::class)->only(['index','store','show','update','destroy'])
        ->middleware('edition:quotations');

    // Stock Transfers
    Route::middleware('edition:transfers')->group(function () {
        Route::post('/stock-transfers/{stockTransfer}/dispatch', [StockTransferController::class, 'dispatch']);
        Route::post('/stock-transfers/{stockTransfer}/receive', [StockTransferController::class, 'receive']);
        Route::post('/stock-transfers/{stockTransfer}/cancel', [StockTransferController::class, 'cancel']);
        Route::get('/stock-transfers/available', [StockTransferController::class, 'available']);
        Route::apiResource('stock-transfers', StockTransferController::class)->only(['index','store','show']);
    });

    // Stocktakes — matches /stocktake frontend route's manage_stocktake gate
    Route::middleware(['permission:manage_stocktake', 'edition:stocktake'])->group(function () {
        Route::post('/stocktakes/{stocktake}/complete', [StocktakeController::class, 'complete']);
        Route::apiResource('stocktakes', StocktakeController::class)->only(['index','store','show','update']);
    });

    // Product Batches / Expiry tracking
    Route::apiResource('product-batches', ProductBatchController::class);

    // Commissions — matches /commissions frontend route's view_reports gate
    Route::middleware(['permission:view_reports', 'edition:finance'])->group(function () {
        Route::get('/commissions/report', [CommissionController::class, 'report']);
        Route::post('/commissions/mark-paid', [CommissionController::class, 'markPaid']);
        Route::get('/commissions', [CommissionController::class, 'index']);
    });

    // Webhooks — matches /webhooks frontend route's manage_settings gate
    Route::middleware(['permission:manage_settings', 'edition:webhooks'])->group(function () {
        Route::post('/webhooks/{webhook}/test', [WebhookController::class, 'test']);
        Route::apiResource('webhooks', WebhookController::class);
    });

    // Role & Permissions — matches /roles-permissions frontend route's manage_settings
    // gate. This previously had NO gate at all: any authenticated user (e.g. a cashier)
    // could grant any role — including their own — arbitrary permissions via
    // PUT /roles/{role}. That's a live privilege-escalation hole, not just a UX gap.
    Route::middleware(['permission:manage_settings', 'edition:roles'])->group(function () {
        Route::get('/roles', [RolePermissionController::class, 'index']);
        Route::put('/roles/{role}', [RolePermissionController::class, 'updateRole']);
    });

    // Backup — matches /backups frontend route's manage_settings gate
    Route::middleware(['permission:manage_settings', 'edition:backups'])->group(function () {
        Route::get('/backups', [BackupController::class, 'index']);
        Route::post('/backups', [BackupController::class, 'create']);
        Route::get('/backups/{file}/download', [BackupController::class, 'download']);
    });

    // Scheduled Reports — no frontend consumer yet; gated the same as other
    // backend-admin config resources so it isn't left open by default.
    Route::middleware(['permission:manage_settings', 'edition:email'])->group(function () {
        Route::apiResource('scheduled-reports', ScheduledReportController::class);
    });

    // Low-stock alerts
    Route::middleware('permission:view_reports')->group(function () {
        Route::get('/reports/low-stock', [ReportController::class, 'lowStock']);
        Route::get('/reports/daily/csv', [ReportController::class, 'dailyCsv']);
        Route::get('/reports/vat', [ReportController::class, 'vatReport'])->middleware('edition:advanced_reports');
        Route::get('/reports/monthly/csv', [ReportController::class, 'monthlyCsv'])->middleware('edition:advanced_reports');
        Route::get('/reports/branch-consolidation', [ReportController::class, 'branchConsolidation'])->middleware('edition:branches');
    });

    // Financial summary — matches /financial-report frontend route's
    // view_financial_reports gate (kept separate from view_reports so a role
    // can see general reports without seeing financials, or vice versa).
    Route::middleware(['permission:view_financial_reports', 'edition:finance'])->group(function () {
        Route::get('/reports/financial-summary', [ReportController::class, 'financialSummary']);

        // Balance sheet — viewing matches the /balance-sheet frontend route's
        // view_financial_reports gate; entering lines and saving or deleting
        // copies also needs manage_balance_sheet (accountants and admins).
        Route::get('/balance-sheet', [BalanceSheetController::class, 'show']);
        Route::get('/balance-sheet/snapshots', [BalanceSheetController::class, 'snapshots']);
        Route::get('/balance-sheet/snapshots/{snapshot}', [BalanceSheetController::class, 'snapshot']);
        Route::middleware('permission:manage_balance_sheet')->group(function () {
            Route::post('/balance-sheet/items', [BalanceSheetController::class, 'storeItem']);
            Route::put('/balance-sheet/items/{item}', [BalanceSheetController::class, 'updateItem']);
            Route::delete('/balance-sheet/items/{item}', [BalanceSheetController::class, 'destroyItem']);
            Route::post('/balance-sheet/snapshots', [BalanceSheetController::class, 'storeSnapshot']);
            Route::delete('/balance-sheet/snapshots/{snapshot}', [BalanceSheetController::class, 'destroySnapshot']);
        });
    });

    // EcoCash agent banking — matches /ecocash frontend route's view_reports gate
    Route::middleware(['permission:view_reports', 'edition:ecocash'])->group(function () {
        Route::get('/ecocash/summary', [EcocashController::class, 'summary']);
        Route::post('/ecocash/{ecocashTransaction}/reverse', [EcocashController::class, 'reverse']);
        Route::apiResource('ecocash', EcocashController::class)->only(['index', 'store']);
    });

    // Cashflow, Salaries, Rentals — all match their frontend routes' view_reports gate
    Route::middleware(['permission:view_reports', 'edition:finance'])->group(function () {
        // {cashflowEntry}, the controller's parameter: as {cashflow} nothing was found, and editing or deleting an entry quietly did nothing.
        Route::apiResource('cashflow', CashflowController::class)->only(['index', 'store', 'update', 'destroy'])->parameters(['cashflow' => 'cashflowEntry']);

        Route::post('/salaries/{salary}/mark-paid', [SalaryController::class, 'markPaid']);
        Route::apiResource('salaries', SalaryController::class)->only(['index', 'store', 'update', 'destroy']);

        Route::get('/rentals/{rental}/payments', [RentalController::class, 'payments']);
        Route::post('/rentals/{rental}/payments', [RentalController::class, 'addPayment']);
        Route::apiResource('rentals', RentalController::class);
    });

    // Stock Reconciliation
    Route::get('/stock-reconciliation', [StockReconciliationController::class, 'reconcile'])->middleware('edition:stocktake');

    // PIN auth
    Route::post('/auth/pin-login', [AuthController::class, 'pinLogin'])->middleware('throttle:5,1');
    Route::put('/auth/set-pin', [AuthController::class, 'setPin']);
});
