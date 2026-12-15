<?php

namespace App\Providers;

use Illuminate\Support\ServiceProvider;
use Illuminate\Database\Query\Builder as QueryBuilder;
use App\Support\ShopTime;
use Illuminate\Support\Facades\Gate;
use App\Observers\AuditObserver;
use App\Models\{
    Sale, Product, User, Customer, Supplier, Branch, Expense,
    PurchaseOrder, GoodsReceipt, StockAdjustment, StockTransfer, StockCount, Stocktake,
    Refund, Category, Brand, Unit, Warehouse, TaxRate, Ingredient, ProductCaseUnit,
    Promotion, Quotation, Layby, Rental, Salary, Commission, Attendance, Department,
    Currency, ExpenseCategory, SupplierPayment, ShiftEnd, EndOfDay, Webhook,
    ScheduledReport, Setting, CashflowEntry, CustomerCreditTransaction, LoyaltyTransaction,
    EcocashTransaction, IngredientVendor, IngredientBranchSetting, IngredientStockAdjustment,
    BalanceSheetItem, CurrencyExchange,
};

class AppServiceProvider extends ServiceProvider
{
    public function register(): void {}

    public function boot(): void
    {
        $this->guardDatabaseConnection();

        // Rows whose UTC time falls on the shop's days $from to $to ('Y-m-d',
        // both included; null leaves that end open). For times only — a plain
        // date column (paid_on, report_date) is already the shop's day.
        QueryBuilder::macro('whereShopDays', function (string $column, ?string $from, ?string $to) {
            /** @var QueryBuilder $this */
            return $this
                ->when($from, fn ($q) => $q->where($column, '>=', ShopTime::dayStart($from)))
                ->when($to, fn ($q) => $q->where($column, '<', ShopTime::dayOver($to)));
        });

        // Admin always passes every permission check, full stop. Spatie has no
        // built-in super-admin bypass — without this, admin only has whatever
        // permissions were explicitly synced to its role, so every *new*
        // permission this app ever adds (manage_stocktake, manage_day_end, ...)
        // silently leaves admin without it until someone remembers to re-sync.
        // That's exactly what happened this session. The frontend already
        // treats admin this way (RequirePermission bypasses on hasRole('admin')
        // — see frontend/src/components/auth/PermissionRoute.tsx); this makes
        // the backend match instead of being able to drift out of sync with it.
        Gate::before(function (User $user, string $ability) {
            return $user->hasRole('admin') ? true : null;
        });

        // Every model here gets created/updated/deleted rows in the audit log
        // automatically via AuditObserver — no per-controller instrumentation
        // needed, Eloquent's own save/delete lifecycle drives it. Deliberately
        // excluded: pure line-item children of an already-audited parent
        // (SaleItem, PurchaseOrderItem, RefundItem, StockAdjustmentItem, etc.
        // — logging those separately would just duplicate the parent's own
        // "created" entry with no extra signal) and raw on-hand quantity rows
        // (Stock, IngredientStock — every sale/adjustment/transfer touches
        // these, but the action that caused the change is already logged via
        // its own model, e.g. Sale/StockAdjustment/StockTransfer).
        $models = [
            Sale::class, Product::class, User::class, Customer::class, Supplier::class,
            Branch::class, Expense::class,
            PurchaseOrder::class, GoodsReceipt::class, StockAdjustment::class,
            StockTransfer::class, StockCount::class, Stocktake::class, Refund::class,
            Category::class, Brand::class, Unit::class, Warehouse::class, TaxRate::class,
            Ingredient::class, ProductCaseUnit::class, Promotion::class, Quotation::class,
            Layby::class, Rental::class, Salary::class, Commission::class, Attendance::class,
            Department::class, Currency::class, ExpenseCategory::class, SupplierPayment::class,
            ShiftEnd::class, EndOfDay::class, Webhook::class, ScheduledReport::class,
            Setting::class, CashflowEntry::class, CustomerCreditTransaction::class,
            LoyaltyTransaction::class, EcocashTransaction::class, IngredientVendor::class,
            IngredientBranchSetting::class, IngredientStockAdjustment::class,
            BalanceSheetItem::class, CurrencyExchange::class,
        ];
        foreach ($models as $model) {
            $model::observe(AuditObserver::class);
        }
    }

    /**
     * In production, config('database.default') silently falls back to
     * 'sqlite' when DB_CONNECTION is missing from .env, which can point the
     * app at an empty/stale local database instead of the real one. Fail
     * loudly instead so a lost/broken .env is caught immediately at boot.
     *
     * Note: this must read config('database.connection_env_set') rather than
     * env('DB_CONNECTION') directly — once config:cache has run, env() is
     * null everywhere outside config files, which would make this guard
     * fire on every request regardless of the real .env contents.
     */
    private function guardDatabaseConnection(): void
    {
        if (! $this->app->environment('production')) {
            return;
        }

        if (! config('database.connection_env_set')) {
            throw new \RuntimeException(
                'DB_CONNECTION is not set in .env — refusing to silently fall back to sqlite in production.'
            );
        }
    }
}
