<?php

namespace App\Http\Controllers\Api;

use App\Models\Sale;
use App\Models\SaleItem;
use App\Models\Product;
use App\Models\Customer;
use App\Models\ShiftEnd;
use App\Models\Branch;
use App\Support\OperatingCosts;
use App\Support\SalesVat;
use App\Support\StockValuation;
use App\Support\ShopTime;
use Barryvdh\DomPDF\Facade\Pdf;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\Cache;
use Illuminate\Support\Facades\DB;

class ReportController extends BaseApiController
{
    /**
     * Cost of goods sold for a set of sale ids — sums each line's *snapshotted*
     * cost_price × quantity (the cost at the moment it was sold). Falls back to
     * each product's *current* cost_price when the snapshot is entirely zero,
     * which covers sale_items recorded before cost snapshotting existed; without
     * this fallback those historical periods report artificially-inflated
     * gross profit. Every COGS figure in this controller goes through here so
     * the same number comes out for the same date range no matter which report
     * endpoint computed it, and raw SQL SUM()s (which Postgres returns as
     * strings, not numbers) always come out cast to float before use.
     */
    private function calculateCogs($saleIds): float
    {
        $ids = collect($saleIds);
        if ($ids->isEmpty()) {
            return 0.0;
        }

        $cogs = (float) (SaleItem::whereIn('sale_id', $ids)
            ->selectRaw('SUM(cost_price * quantity) as total')
            ->value('total') ?? 0);

        if ($cogs === 0.0) {
            $cogs = (float) (SaleItem::whereIn('sale_id', $ids)
                ->join('products', 'products.id', '=', 'sale_items.product_id')
                ->selectRaw('SUM(products.cost_price * sale_items.quantity) as total')
                ->value('total') ?? 0);
        }

        return $cogs;
    }

    /**
     * Completed refunds in a period, dated by when the refund happened (as End of
     * Day does), and the cost of the stock they put back on the shelf. A refunded
     * sale still counts toward revenue at its full total — REVENUE_STATUSES keeps
     * it so the sale stays on record — so every P&L takes these off: sales less
     * `amount`, and cost of sales less `cost` (restocked units aren't sold after all;
     * units refunded without restocking keep their cost, since the stock is gone).
     * `vat` is the VAT in `amount`, which the period's VAT total leaves out.
     *
     * @return array{amount: float, cost: float, vat: float}
     */
    private function refundsFor(?int $branchId, ?string $businessType, string $from, string $to): array
    {
        $row = $this->refundLinesQuery($businessType, $from, $to)
            ->when($branchId, fn($q) => $q->where('sales.branch_id', $branchId))
            ->selectRaw(self::REFUND_TOTALS_SQL)
            ->first();

        return ['amount' => (float) ($row->amount ?? 0), 'cost' => (float) ($row->cost ?? 0), 'vat' => (float) ($row->vat ?? 0)];
    }

    /**
     * The VAT in a period's sales, less the VAT in what was refunded in it
     * (SalesVat has the rules). `$refunds` is the period's refundsFor(), when
     * the caller already has it.
     *
     * @return array{sales: float, refunds: float, total: float, net_sales: float}
     */
    private function vatFor(?int $branchId, ?string $businessType, string $from, string $to, ?array $refunds = null): array
    {
        $refunds ??= $this->refundsFor($branchId, $businessType, $from, $to);
        $sold = Sale::revenueCounted()
            ->when($branchId, fn($q) => $q->where('branch_id', $branchId))
            ->when($businessType, fn($q) => $this->scopeSalesToBusinessType($q, $businessType))
            ->whereShopDays('completed_at', $from, $to)
            ->selectRaw('COALESCE(SUM(tax_amount), 0) as vat, COALESCE(SUM(total), 0) as takings')
            ->first();

        return SalesVat::figures((float) $sold->vat, $refunds['vat'], (float) $sold->takings - $refunds['amount']);
    }

    /** refundsFor() for every branch at once, keyed by branch_id. */
    private function refundsByBranch(?string $businessType, string $from, string $to): \Illuminate\Support\Collection
    {
        return $this->refundLinesQuery($businessType, $from, $to)
            ->groupBy('sales.branch_id')
            ->selectRaw('sales.branch_id, ' . self::REFUND_TOTALS_SQL)
            ->get()
            ->mapWithKeys(fn($row) => [$row->branch_id => ['amount' => (float) $row->amount, 'cost' => (float) $row->cost, 'vat' => (float) $row->vat]]);
    }

    private const REFUND_TOTALS_SQL = 'COALESCE(SUM(refund_items.amount), 0) as amount, '
        . 'COALESCE(SUM(CASE WHEN refund_items.restock THEN refund_items.quantity * sale_items.cost_price ELSE 0 END), 0) as cost, '
        . SalesVat::REFUNDED_SQL . ' as vat';

    private function refundLinesQuery(?string $businessType, string $from, string $to)
    {
        return DB::table('refund_items')
            ->join('refunds', 'refunds.id', '=', 'refund_items.refund_id')
            ->join('sale_items', 'sale_items.id', '=', 'refund_items.sale_item_id')
            ->join('sales', 'sales.id', '=', 'refunds.sale_id')
            ->where('refunds.status', 'completed')
            ->when($businessType, fn($q) => $this->scopeSalesToBusinessType($q, $businessType, 'sales'))
            ->whereShopDays('refunds.completed_at', $from, $to);
    }

    public function dashboard(Request $request): \Illuminate\Http\JsonResponse
    {
        $branchId = $this->effectiveBranchId($request);
        $businessType = $this->effectiveBusinessType($request);
        $cacheKey = 'dashboard:' . ($branchId ?: 'all') . ':' . ($businessType ?: 'all');

        // Short TTL as a safety net for changes this cache isn't proactively
        // busted for (e.g. another branch's admin-wide view) — the mutations that
        // actually move these numbers (sales, voids) call bustDashboardCache()
        // directly so the dashboard updates immediately rather than waiting this out.
        $payload = Cache::remember($cacheKey, now()->addSeconds(10), function () use ($branchId, $businessType) {
            // Plain >= / < range bounds (not whereDate()/DATE()) so Postgres can use the
            // sales_status_completed_at_index / sales_status_branch_completed_at_index
            // range portion instead of scanning every historical row for the status.
            // The shop's own day and month, so today starts again at its midnight.
            $today = ShopTime::today();
            $weekFrom = ShopTime::now()->startOfWeek(\Carbon\CarbonInterface::MONDAY)->toDateString();
            $monthFrom = ShopTime::now()->startOfMonth()->toDateString();
            $trendFrom = ShopTime::now()->subDays(30)->toDateString();
            $shopDay = ShopTime::dateSql('completed_at');
            $refundDay = ShopTime::dateSql('refunds.completed_at');

            $todaySales = Sale::revenueCounted()
                ->when($branchId, fn($q) => $q->where('branch_id', $branchId))
                ->when($businessType, fn($q) => $this->scopeSalesToBusinessType($q, $businessType))
                ->whereShopDays('completed_at', $today, $today)
                ->get(['total']);

            $monthSales = Sale::revenueCounted()
                ->when($branchId, fn($q) => $q->where('branch_id', $branchId))
                ->when($businessType, fn($q) => $this->scopeSalesToBusinessType($q, $businessType))
                ->whereShopDays('completed_at', $monthFrom, $today)
                ->get(['total']);

            $monthCustomers = Sale::revenueCounted()
                ->when($branchId, fn($q) => $q->where('branch_id', $branchId))
                ->when($businessType, fn($q) => $this->scopeSalesToBusinessType($q, $businessType))
                ->whereShopDays('completed_at', $monthFrom, $today)
                ->whereNotNull('customer_id')
                ->distinct('customer_id')
                ->count('customer_id');

            // Matches the "low"/"out" definitions used by InventoryController::stockLevels
            // and the inventory/daily reports below: total stock per product (summed
            // across warehouses) against the reorder level, tracked products only. The
            // previous version joined stocks directly and used `<=` against each raw
            // stock row — so a single low warehouse row on an otherwise well-stocked
            // product counted as "low", and a stock-out (quantity 0) counted as "low"
            // too, disagreeing with every other "out of stock" figure in the app.
            $madeToOrderProducts = Product::where('made_to_order', true)
                ->where('is_active', true)
                ->when($branchId, fn($q) => $q->where('branch_id', $branchId))
                ->when($businessType, fn($q) => $this->scopeProductsToBusinessType($q, $businessType))
                ->get();
            $madeToOrderLowIds = $madeToOrderProducts
                ->filter(fn(Product $p) => $p->total_stock > 0 && $p->total_stock <= $p->reorder_level)
                ->pluck('id');
            $madeToOrderOutIds = $madeToOrderProducts
                ->filter(fn(Product $p) => $p->total_stock <= 0)
                ->pluck('id');

            $lowStockCount = Product::where('is_active', true)
                ->when($branchId, fn($q) => $q->where('branch_id', $branchId))
                ->when($businessType, fn($q) => $this->scopeProductsToBusinessType($q, $businessType))
                ->where(function ($q) use ($madeToOrderLowIds) {
                    $q->where(function ($q) {
                        $q->where('made_to_order', false)->where('track_stock', true)->whereRaw(
                            'COALESCE((SELECT SUM(quantity) FROM stocks WHERE product_id = products.id), 0) > 0 AND COALESCE((SELECT SUM(quantity) FROM stocks WHERE product_id = products.id), 0) <= products.reorder_level'
                        );
                    })->orWhereIn('id', $madeToOrderLowIds);
                })
                ->count();

            $outOfStockCount = Product::where('is_active', true)
                ->when($branchId, fn($q) => $q->where('branch_id', $branchId))
                ->when($businessType, fn($q) => $this->scopeProductsToBusinessType($q, $businessType))
                ->where(function ($q) use ($madeToOrderOutIds) {
                    $q->where(function ($q) {
                        $q->where('made_to_order', false)->where('track_stock', true)->whereRaw(
                            'COALESCE((SELECT SUM(quantity) FROM stocks WHERE product_id = products.id), 0) <= 0'
                        );
                    })->orWhereIn('id', $madeToOrderOutIds);
                })
                ->count();

            // Sales by day (last 30 days)
            // Raw SUM()/COUNT() aggregates come back from the DB driver as strings (not
            // covered by the model's decimal casts), so they must be cast explicitly here —
            // otherwise the frontend's `typeof x === 'number'` currency check silently zeroes them.
            // Each day's refunds come off that day's sales, as they do for today's figure below.
            $trendRefunds = $this->refundLinesQuery($businessType, $trendFrom, $today)
                ->when($branchId, fn($q) => $q->where('sales.branch_id', $branchId))
                ->groupByRaw($refundDay)
                ->selectRaw($refundDay . ' as date, COALESCE(SUM(refund_items.amount), 0) as amount')
                ->pluck('amount', 'date');

            $salesTrend = Sale::revenueCounted()
                ->when($branchId, fn($q) => $q->where('branch_id', $branchId))
                ->when($businessType, fn($q) => $this->scopeSalesToBusinessType($q, $businessType))
                ->whereShopDays('completed_at', $trendFrom, $today)
                ->groupByRaw($shopDay)
                ->selectRaw($shopDay . ' as date, SUM(total) as revenue, COUNT(*) as transactions')
                ->orderBy('date')
                ->get()
                ->map(fn($row) => [
                    'date' => $row->date,
                    'revenue' => (float) $row->revenue - (float) ($trendRefunds[$row->date] ?? 0),
                    'transactions' => (int) $row->transactions,
                ]);

            // Top products today — they start again each day with the figures above.
            // Up to 50, so the restaurant's Popular Dishes list can show the whole
            // day's menu (30+ dishes), each with the stock it has left — the stock
            // sum is loaded in the same query rather than once per product.
            $topProducts = SaleItem::whereHas('sale', fn($q) =>
                    $q->whereIn('status', Sale::REVENUE_STATUSES)
                      ->when($branchId, fn($sq) => $sq->where('branch_id', $branchId))
                      ->when($businessType, fn($sq) => $this->scopeSalesToBusinessType($sq, $businessType))
                      ->whereShopDays('completed_at', $today, $today)
                )
                ->groupBy('product_id')
                ->selectRaw('product_id, SUM(quantity) as total_qty, SUM(total) as total_revenue')
                ->with(['product' => fn($q) => $q
                    ->select('id', 'name', 'image', 'sku', 'track_stock', 'made_to_order', 'reorder_level')
                    ->withSum('stocks', 'quantity')])
                ->orderByDesc('total_revenue')
                ->limit(50)
                ->get()
                ->map(function ($row) {
                    $row->total_qty = (float) $row->total_qty;
                    $row->total_revenue = (float) $row->total_revenue;
                    return $row;
                });

            // Payment method breakdown today
            $paymentBreakdown = DB::table('sale_payments')
                ->join('sales', 'sales.id', '=', 'sale_payments.sale_id')
                ->whereIn('sales.status', Sale::REVENUE_STATUSES)
                ->when($branchId, fn($q) => $q->where('sales.branch_id', $branchId))
                ->when($businessType, fn($q) => $this->scopeSalesToBusinessType($q, $businessType, 'sales'))
                ->whereShopDays('sales.completed_at', $today, $today)
                ->groupBy('sale_payments.method')
                ->selectRaw('sale_payments.method, SUM(sale_payments.amount) as total')
                ->get()
                ->map(fn($row) => [
                    'method' => $row->method,
                    'total' => (float) $row->total,
                ]);

            // Sales are what customers paid less what was refunded to them (by refund
            // date); `net` then also takes off expenses, paid salaries and rent paid.
            $todayCosts = OperatingCosts::forPeriod($branchId, $today, $today);
            $monthCosts = OperatingCosts::forPeriod($branchId, $monthFrom, $today);
            $todayRefunds = $this->refundsFor($branchId, $businessType, $today, $today);
            $monthRefunds = $this->refundsFor($branchId, $businessType, $monthFrom, $today);
            $todayRevenue = $todaySales->sum('total') - $todayRefunds['amount'];
            $monthRevenue = $monthSales->sum('total') - $monthRefunds['amount'];

            return [
                'today' => [
                    'revenue' => $todayRevenue,
                    'transactions' => $todaySales->count(),
                    'avg_sale' => $todaySales->count() > 0 ? $todayRevenue / $todaySales->count() : 0,
                    'expenses' => $todayCosts['expenses'],
                    'salaries' => $todayCosts['salaries'],
                    'rent_paid' => $todayCosts['rent'],
                    'refunds' => $todayRefunds['amount'],
                    'deductions' => $todayCosts['total'],
                    'net' => $todayRevenue - $todayCosts['total'],
                ],
                'month' => [
                    'revenue' => $monthRevenue,
                    'transactions' => $monthSales->count(),
                    'customers' => $monthCustomers,
                    'expenses' => $monthCosts['expenses'],
                    'salaries' => $monthCosts['salaries'],
                    'rent_paid' => $monthCosts['rent'],
                    'refunds' => $monthRefunds['amount'],
                    'deductions' => $monthCosts['total'],
                    'net' => $monthRevenue - $monthCosts['total'],
                ],
                // VAT in the sales so far: today, this week (from Monday) and this month.
                'vat' => [
                    'today' => $this->vatFor($branchId, $businessType, $today, $today, $todayRefunds),
                    'week'  => $this->vatFor($branchId, $businessType, $weekFrom, $today),
                    'month' => $this->vatFor($branchId, $businessType, $monthFrom, $today, $monthRefunds),
                ],
                'low_stock_count'  => $lowStockCount,
                'out_of_stock_count' => $outOfStockCount,
                'total_products'   => Product::when($branchId, fn($q) => $q->where('branch_id', $branchId))
                    ->when($businessType, fn($q) => $this->scopeProductsToBusinessType($q, $businessType))
                    ->count(),
                'total_customers'  => Customer::count(),
                'sales_trend' => $salesTrend,
                'top_products' => $topProducts,
                'payment_breakdown' => $paymentBreakdown,
            ];
        });

        return $this->success($payload);
    }

    /**
     * The dashboard's Sales Trend over any range, by day, week (Monday to
     * Sunday) or month, or one day (`from`) by the hour. Days are the shop's own (ShopTime), so a sale at
     * 1am counts on the day it was made, not on the UTC one before. Each
     * period is what customers paid less what was refunded in it, as on the
     * dashboard; periods with no sales are there as 0, so the chart doesn't
     * skip them.
     */
    public function salesTrend(Request $request): \Illuminate\Http\JsonResponse
    {
        $data = $request->validate([
            'from'  => 'required|date_format:Y-m-d',
            'to'    => 'required|date_format:Y-m-d|after_or_equal:from',
            'group' => 'nullable|in:hour,day,week,month',
        ]);
        $zone = ShopTime::zone();
        $from = \Illuminate\Support\Carbon::parse($data['from'], $zone)->startOfDay();
        $to = \Illuminate\Support\Carbon::parse($data['to'], $zone)->startOfDay();
        if ($from->diffInDays($to) > 1100) {
            return $this->error('Choose a range of up to 3 years.', 422);
        }
        $group = $data['group'] ?? 'day';
        $branchId = $this->effectiveBranchId($request);
        $businessType = $this->effectiveBusinessType($request);
        if ($group === 'hour') {
            return $this->success([
                'group' => 'hour',
                'from' => $from->toDateString(),
                'to' => $from->toDateString(),
                'points' => $this->salesByHour($branchId, $businessType, $from->toDateString()),
            ]);
        }
        $start = $from->copy()->utc();
        $end = $to->copy()->endOfDay()->utc();
        $day = fn (string $column) => ShopTime::dateSql($column, $from->utcOffset());

        $sales = Sale::revenueCounted()
            ->when($branchId, fn($q) => $q->where('branch_id', $branchId))
            ->when($businessType, fn($q) => $this->scopeSalesToBusinessType($q, $businessType))
            ->whereBetween('completed_at', [$start, $end])
            ->groupByRaw($day('completed_at'))
            ->selectRaw($day('completed_at') . ' as shop_day, SUM(total) as revenue, COUNT(*) as transactions')
            ->get()
            ->keyBy(fn($row) => substr((string) $row->shop_day, 0, 10));

        $refunds = DB::table('refund_items')
            ->join('refunds', 'refunds.id', '=', 'refund_items.refund_id')
            ->join('sales', 'sales.id', '=', 'refunds.sale_id')
            ->where('refunds.status', 'completed')
            ->when($branchId, fn($q) => $q->where('sales.branch_id', $branchId))
            ->when($businessType, fn($q) => $this->scopeSalesToBusinessType($q, $businessType, 'sales'))
            ->whereBetween('refunds.completed_at', [$start, $end])
            ->groupByRaw($day('refunds.completed_at'))
            ->selectRaw($day('refunds.completed_at') . ' as shop_day, COALESCE(SUM(refund_items.amount), 0) as amount')
            ->get()
            ->mapWithKeys(fn($row) => [substr((string) $row->shop_day, 0, 10) => (float) $row->amount]);

        $points = [];
        for ($d = $from->copy(); $d->lte($to); $d->addDay()) {
            $key = $d->toDateString();
            $period = match ($group) {
                'week'  => $d->copy()->startOfWeek(\Carbon\CarbonInterface::MONDAY)->toDateString(),
                'month' => $d->copy()->startOfMonth()->toDateString(),
                default => $key,
            };
            // A period cut by the range runs from its first day in it to its last.
            $points[$period] ??= ['date' => $key, 'end' => $key, 'revenue' => 0.0, 'transactions' => 0];
            $points[$period]['end'] = $key;
            $points[$period]['revenue'] += (float) ($sales[$key]->revenue ?? 0) - ($refunds[$key] ?? 0);
            $points[$period]['transactions'] += (int) ($sales[$key]->transactions ?? 0);
        }

        return $this->success([
            'group' => $group,
            'from' => $from->toDateString(),
            'to' => $to->toDateString(),
            'points' => array_values(array_map(fn($p) => [...$p, 'revenue' => round($p['revenue'], 2)], $points)),
        ]);
    }

    /**
     * One shop day hour by hour, all 24 of them: what customers paid less what
     * was refunded in the hour, so the hours add up to the day on the trend.
     *
     * @return list<array{date: string, end: string, hour: int, revenue: float, transactions: int}>
     */
    private function salesByHour(?int $branchId, ?string $businessType, string $date): array
    {
        $points = array_map(
            fn (int $hour) => ['date' => $date, 'end' => $date, 'hour' => $hour, 'revenue' => 0.0, 'transactions' => 0],
            range(0, 23),
        );

        $sales = Sale::revenueCounted()
            ->when($branchId, fn($q) => $q->where('branch_id', $branchId))
            ->when($businessType, fn($q) => $this->scopeSalesToBusinessType($q, $businessType))
            ->whereShopDays('completed_at', $date, $date)
            ->get(['total', 'completed_at']);
        foreach ($sales as $sale) {
            $hour = ShopTime::local($sale->completed_at)->hour;
            $points[$hour]['revenue'] += (float) $sale->total;
            $points[$hour]['transactions']++;
        }

        $refunds = $this->refundLinesQuery($businessType, $date, $date)
            ->when($branchId, fn($q) => $q->where('sales.branch_id', $branchId))
            ->get(['refund_items.amount', 'refunds.completed_at']);
        foreach ($refunds as $refund) {
            // A raw row: the UTC time as text.
            $at = \Illuminate\Support\Carbon::parse($refund->completed_at, 'UTC');
            $points[ShopTime::local($at)->hour]['revenue'] -= (float) $refund->amount;
        }

        return array_map(fn($p) => [...$p, 'revenue' => round($p['revenue'], 2)], $points);
    }

    public function salesReport(Request $request): \Illuminate\Http\JsonResponse
    {
        $request->validate([
            'date_from' => 'required|date',
            'date_to'   => 'required|date|after_or_equal:date_from',
        ]);

        $branchId = $this->effectiveBranchId($request);
        $businessType = $this->effectiveBusinessType($request);
        $query = Sale::with('cashier:id,name', 'branch:id,name', 'customer:id,name')
            ->revenueCounted()
            ->when($branchId, fn($q) => $q->where('branch_id', $branchId))
            ->when($businessType, fn($q) => $this->scopeSalesToBusinessType($q, $businessType))
            ->when($request->cashier_id, fn($q) => $q->where('user_id', $request->cashier_id))
            ->whereShopDays('completed_at', $request->date_from, $request->date_to);

        $sales    = $query->latest('completed_at')->paginate($request->per_page ?? 50);
        // Query-builder ->sum()/->count() aggregates come back from Postgres as
        // strings, not numbers — cast each one explicitly (see calculateCogs()
        // docblock for why this matters).
        $summary  = [
            'total_revenue'     => (float) $query->sum('total'),
            'total_transactions'=> $query->count(),
            'total_discount'    => (float) $query->sum('discount_amount'),
            'total_tax'         => (float) $query->sum('tax_amount'),
            'total_refunds'     => (float) DB::table('refunds')->where('status', 'completed')
                ->whereShopDays('created_at', $request->date_from, $request->date_to)
                ->sum('amount'),
        ];

        $dailyBreakdown = (clone $query)
            ->reorder()
            ->selectRaw(ShopTime::dateSql('completed_at') . ' as date, COUNT(*) as transactions, SUM(total) as revenue')
            ->groupByRaw(ShopTime::dateSql('completed_at'))
            ->orderBy('date')
            ->get()
            ->map(fn($row) => [
                'date'         => $row->date,
                'transactions' => (int) $row->transactions,
                'revenue'      => (float) $row->revenue,
            ]);

        return $this->success([
            'sales' => $sales,
            'summary' => $summary,
            // The shop's VAT, so not given for one cashier's sales.
            'vat' => $request->filled('cashier_id') ? null : $this->vatFor($branchId, $businessType, $request->date_from, $request->date_to),
            'daily_breakdown' => $dailyBreakdown,
        ]);
    }

    /**
     * What the stock on hand cost and what it sells for at today's prices, per
     * product id (StockValuation has the rules). Every stock value and expected
     * profit in this controller comes from here, so the Inventory page, each
     * report tab and the balance sheet agree.
     *
     * @return \Illuminate\Support\Collection<int, array{cost_value: float, selling_value: float, no_cost: bool, no_price: bool}>
     */
    private function stockValues(?int $branchId, ?string $businessType, ?int $warehouseId = null, ?int $categoryId = null): \Illuminate\Support\Collection
    {
        $products = StockValuation::products($branchId)
            ->when($businessType, fn($q) => $this->scopeProductsToBusinessType($q, $businessType))
            ->when($categoryId, fn($q) => $q->where('products.category_id', $categoryId));

        return StockValuation::byProduct($products, $warehouseId);
    }

    /**
     * GET /reports/stock-valuation — the stock on hand at cost, at selling
     * price, and the profit it makes if it all sells at today's prices.
     */
    public function stockValuation(Request $request): \Illuminate\Http\JsonResponse
    {
        $values = $this->stockValues(
            $this->effectiveBranchId($request),
            $this->effectiveBusinessType($request),
            $request->integer('warehouse_id') ?: null,
            $request->integer('category_id') ?: null,
        );

        $cost    = (float) $values->sum('cost_value');
        $selling = (float) $values->sum('selling_value');
        $profit  = $selling - $cost;

        return $this->success([
            'cost_value'        => $cost,
            'selling_value'     => $selling,
            'expected_profit'   => $profit,
            'margin'            => $selling > 0 ? round(($profit / $selling) * 100, 2) : 0,
            'products_in_stock' => $values->count(),
            // Stock with no cost price makes the profit look bigger than it is;
            // stock with no selling price makes it look smaller.
            'without_cost'      => $values->where('no_cost', true)->count(),
            'without_price'     => $values->where('no_price', true)->count(),
        ]);
    }

    public function inventoryReport(Request $request): \Illuminate\Http\JsonResponse
    {
        $branchId = $this->effectiveBranchId($request);
        $businessType = $this->effectiveBusinessType($request);
        $values = $this->stockValues(
            $branchId,
            $businessType,
            $request->integer('warehouse_id') ?: null,
            $request->integer('category_id') ?: null,
        );
        // 'stocks.warehouse' is never read below — only stocks.quantity is
        // summed — so eager-loading each stock row's warehouse just doubled
        // the query cost for no reason.
        $products = Product::with('category', 'brand', 'stocks')
            ->where('is_active', true)
            ->when($branchId, fn($q) => $q->where('branch_id', $branchId))
            ->when($businessType, fn($q) => $this->scopeProductsToBusinessType($q, $businessType))
            ->when($request->category_id, fn($q) => $q->where('category_id', $request->category_id))
            ->when($request->warehouse_id, fn($q) => $q->whereHas('stocks', fn($s) => $s->where('warehouse_id', $request->warehouse_id)))
            ->get()
            ->map(function ($product) use ($request, $values) {
                // A made-to-order product (e.g. a pizza) never carries real stock rows —
                // its accessor derives availability from its recipe's ingredients instead.
                $stockQty = $product->made_to_order
                    ? $product->total_stock
                    : ($request->warehouse_id
                        ? $product->stocks->where('warehouse_id', $request->warehouse_id)->sum('quantity')
                        : $product->stocks->sum('quantity'));

                // Untracked items (services) never carry a meaningful quantity —
                // matches the "out"/"low" definition used by
                // InventoryController::stockLevels and the Products page, so a
                // product doesn't read as low/out here while showing fine everywhere else.
                $value = $values->get($product->id);
                $costValue = $value['cost_value'] ?? 0.0;
                $sellingValue = $value['selling_value'] ?? 0.0;
                return [
                    'id'            => $product->id,
                    'name'          => $product->name,
                    'sku'           => $product->sku,
                    'category'      => $product->category?->name,
                    'cost_price'    => $product->cost_price,
                    'selling_price' => $product->selling_price,
                    'stock_qty'     => $stockQty,
                    'stock_value'   => $costValue,
                    'selling_value' => $sellingValue,
                    'expected_profit' => $sellingValue - $costValue,
                    'reorder_level' => $product->reorder_level,
                    'is_low_stock'  => $product->track_stock && $stockQty > 0 && $stockQty <= $product->reorder_level,
                    'is_out'        => $product->track_stock && $stockQty <= 0,
                ];
            });

        $summary = [
            'total_products'   => $products->count(),
            'total_stock_value'=> $products->sum('stock_value'),
            'total_selling_value' => $products->sum('selling_value'),
            'expected_profit'  => $products->sum('expected_profit'),
            'low_stock_count'  => $products->where('is_low_stock', true)->count(),
            'out_of_stock'     => $products->where('is_out', true)->count(),
        ];

        return $this->success(compact('products', 'summary'));
    }

    public function profitLoss(Request $request): \Illuminate\Http\JsonResponse
    {
        $request->validate([
            'date_from' => 'required|date',
            'date_to'   => 'required|date',
        ]);

        $branchId = $this->effectiveBranchId($request);
        $businessType = $this->effectiveBusinessType($request);
        $sales = Sale::revenueCounted()
            ->when($branchId, fn($q) => $q->where('branch_id', $branchId))
            ->when($businessType, fn($q) => $this->scopeSalesToBusinessType($q, $businessType))
            ->whereShopDays('completed_at', $request->date_from, $request->date_to)
            ->get(['id', 'total']);

        $revenue = (float) $sales->sum('total');
        $cogs    = $this->calculateCogs($sales->pluck('id'));

        $costs   = OperatingCosts::forPeriod($branchId, $request->date_from, $request->date_to);
        $refunds = $this->refundsFor($branchId, $businessType, $request->date_from, $request->date_to);
        $cogs   -= $refunds['cost'];

        $vat         = $this->vatFor($branchId, $businessType, $request->date_from, $request->date_to, $refunds);
        $grossProfit = $revenue - $refunds['amount'] - $cogs;
        $netProfit   = $grossProfit - $vat['total'] - $costs['total'];

        return $this->success([
            'revenue'       => $revenue,
            'refunds'       => $refunds['amount'],
            'cogs'          => $cogs,
            'gross_profit'  => $grossProfit,
            'gross_margin'  => $revenue > 0 ? round(($grossProfit / $revenue) * 100, 2) : 0,
            'expenses'      => $costs['expenses'],
            'salaries'      => $costs['salaries'],
            'rent_paid'     => $costs['rent'],
            'total_deductions' => $costs['total'],
            'net_profit'    => $netProfit,
            'net_margin'    => $revenue > 0 ? round(($netProfit / $revenue) * 100, 2) : 0,
            'vat'           => $vat,
        ]);
    }

    /** GET /reports/daily */
    public function dailyReport(Request $request): \Illuminate\Http\JsonResponse
    {
        $date     = $request->date ?? ShopTime::today();
        $branchId = $this->effectiveBranchId($request);
        $businessType = $this->effectiveBusinessType($request);

        $sales = Sale::revenueCounted()
            ->when($branchId, fn($q) => $q->where('branch_id', $branchId))
            ->when($businessType, fn($q) => $this->scopeSalesToBusinessType($q, $businessType))
            ->whereShopDays('completed_at', $date, $date)
            ->with('payments', 'cashier:id,name,username', 'items')
            ->get();

        $cashSales = 0; $cardSales = 0; $mobileSales = 0; $otherSales = 0;
        foreach ($sales as $sale) {
            foreach ($sale->payments as $p) {
                match ($p->method) {
                    'cash'         => $cashSales  += $p->amount,
                    'card'         => $cardSales  += $p->amount,
                    'mobile_money' => $mobileSales += $p->amount,
                    default        => $otherSales += $p->amount,
                };
            }
        }

        $costs   = OperatingCosts::forPeriod($branchId, $date, $date);
        $refunds = $this->refundsFor($branchId, $businessType, $date, $date);

        $cogs = $this->calculateCogs($sales->pluck('id')) - $refunds['cost'];

        $topProducts = SaleItem::whereIn('sale_id', $sales->pluck('id'))
            ->groupBy('product_id')
            ->selectRaw('product_id, SUM(quantity) as qty_sold, SUM(total) as revenue')
            ->with('product:id,name,sku')
            ->orderByDesc('revenue')->limit(10)->get();

        $cashierBreakdown = $sales->groupBy('user_id')->map(fn($g) => [
            'cashier'      => $g->first()->cashier?->name ?? 'Unknown',
            'username'     => $g->first()->cashier?->username ?? '-',
            'transactions' => $g->count(),
            'revenue'      => $g->sum('total'),
        ])->values();

        $shiftEnds = ShiftEnd::with('user:id,name,username')
            ->when($branchId, fn($q) => $q->where('branch_id', $branchId))
            ->whereShopDays('shift_end', $date, $date)->get();

        $totalRevenue = $sales->sum('total');
        $vat          = $this->vatFor($branchId, $businessType, $date, $date, $refunds);
        $grossProfit  = $totalRevenue - $refunds['amount'] - $cogs;
        $netProfit    = $grossProfit - $vat['total'] - $costs['total'];

        return $this->success([
            'date'               => $date,
            'total_revenue'      => $totalRevenue,
            'total_refunds'      => $refunds['amount'],
            'total_transactions' => $sales->count(),
            'cash_sales'         => $cashSales,
            'card_sales'         => $cardSales,
            'mobile_money_sales' => $mobileSales,
            'other_sales'        => $otherSales,
            'total_expenses'     => $costs['expenses'],
            'total_salaries'     => $costs['salaries'],
            'total_rent_paid'    => $costs['rent'],
            'total_deductions'   => $costs['total'],
            'cogs'               => $cogs,
            'gross_profit'       => $grossProfit,
            'net_profit'         => $netProfit,
            'vat'                => $vat,
            'top_products'       => $topProducts,
            'cashier_breakdown'  => $cashierBreakdown,
            'shift_ends'         => $shiftEnds,
        ]);
    }

    /** GET /reports/monthly */
    public function monthlyReport(Request $request): \Illuminate\Http\JsonResponse
    {
        $month    = $request->month ?? ShopTime::now()->format('Y-m');
        $branchId = $this->effectiveBranchId($request);
        $businessType = $this->effectiveBusinessType($request);
        [$year, $mon] = explode('-', $month);
        $from = "{$year}-{$mon}-01";
        $to   = date('Y-m-t', strtotime($from));

        $sales = Sale::revenueCounted()
            ->when($branchId, fn($q) => $q->where('branch_id', $branchId))
            ->when($businessType, fn($q) => $this->scopeSalesToBusinessType($q, $businessType))
            ->whereShopDays('completed_at', $from, $to)
            ->with('payments', 'cashier:id,name,username')
            ->get();

        $costs   = OperatingCosts::forPeriod($branchId, $from, $to);
        $refunds = $this->refundsFor($branchId, $businessType, $from, $to);

        $cogs = $this->calculateCogs($sales->pluck('id')) - $refunds['cost'];

        $dailyBreakdown = $sales->groupBy(fn($s) => ShopTime::local($s->completed_at)->toDateString())
            ->map(fn($g, $d) => ['date' => $d, 'transactions' => $g->count(), 'revenue' => $g->sum('total')])
            ->values()->sortBy('date')->values();

        $cashierBreakdown = $sales->groupBy('user_id')->map(fn($g) => [
            'cashier'      => $g->first()->cashier?->name ?? 'Unknown',
            'username'     => $g->first()->cashier?->username ?? '-',
            'transactions' => $g->count(),
            'revenue'      => $g->sum('total'),
        ])->values();

        $paymentBreakdown = [];
        foreach ($sales as $sale) {
            foreach ($sale->payments as $p) {
                $paymentBreakdown[$p->method] = ($paymentBreakdown[$p->method] ?? 0) + $p->amount;
            }
        }

        $revenue     = $sales->sum('total');
        $vat         = $this->vatFor($branchId, $businessType, $from, $to, $refunds);
        $grossProfit = $revenue - $refunds['amount'] - $cogs;
        $netProfit   = $grossProfit - $vat['total'] - $costs['total'];

        return $this->success([
            'month'              => $month,
            'from'               => $from,
            'to'                 => $to,
            'total_revenue'      => $revenue,
            'total_refunds'      => $refunds['amount'],
            'total_transactions' => $sales->count(),
            'cogs'               => $cogs,
            'gross_profit'       => $grossProfit,
            'gross_margin'       => $revenue > 0 ? round(($grossProfit / $revenue) * 100, 2) : 0,
            'total_expenses'     => $costs['expenses'],
            'total_salaries'     => $costs['salaries'],
            'total_rent_paid'    => $costs['rent'],
            'total_deductions'   => $costs['total'],
            'net_profit'         => $netProfit,
            'net_margin'         => $revenue > 0 ? round(($netProfit / $revenue) * 100, 2) : 0,
            'vat'                => $vat,
            'daily_breakdown'    => $dailyBreakdown,
            'cashier_breakdown'  => $cashierBreakdown,
            'payment_breakdown'  => $paymentBreakdown,
        ]);
    }

    /**
     * GET /reports/scales — per-scale breakdown of weighed sales, for when the
     * store runs several weighing scales (one per department) and each needs
     * its own sales figures rather than one lump "sold by weight" total.
     * scale_id on sale_items is a snapshot taken at sale time (see the
     * add_scale_id_to_sale_items_table migration), so this stays accurate even
     * if a product is later reassigned to a different scale.
     */
    public function scalesReport(Request $request): \Illuminate\Http\JsonResponse
    {
        $request->validate([
            'date_from' => 'required|date',
            'date_to'   => 'required|date|after_or_equal:date_from',
            'scale_id'  => 'nullable|exists:weighing_scales,id',
        ]);

        $branchId = $this->effectiveBranchId($request);

        $baseQuery = SaleItem::query()
            ->whereNotNull('scale_id')
            ->whereHas('sale', fn ($q) => $q->revenueCounted()
                ->when($branchId, fn ($sq) => $sq->where('branch_id', $branchId))
                ->whereShopDays('completed_at', $request->date_from, $request->date_to));

        $perScale = (clone $baseQuery)
            ->when($request->scale_id, fn ($q) => $q->where('scale_id', $request->scale_id))
            ->selectRaw('scale_id, COUNT(DISTINCT sale_id) as transactions, COUNT(*) as line_items, SUM(quantity) as total_weight_kg, SUM(total) as revenue')
            ->groupBy('scale_id')
            ->with('scale:id,name')
            ->get()
            ->map(fn ($row) => [
                'scale_id'        => $row->scale_id,
                'scale_name'      => $row->scale?->name ?? 'Unknown scale',
                'transactions'    => (int) $row->transactions,
                'line_items'      => (int) $row->line_items,
                'total_weight_kg' => (float) $row->total_weight_kg,
                'revenue'         => (float) $row->revenue,
            ])
            ->sortByDesc('revenue')
            ->values();

        $summary = [
            'total_revenue'      => (float) $perScale->sum('revenue'),
            'total_weight_kg'    => (float) $perScale->sum('total_weight_kg'),
            'total_transactions' => (int) $perScale->sum('transactions'),
            'scales_count'       => $perScale->count(),
        ];

        // Detail rows for a single scale (only computed when scale_id is passed,
        // matching how ReportsPage drills from the summary table into one scale).
        $items = null;
        if ($request->scale_id) {
            $items = (clone $baseQuery)
                ->where('scale_id', $request->scale_id)
                ->with('product:id,name,sku', 'sale:id,reference,completed_at')
                ->latest('id')
                ->limit(500)
                ->get()
                ->map(fn ($row) => [
                    'sale_reference' => $row->sale?->reference,
                    'completed_at'   => $row->sale?->completed_at,
                    'product_name'   => $row->product?->name,
                    'weight_kg'      => (float) $row->quantity,
                    // A rounded scale label's line: its own price per kg, as printed.
                    'unit_price'     => (float) ($row->label_price ?? $row->unit_price),
                    'total'          => (float) $row->total,
                ]);
        }

        return $this->success(compact('perScale', 'summary', 'items'));
    }

    /** GET /reports/stock-variances */
    public function stockVariances(Request $request): \Illuminate\Http\JsonResponse
    {
        $warehouseId = $request->warehouse_id;
        $categoryId = $request->category_id;
        $branchId = $this->effectiveBranchId($request);
        $businessType = $this->effectiveBusinessType($request);
        $from = $request->date_from ?? $request->from ?? ShopTime::now()->subDays(30)->toDateString();
        $to   = $request->date_to ?? $request->to ?? ShopTime::today();

        $products = Product::with([
                'category:id,name',
                'stocks' => fn($q) => $q->when($warehouseId, fn($s) => $s->where('warehouse_id', $warehouseId)),
            ])
            ->where('is_active', true)
            ->when($branchId, fn($q) => $q->where('branch_id', $branchId))
            ->when($businessType, fn($q) => $this->scopeProductsToBusinessType($q, $businessType))
            ->when($categoryId, fn($q) => $q->where('category_id', $categoryId))
            ->get();

        // whereIn(REVENUE_STATUSES), not just 'completed' — matches every other
        // report's definition of "counted" revenue, so a refunded sale's units
        // don't silently vanish from this report while still counting elsewhere.
        $unitsSold = SaleItem::whereHas('sale', fn($q) =>
                $q->whereIn('status', Sale::REVENUE_STATUSES)
                  ->when($branchId, fn($sq) => $sq->where('branch_id', $branchId))
                  ->when($businessType, fn($sq) => $this->scopeSalesToBusinessType($sq, $businessType))
                  ->when($warehouseId, fn($sq) => $sq->where('warehouse_id', $warehouseId))
                  ->whereShopDays('completed_at', $from, $to))
            ->groupBy('product_id')
            ->selectRaw('product_id, SUM(quantity) as units_sold, SUM(total) as revenue')
            ->get()
            ->map(function ($row) {
                $row->units_sold = (float) $row->units_sold;
                $row->revenue = (float) $row->revenue;
                return $row;
            })
            ->keyBy('product_id');

        $values = $this->stockValues(
            $branchId,
            $businessType,
            $warehouseId ? (int) $warehouseId : null,
            $categoryId ? (int) $categoryId : null,
        );

        $data = $products->map(function ($product) use ($warehouseId, $unitsSold, $values) {
            // A made-to-order product's availability comes from its recipe's
            // ingredients, not a real stock row — use the accessor for it.
            $currentStock = $product->made_to_order
                ? $product->total_stock
                : ($warehouseId
                    ? $product->stocks->where('warehouse_id', $warehouseId)->sum('quantity')
                    : $product->stocks->sum('quantity'));
            $sold = $unitsSold[$product->id] ?? null;
            return [
                'id'            => $product->id,
                'name'          => $product->name,
                'sku'           => $product->sku,
                'category'      => $product->category?->name,
                'current_stock' => $currentStock,
                'reorder_level' => $product->reorder_level,
                'units_sold'    => $sold?->units_sold ?? 0,
                'revenue'       => $sold?->revenue ?? 0,
                'stock_value'   => $values->get($product->id)['cost_value'] ?? 0.0,
                'is_low_stock'  => $product->track_stock && $currentStock > 0 && $currentStock <= $product->reorder_level,
                'is_out'        => $product->track_stock && $currentStock <= 0,
            ];
        })->sortBy([
            ['category', 'asc'],
            ['name', 'asc'],
        ])->values();

        return $this->success([
            'from'              => $from,
            'to'                => $to,
            'products'          => $data,
            'total_stock_value' => $data->sum('stock_value'),
            'low_stock_count'   => $data->where('is_low_stock', true)->count(),
            'out_of_stock'      => $data->where('is_out', true)->count(),
        ]);
    }

    /** GET /reports/daily/pdf */
    public function dailyPdf(Request $request)
    {
        $date = $request->date ?? ShopTime::today();
        $data = json_decode($this->dailyReport($request)->getContent(), true)['data'] ?? [];
        $pdf  = Pdf::loadView('reports.daily', compact('data', 'date'))->setPaper('a4');
        return $pdf->download("daily-report-{$date}.pdf");
    }

    /** GET /reports/monthly/pdf */
    public function monthlyPdf(Request $request)
    {
        $month = $request->month ?? ShopTime::now()->format('Y-m');
        $data  = json_decode($this->monthlyReport($request)->getContent(), true)['data'] ?? [];
        $pdf   = Pdf::loadView('reports.monthly', compact('data', 'month'))->setPaper('a4');
        return $pdf->download("monthly-report-{$month}.pdf");
    }

    /**
     * Category report: revenue, units, cost and margin per product category
     * for a date range, from completed sale lines. Products with no category
     * are grouped under "Uncategorised".
     */
    public function categoryReport(Request $request): \Illuminate\Http\JsonResponse
    {
        $request->validate(['date_from' => 'required|date', 'date_to' => 'required|date|after_or_equal:date_from']);
        $branchId = $this->effectiveBranchId($request);
        $businessType = $this->effectiveBusinessType($request);

        $rows = DB::table('sale_items')
            ->join('sales', 'sales.id', '=', 'sale_items.sale_id')
            ->join('products', 'products.id', '=', 'sale_items.product_id')
            ->leftJoin('categories', 'categories.id', '=', 'products.category_id')
            ->whereIn('sales.status', Sale::REVENUE_STATUSES)
            ->when($branchId, fn($q) => $q->where('sales.branch_id', $branchId))
            ->when($businessType, fn($q) => $this->scopeSalesToBusinessType($q, $businessType, 'sales'))
            ->whereShopDays('sales.completed_at', $request->date_from, $request->date_to)
            ->groupBy('products.category_id', 'categories.name')
            ->selectRaw('products.category_id, categories.name, COUNT(DISTINCT sales.id) as transactions, SUM(sale_items.quantity) as units, SUM(sale_items.total) as revenue, SUM(sale_items.quantity * sale_items.cost_price) as cost')
            ->get();

        $totalRevenue = (float) $rows->sum('revenue');

        $data = $rows->map(function ($r) use ($totalRevenue) {
            $revenue = (float) $r->revenue;
            $cost    = (float) $r->cost;
            return [
                'category_id'  => $r->category_id,
                'name'         => $r->name ?? 'Uncategorised',
                'transactions' => (int) $r->transactions,
                'units'        => (float) $r->units,
                'revenue'      => $revenue,
                'cost'         => $cost,
                'profit'       => round($revenue - $cost, 2),
                'margin_pct'   => $revenue > 0 ? round(($revenue - $cost) / $revenue * 100, 1) : 0,
                'share_pct'    => $totalRevenue > 0 ? round($revenue / $totalRevenue * 100, 1) : 0,
            ];
        })->sortByDesc('revenue')->values();

        return $this->success($data);
    }

    /**
     * Cashier Activity report: completed-sale revenue plus refunds, voids, and
     * shift-end closures per cashier for a date range — so admins can see the
     * full picture, not just revenue.
     */
    public function cashierPerformance(Request $request): \Illuminate\Http\JsonResponse
    {
        $request->validate(['date_from' => 'required|date', 'date_to' => 'required|date']);
        $branchId = $this->effectiveBranchId($request);
        $businessType = $this->effectiveBusinessType($request);

        $sales = DB::table('sales')
            ->join('users', 'users.id', '=', 'sales.user_id')
            ->whereIn('sales.status', Sale::REVENUE_STATUSES)
            ->when($branchId, fn($q) => $q->where('sales.branch_id', $branchId))
            ->when($businessType, fn($q) => $this->scopeSalesToBusinessType($q, $businessType, 'sales'))
            ->whereShopDays('sales.completed_at', $request->date_from, $request->date_to)
            ->groupBy('sales.user_id', 'users.name')
            ->selectRaw('sales.user_id, users.name, COUNT(*) as transactions, SUM(sales.total) as revenue, AVG(sales.total) as avg_sale')
            ->get()
            ->keyBy('user_id');

        $voids = DB::table('sales')
            ->where('status', 'voided')
            ->when($branchId, fn($q) => $q->where('branch_id', $branchId))
            ->when($businessType, fn($q) => $this->scopeSalesToBusinessType($q, $businessType))
            ->whereShopDays('updated_at', $request->date_from, $request->date_to)
            ->groupBy('user_id')
            ->selectRaw('user_id, COUNT(*) as void_count')
            ->pluck('void_count', 'user_id');

        $refunds = DB::table('refunds')
            ->join('sales', 'sales.id', '=', 'refunds.sale_id')
            ->where('refunds.status', 'completed')
            ->when($branchId, fn($q) => $q->where('sales.branch_id', $branchId))
            ->when($businessType, fn($q) => $this->scopeSalesToBusinessType($q, $businessType, 'sales'))
            ->whereShopDays('refunds.created_at', $request->date_from, $request->date_to)
            ->groupBy('refunds.user_id')
            ->selectRaw('refunds.user_id, COUNT(*) as refund_count, SUM(refunds.amount) as refund_amount')
            ->get()
            ->keyBy('user_id');

        $shiftEnds = DB::table('shift_ends')
            ->when($branchId, fn($q) => $q->where('branch_id', $branchId))
            ->whereShopDays('shift_end', $request->date_from, $request->date_to)
            ->groupBy('user_id')
            ->selectRaw("user_id, COUNT(*) as shifts_closed, SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) as shifts_pending_approval")
            ->get()
            ->keyBy('user_id');

        // Union of every user_id that appears anywhere, so a cashier with only
        // refunds/voids/shift-ends (no completed sales) still shows up.
        $userIds = collect()
            ->merge($sales->keys())
            ->merge($voids->keys())
            ->merge($refunds->keys())
            ->merge($shiftEnds->keys())
            ->unique()
            ->values();

        $userNames = DB::table('users')->whereIn('id', $userIds)->pluck('name', 'id');

        $data = $userIds->map(function ($userId) use ($sales, $voids, $refunds, $shiftEnds, $userNames) {
            $s  = $sales->get($userId);
            $r  = $refunds->get($userId);
            $se = $shiftEnds->get($userId);
            return [
                'user_id'                 => $userId,
                'name'                    => $s->name ?? $userNames->get($userId),
                'transactions'            => (int) ($s->transactions ?? 0),
                'revenue'                 => (float) ($s->revenue ?? 0),
                'avg_sale'                => (float) ($s->avg_sale ?? 0),
                'voids'                   => (int) ($voids->get($userId) ?? 0),
                'refund_count'            => (int) ($r->refund_count ?? 0),
                'refund_amount'           => (float) ($r->refund_amount ?? 0),
                'shifts_closed'           => (int) ($se->shifts_closed ?? 0),
                'shifts_pending_approval' => (int) ($se->shifts_pending_approval ?? 0),
            ];
        })->sortByDesc('revenue')->values();

        return $this->success($data);
    }

    public function lowStock(Request $request): \Illuminate\Http\JsonResponse
    {
        $branchId = $this->effectiveBranchId($request);
        $businessType = $this->effectiveBusinessType($request);

        // Aggregate stock per product and filter in SQL instead of loading every
        // active product's full stock history into PHP and reducing it there —
        // mirrors the same SUM/threshold logic dashboard() already does in SQL.
        $products = \App\Models\Product::query()
            ->select('products.id', 'products.name', 'products.sku', 'products.reorder_level')
            ->selectRaw('COALESCE(SUM(stocks.quantity), 0) as stock')
            ->leftJoin('stocks', 'stocks.product_id', '=', 'products.id')
            ->where('products.is_active', true)
            ->when($branchId, fn($q) => $q->where('products.branch_id', $branchId))
            ->when($businessType, fn($q) => $this->scopeProductsToBusinessType($q, $businessType))
            ->groupBy('products.id', 'products.name', 'products.sku', 'products.reorder_level')
            // reorder_point/alert_threshold are unused, always-default columns —
            // reorder_level is the one every other report/page in the app actually
            // reads and lets the user customize per product.
            // CASE WHEN instead of GREATEST()/MAX(a,b) — this app runs on
            // SQLite (offline), Postgres, and MySQL/MariaDB, and only CASE WHEN
            // is portable across all three for a scalar "at least 1" floor.
            ->havingRaw('COALESCE(SUM(stocks.quantity), 0) <= CASE WHEN products.reorder_level > 1 THEN products.reorder_level ELSE 1 END')
            ->get()
            ->map(fn($p) => [
                'id'            => $p->id,
                'name'          => $p->name,
                'sku'           => $p->sku,
                'stock'         => (float) $p->stock,
                'reorder_level' => $p->reorder_level ?? 0,
            ]);

        return $this->success($products);
    }

    public function vatReport(Request $request): \Illuminate\Http\JsonResponse
    {
        // Every sibling report method scopes a non-admin to their own branch via
        // effectiveBranchId() — this one didn't, so a non-admin could see every
        // branch's VAT/tax data instead of just their own.
        $branchId = $this->effectiveBranchId($request);
        $businessType = $this->effectiveBusinessType($request);
        $from = $request->from ?? ShopTime::now()->startOfMonth()->toDateString();
        $to   = $request->to   ?? ShopTime::today();

        $sales = Sale::revenueCounted()
            ->when($branchId, fn($q) => $q->where('branch_id', $branchId))
            ->when($businessType, fn($q) => $this->scopeSalesToBusinessType($q, $businessType))
            ->whereShopDays('completed_at', $from, $to)
            ->selectRaw(ShopTime::dateSql('completed_at') . ' as date, SUM(tax_amount) as vat_collected, SUM(total) as gross_total, COUNT(*) as sale_count')
            ->groupByRaw(ShopTime::dateSql('completed_at'))
            ->orderBy('date')
            ->get()
            ->map(function ($row) {
                $row->vat_collected = (float) $row->vat_collected;
                $row->gross_total = (float) $row->gross_total;
                $row->sale_count = (int) $row->sale_count;
                return $row;
            });

        $totals = [
            'total_vat'   => (float) $sales->sum('vat_collected'),
            'gross_total' => (float) $sales->sum('gross_total'),
            'sale_count'  => (int) $sales->sum('sale_count'),
        ];

        return $this->success(['rows' => $sales, 'totals' => $totals, 'from' => $from, 'to' => $to]);
    }

    /**
     * GET /reports/financial-summary
     * Returns P&L in the standard format:
     * Sales → Less CoS → Gross Profit → %GP → Less Deductions (VAT, then costs) → Profit B/d
     * Supports period=daily|weekly|monthly and date/month params.
     */
    public function financialSummary(Request $request): \Illuminate\Http\JsonResponse|\Symfony\Component\HttpFoundation\StreamedResponse
    {
        $period   = $request->period ?? 'daily';
        $branchId = $this->effectiveBranchId($request);
        $businessType = $this->effectiveBusinessType($request);

        if ($period === 'monthly') {
            $month = $request->month ?? ShopTime::now()->format('Y-m');
            [$year, $mon] = explode('-', $month);
            $from = "{$year}-{$mon}-01";
            $to   = date('Y-m-t', strtotime($from));
        } elseif ($period === 'weekly') {
            // Previous 7 days (inclusive of the end date), not a calendar week.
            $to   = $request->date_to   ?? $request->date ?? ShopTime::today();
            $from = $request->date_from ?? date('Y-m-d', strtotime($to . ' -6 days'));
        } else {
            $from = $request->date_from ?? $request->date ?? ShopTime::today();
            $to   = $request->date_to   ?? $request->date ?? ShopTime::today();
        }

        $sales = Sale::revenueCounted()
            ->when($branchId, fn($q) => $q->where('branch_id', $branchId))
            ->when($businessType, fn($q) => $this->scopeSalesToBusinessType($q, $businessType))
            ->whereShopDays('completed_at', $from, $to)
            ->get(['id', 'total', 'discount_amount', 'tax_amount', 'user_id', 'completed_at']);

        $costs   = OperatingCosts::forPeriod($branchId, $from, $to);
        $refunds = $this->refundsFor($branchId, $businessType, $from, $to);

        $revenue = (float) $sales->sum('total');
        $cogs    = $this->calculateCogs($sales->pluck('id')) - $refunds['cost'];

        // Payment breakdown
        $paymentBreakdown = DB::table('sale_payments')
            ->join('sales', 'sales.id', '=', 'sale_payments.sale_id')
            ->whereIn('sales.status', Sale::REVENUE_STATUSES)
            ->when($branchId, fn($q) => $q->where('sales.branch_id', $branchId))
            ->when($businessType, fn($q) => $this->scopeSalesToBusinessType($q, $businessType, 'sales'))
            ->whereShopDays('sales.completed_at', $from, $to)
            ->groupBy('sale_payments.method')
            ->selectRaw('sale_payments.method, SUM(sale_payments.amount) as total')
            ->get()
            ->map(fn($row) => ['method' => $row->method, 'total' => (float) $row->total])
            ->keyBy('method');

        $vat         = $this->vatFor($branchId, $businessType, $from, $to, $refunds);
        $grossProfit = $revenue - $refunds['amount'] - $cogs;
        $netProfit   = $grossProfit - $vat['total'] - $costs['total'];
        $gpPercent   = $revenue > 0 ? round(($grossProfit / $revenue) * 100, 2) : 0;

        // Daily breakdown for charts
        $dailyBreakdown = $sales->groupBy(fn($s) => ShopTime::local($s->completed_at)->toDateString())
            ->map(fn($g, $d) => ['date' => $d, 'transactions' => $g->count(), 'revenue' => $g->sum('total')])
            ->values()->sortBy('date')->values();

        if ($request->export === 'csv') {
            return $this->exportFinancialCsv($from, $to, $revenue, $refunds['amount'], $cogs, $grossProfit, $gpPercent, $costs, $netProfit, $vat, $dailyBreakdown);
        }

        return $this->success([
            'period'            => $period,
            'from'              => $from,
            'to'                => $to,
            // P&L lines matching the required format
            'sales'             => $revenue,
            'less_refunds'      => $refunds['amount'],
            'less_cost_of_sales'=> $cogs,
            'gross_profit'      => $grossProfit,
            'gp_percent'        => $gpPercent,
            'less_vat'          => $vat['total'],
            'less_deductions'   => $vat['total'] + $costs['total'],
            'less_expenses'     => $costs['expenses'],
            'less_salaries'     => $costs['salaries'],
            'less_rent_paid'    => $costs['rent'],
            'profit_bd'         => $netProfit,
            // Additional detail
            'total_transactions'=> $sales->count(),
            'total_discount'    => $sales->sum('discount_amount'),
            'total_tax'         => $sales->sum('tax_amount'),
            'vat'               => $vat,
            'payment_breakdown' => $paymentBreakdown,
            'daily_breakdown'   => $dailyBreakdown,
        ]);
    }

    /**
     * GET /reports/branch-comparison — admin-only (route-gated). Deliberately
     * does NOT call effectiveBranchId(); it spans every branch on purpose so
     * an admin can see at a glance which branch is doing well, same style P&L
     * as financialSummary() above but one row per branch instead of per day.
     */
    public function branchComparison(Request $request): \Illuminate\Http\JsonResponse
    {
        $from = $request->date_from ?? ShopTime::now()->startOfMonth()->toDateString();
        $to   = $request->date_to   ?? ShopTime::today();

        $costsByBranch   = OperatingCosts::byBranch($from, $to);
        $refundsByBranch = $this->refundsByBranch(null, $from, $to);

        $rows = Branch::orderBy('name')->get()->map(function (Branch $branch) use ($from, $to, $costsByBranch, $refundsByBranch) {
            $sales = Sale::revenueCounted()
                ->where('branch_id', $branch->id)
                ->whereShopDays('completed_at', $from, $to)
                ->get(['id', 'total', 'tax_amount']);

            $refunds = $refundsByBranch->get($branch->id, ['amount' => 0.0, 'cost' => 0.0, 'vat' => 0.0]);
            $revenue = (float) $sales->sum('total');
            $cogs    = $this->calculateCogs($sales->pluck('id')) - $refunds['cost'];
            $costs = $costsByBranch->get($branch->id, OperatingCosts::none());

            $vat         = SalesVat::figures((float) $sales->sum('tax_amount'), $refunds['vat'], $revenue - $refunds['amount'])['total'];
            $grossProfit = $revenue - $refunds['amount'] - $cogs;
            $netProfit   = $grossProfit - $vat - $costs['total'];

            return [
                'branch_id'          => $branch->id,
                'branch_name'        => $branch->name,
                'revenue'            => $revenue,
                'refunds'            => $refunds['amount'],
                'gross_profit'       => $grossProfit,
                'gp_percent'         => $revenue > 0 ? round(($grossProfit / $revenue) * 100, 2) : 0,
                'vat'                => $vat,
                'expenses'           => $costs['expenses'],
                'salaries'           => $costs['salaries'],
                'rent_paid'          => $costs['rent'],
                'total_deductions'   => $costs['total'],
                'net_profit'         => $netProfit,
                'transaction_count'  => $sales->count(),
            ];
        })->sortByDesc('revenue')->values();

        $totals = [
            'revenue'           => (float) $rows->sum('revenue'),
            'refunds'           => (float) $rows->sum('refunds'),
            'gross_profit'      => (float) $rows->sum('gross_profit'),
            'vat'               => (float) $rows->sum('vat'),
            'expenses'          => (float) $rows->sum('expenses'),
            'salaries'          => (float) $rows->sum('salaries'),
            'rent_paid'         => (float) $rows->sum('rent_paid'),
            'total_deductions'  => (float) $rows->sum('total_deductions'),
            'net_profit'        => (float) $rows->sum('net_profit'),
            'transaction_count' => (int) $rows->sum('transaction_count'),
        ];

        return $this->success(['rows' => $rows, 'totals' => $totals, 'from' => $from, 'to' => $to]);
    }

    /** GET /reports/daily/csv */
    public function dailyCsv(Request $request)
    {
        $date     = $request->date ?? ShopTime::today();
        $branchId = $this->effectiveBranchId($request);
        $businessType = $this->effectiveBusinessType($request);

        $sales = Sale::revenueCounted()
            ->when($branchId, fn($q) => $q->where('branch_id', $branchId))
            ->when($businessType, fn($q) => $this->scopeSalesToBusinessType($q, $businessType))
            ->whereShopDays('completed_at', $date, $date)
            ->with('cashier:id,name', 'items')
            ->get();

        $headers = [
            'Content-Type'        => 'text/csv',
            'Content-Disposition' => "attachment; filename=\"daily-sales-{$date}.csv\"",
            'Cache-Control'       => 'no-cache',
        ];

        $costs       = OperatingCosts::forPeriod($branchId, $date, $date);
        $refunds     = $this->refundsFor($branchId, $businessType, $date, $date);
        $cogs        = $this->calculateCogs($sales->pluck('id')) - $refunds['cost'];
        $revenue     = (float) $sales->sum('total');
        $vat         = $this->vatFor($branchId, $businessType, $date, $date, $refunds);
        $grossProfit = $revenue - $refunds['amount'] - $cogs;
        $netProfit   = $grossProfit - $vat['total'] - $costs['total'];

        $callback = function () use ($sales, $date, $revenue, $refunds, $cogs, $grossProfit, $costs, $netProfit, $vat) {
            $f = fopen('php://output', 'w');
            // P&L Summary
            fputcsv($f, ["DAILY SALES REPORT - {$date}"]);
            fputcsv($f, []);
            fputcsv($f, ['Sales', number_format($revenue, 2)]);
            fputcsv($f, ['Less Refunds', number_format($refunds['amount'], 2)]);
            fputcsv($f, ['Less Cost of Sales', number_format($cogs, 2)]);
            fputcsv($f, ['Gross Profit', number_format($grossProfit, 2)]);
            fputcsv($f, ['% GP', $revenue > 0 ? round(($grossProfit / $revenue) * 100, 2) . '%' : '0%']);
            $this->writeDeductionRows($f, $costs, $vat);
            fputcsv($f, ['Profit B/d', number_format($netProfit, 2)]);
            fputcsv($f, []);
            $this->writeVatRows($f, $vat);
            fputcsv($f, []);
            // Transaction detail
            fputcsv($f, ['Reference', 'Cashier', 'Time', 'Items', 'Discount', 'Tax', 'Total']);
            foreach ($sales as $s) {
                fputcsv($f, [
                    $s->reference,
                    $s->cashier?->name ?? '',
                    ShopTime::local($s->completed_at)->format('H:i'),
                    $s->items->count(),
                    $s->discount_amount,
                    $s->tax_amount,
                    $s->total,
                ]);
            }
            fclose($f);
        };

        return response()->stream($callback, 200, $headers);
    }

    /** GET /reports/monthly/csv */
    public function monthlyCsv(Request $request)
    {
        $month    = $request->month ?? ShopTime::now()->format('Y-m');
        $branchId = $this->effectiveBranchId($request);
        $businessType = $this->effectiveBusinessType($request);
        [$year, $mon] = explode('-', $month);
        $from = "{$year}-{$mon}-01";
        $to   = date('Y-m-t', strtotime($from));

        $sales = Sale::revenueCounted()
            ->when($branchId, fn($q) => $q->where('branch_id', $branchId))
            ->when($businessType, fn($q) => $this->scopeSalesToBusinessType($q, $businessType))
            ->whereShopDays('completed_at', $from, $to)
            ->with('cashier:id,name')
            ->get();

        $costs    = OperatingCosts::forPeriod($branchId, $from, $to);
        $refunds  = $this->refundsFor($branchId, $businessType, $from, $to);
        $cogs     = $this->calculateCogs($sales->pluck('id')) - $refunds['cost'];
        $revenue  = (float) $sales->sum('total');
        $vat      = $this->vatFor($branchId, $businessType, $from, $to, $refunds);
        $gross    = $revenue - $refunds['amount'] - $cogs;
        $net      = $gross - $vat['total'] - $costs['total'];

        $dailyBreakdown = $sales->groupBy(fn($s) => ShopTime::local($s->completed_at)->toDateString())
            ->map(fn($g, $d) => ['date' => $d, 'transactions' => $g->count(), 'revenue' => $g->sum('total')])
            ->values()->sortBy('date')->values();

        $headers = [
            'Content-Type'        => 'text/csv',
            'Content-Disposition' => "attachment; filename=\"monthly-report-{$month}.csv\"",
            'Cache-Control'       => 'no-cache',
        ];

        $callback = function () use ($month, $from, $to, $revenue, $refunds, $cogs, $gross, $costs, $net, $vat, $dailyBreakdown) {
            $f = fopen('php://output', 'w');
            fputcsv($f, ["MONTHLY SALES REPORT - {$month} ({$from} to {$to})"]);
            fputcsv($f, []);
            fputcsv($f, ['Sales', number_format($revenue, 2)]);
            fputcsv($f, ['Less Refunds', number_format($refunds['amount'], 2)]);
            fputcsv($f, ['Less Cost of Sales', number_format($cogs, 2)]);
            fputcsv($f, ['Gross Profit', number_format($gross, 2)]);
            fputcsv($f, ['% GP', $revenue > 0 ? round(($gross / $revenue) * 100, 2) . '%' : '0%']);
            $this->writeDeductionRows($f, $costs, $vat);
            fputcsv($f, ['Profit B/d', number_format($net, 2)]);
            fputcsv($f, []);
            $this->writeVatRows($f, $vat);
            fputcsv($f, []);
            fputcsv($f, ['Date', 'Transactions', 'Revenue']);
            foreach ($dailyBreakdown as $d) {
                fputcsv($f, [$d['date'], $d['transactions'], $d['revenue']]);
            }
            fclose($f);
        };

        return response()->stream($callback, 200, $headers);
    }

    /** GET /reports/branch-consolidation — all branches P&L side by side */
    public function branchConsolidation(Request $request): \Illuminate\Http\JsonResponse
    {
        $from = $request->date_from ?? ShopTime::now()->startOfMonth()->toDateString();
        $to   = $request->date_to   ?? ShopTime::today();
        $businessType = $this->effectiveBusinessType($request);

        $branches = Branch::all();

        // Three grouped queries (revenue+transactions, COGS, expenses) instead of
        // 1 + 3-per-branch — this used to run 1+3N queries, scaling linearly with
        // branch count. Grouping by branch_id here scales with data volume, not N.
        $revenueByBranch = Sale::revenueCounted()
            ->when($businessType, fn($q) => $this->scopeSalesToBusinessType($q, $businessType))
            ->whereShopDays('completed_at', $from, $to)
            ->groupBy('branch_id')
            ->selectRaw('branch_id, SUM(total) as revenue, SUM(tax_amount) as vat, COUNT(*) as transactions')
            ->get()->keyBy('branch_id');

        $cogsByBranch = SaleItem::join('sales', 'sales.id', '=', 'sale_items.sale_id')
            ->whereIn('sales.status', Sale::REVENUE_STATUSES)
            ->when($businessType, fn($q) => $this->scopeSalesToBusinessType($q, $businessType, 'sales'))
            ->whereShopDays('sales.completed_at', $from, $to)
            ->groupBy('sales.branch_id')
            ->selectRaw('sales.branch_id, SUM(sale_items.cost_price * sale_items.quantity) as cogs')
            ->get()->keyBy('branch_id');

        $costsByBranch   = OperatingCosts::byBranch($from, $to);
        $refundsByBranch = $this->refundsByBranch($businessType, $from, $to);

        $result = [];
        foreach ($branches as $branch) {
            $refunds      = $refundsByBranch->get($branch->id, ['amount' => 0.0, 'cost' => 0.0, 'vat' => 0.0]);
            $revenue      = (float) ($revenueByBranch->get($branch->id)->revenue ?? 0);
            $transactions = (int) ($revenueByBranch->get($branch->id)->transactions ?? 0);
            $cogs         = (float) ($cogsByBranch->get($branch->id)->cogs ?? 0) - $refunds['cost'];
            $costs        = $costsByBranch->get($branch->id, OperatingCosts::none());

            $vat   = SalesVat::figures((float) ($revenueByBranch->get($branch->id)->vat ?? 0), $refunds['vat'], $revenue - $refunds['amount'])['total'];
            $gross = $revenue - $refunds['amount'] - $cogs;
            $net   = $gross - $vat - $costs['total'];

            $result[] = [
                'branch_id'    => $branch->id,
                'branch_name'  => $branch->name,
                'sales'        => round($revenue, 2),
                'refunds'      => round($refunds['amount'], 2),
                'cogs'         => round($cogs, 2),
                'gross_profit' => round($gross, 2),
                'gp_percent'   => $revenue > 0 ? round(($gross / $revenue) * 100, 2) : 0,
                'vat'          => round($vat, 2),
                'expenses'     => round($costs['expenses'], 2),
                'salaries'     => round($costs['salaries'], 2),
                'rent_paid'    => round($costs['rent'], 2),
                'total_deductions' => round($costs['total'], 2),
                'net_profit'   => round($net, 2),
                'transactions' => $transactions,
            ];
        }

        $totals = [
            'sales'        => round(array_sum(array_column($result, 'sales')), 2),
            'refunds'      => round(array_sum(array_column($result, 'refunds')), 2),
            'cogs'         => round(array_sum(array_column($result, 'cogs')), 2),
            'gross_profit' => round(array_sum(array_column($result, 'gross_profit')), 2),
            'vat'          => round(array_sum(array_column($result, 'vat')), 2),
            'expenses'     => round(array_sum(array_column($result, 'expenses')), 2),
            'salaries'     => round(array_sum(array_column($result, 'salaries')), 2),
            'rent_paid'    => round(array_sum(array_column($result, 'rent_paid')), 2),
            'total_deductions' => round(array_sum(array_column($result, 'total_deductions')), 2),
            'net_profit'   => round(array_sum(array_column($result, 'net_profit')), 2),
            'transactions' => array_sum(array_column($result, 'transactions')),
        ];

        return $this->success(compact('result', 'totals', 'from', 'to') + ['branches' => $result]);
    }

    /** "Less ..." lines of a P&L CSV between Gross Profit and Profit B/d: each deduction on its own line, then their total. */
    private function writeDeductionRows($f, array $costs, array $vat): void
    {
        fputcsv($f, ['Less VAT', number_format($vat['total'], 2)]);
        fputcsv($f, ['Less Expenses', number_format($costs['expenses'], 2)]);
        fputcsv($f, ['Less Salaries', number_format($costs['salaries'], 2)]);
        fputcsv($f, ['Less Rent Paid', number_format($costs['rent'], 2)]);
        fputcsv($f, ['Total Deductions', number_format($vat['total'] + $costs['total'], 2)]);
    }

    /** The VAT lines of a report's CSV, under its profit and loss. */
    private function writeVatRows($f, array $vat): void
    {
        fputcsv($f, ['VAT on Sales', number_format($vat['sales'], 2)]);
        fputcsv($f, ['Less VAT on Refunds', number_format($vat['refunds'], 2)]);
        fputcsv($f, ['VAT Total', number_format($vat['total'], 2)]);
        fputcsv($f, ['Sales before VAT', number_format($vat['net_sales'], 2)]);
    }

    private function exportFinancialCsv($from, $to, $revenue, $refunds, $cogs, $grossProfit, $gpPercent, array $costs, $netProfit, array $vat, $dailyBreakdown)
    {
        $headers = [
            'Content-Type'        => 'text/csv',
            'Content-Disposition' => "attachment; filename=\"financial-report-{$from}-to-{$to}.csv\"",
            'Cache-Control'       => 'no-cache',
        ];

        $callback = function () use ($from, $to, $revenue, $refunds, $cogs, $grossProfit, $gpPercent, $costs, $netProfit, $vat, $dailyBreakdown) {
            $f = fopen('php://output', 'w');
            fputcsv($f, ["FINANCIAL REPORT ({$from} to {$to})"]);
            fputcsv($f, []);
            fputcsv($f, ['Item', 'Amount']);
            fputcsv($f, ['Sales', number_format($revenue, 2)]);
            fputcsv($f, ['Less Refunds', number_format($refunds, 2)]);
            fputcsv($f, ['Less Cost of Sales', number_format($cogs, 2)]);
            fputcsv($f, ['Gross Profit', number_format($grossProfit, 2)]);
            fputcsv($f, ['% GP', $gpPercent . '%']);
            $this->writeDeductionRows($f, $costs, $vat);
            fputcsv($f, ['Profit B/d', number_format($netProfit, 2)]);
            fputcsv($f, []);
            $this->writeVatRows($f, $vat);
            fputcsv($f, []);
            fputcsv($f, ['Daily Breakdown']);
            fputcsv($f, ['Date', 'Transactions', 'Revenue']);
            foreach ($dailyBreakdown as $d) {
                fputcsv($f, [$d['date'], $d['transactions'], $d['revenue']]);
            }
            fclose($f);
        };

        return response()->stream($callback, 200, $headers);
    }

    // ── Restaurant / operations reports ─────────────────────────────────────

    /**
     * Revenue-counted sales in [from, to], scoped to the caller's branch and shop.
     * Columns are table-qualified because callers join users, which has its
     * own business_type column.
     */
    private function scopedSales(Request $request, string $from, string $to)
    {
        $branchId = $this->effectiveBranchId($request);
        $businessType = $this->effectiveBusinessType($request);

        return Sale::whereIn('sales.status', Sale::REVENUE_STATUSES)
            ->when($branchId, fn($q) => $q->where('sales.branch_id', $branchId))
            ->when($businessType, fn($q) => $this->scopeSalesToBusinessType($q, $businessType, 'sales'))
            ->whereShopDays('sales.completed_at', $from, $to);
    }

    /** Voided sales whose void happened in [from, to], same scoping as scopedSales(). */
    private function scopedVoids(Request $request, string $from, string $to)
    {
        $branchId = $this->effectiveBranchId($request);
        $businessType = $this->effectiveBusinessType($request);

        return Sale::where('sales.status', 'voided')
            ->when($branchId, fn($q) => $q->where('sales.branch_id', $branchId))
            ->when($businessType, fn($q) => $this->scopeSalesToBusinessType($q, $businessType, 'sales'))
            ->whereShopDays('sales.voided_at', $from, $to);
    }

    /**
     * Money actually kept per payment method. sale_payments.amount is what was
     * *tendered*, so a cash payment includes the customer's change — take each
     * sale's change_due back off its cash payments. Returns [byMethod, byDay].
     */
    private function netPayments($sales): array
    {
        $byMethod = [];
        $byDay = [];
        foreach ($sales as $sale) {
            $change = (float) $sale->change_due;
            $day = $sale->completed_at ? ShopTime::local($sale->completed_at)->toDateString() : null;
            foreach ($sale->payments as $payment) {
                $amount = (float) $payment->amount;
                if ($payment->method === 'cash' && $change > 0) {
                    $deduct = min($change, $amount);
                    $amount -= $deduct;
                    $change -= $deduct;
                }
                $m = $payment->method;
                $byMethod[$m] ??= ['method' => $m, 'amount' => 0.0, 'transactions' => 0];
                $byMethod[$m]['amount'] += $amount;
                $byMethod[$m]['transactions']++;
                if ($day) {
                    $byDay[$day] ??= ['date' => $day];
                    $byDay[$day][$m] = ($byDay[$day][$m] ?? 0) + $amount;
                }
            }
        }
        ksort($byDay);
        $byMethod = collect($byMethod)->sortByDesc('amount')->values()->all();
        return [$byMethod, array_values($byDay)];
    }

    /** Sales grouped by table (orders with no table count as Walk-in). */
    public function salesByTable(Request $request): \Illuminate\Http\JsonResponse
    {
        $request->validate(['date_from' => 'required|date', 'date_to' => 'required|date']);
        $tableExpr = "COALESCE(NULLIF(table_number, ''), 'Walk-in')";

        $rows = $this->scopedSales($request, $request->date_from, $request->date_to)
            ->selectRaw("{$tableExpr} as table_name, COUNT(*) as transactions, SUM(total) as revenue, AVG(total) as avg_sale, SUM(discount_amount) as discounts")
            // By the alias, not the expression again: MariaDB (the offline
            // install) doesn't see a repeated COALESCE(...) as the same
            // expression and rejects the query under ONLY_FULL_GROUP_BY.
            ->groupBy('table_name')
            ->orderByDesc('revenue')
            ->get()
            ->map(fn($r) => [
                'table'        => $r->table_name,
                'transactions' => (int) $r->transactions,
                'revenue'      => (float) $r->revenue,
                'avg_sale'     => (float) $r->avg_sale,
                'discounts'    => (float) $r->discounts,
            ]);

        return $this->success($rows);
    }

    /** Sales grouped by the staff member who rang them up (the waiter on a restaurant till). */
    public function salesByWaiter(Request $request): \Illuminate\Http\JsonResponse
    {
        $request->validate(['date_from' => 'required|date', 'date_to' => 'required|date']);
        $sales = $this->scopedSales($request, $request->date_from, $request->date_to);
        // The waiter assigned to the table/order; sales from before waiters were
        // tracked (or counter sales with none) fall back to whoever rang them up.
        $staff = 'COALESCE(sales.waiter_id, sales.user_id)';

        $rows = (clone $sales)
            ->join('users', 'users.id', '=', DB::raw($staff))
            ->groupByRaw("{$staff}, users.name")
            ->selectRaw("{$staff} as user_id, users.name, COUNT(*) as transactions, SUM(sales.total) as revenue, AVG(sales.total) as avg_sale, SUM(sales.discount_amount) as discounts, COUNT(DISTINCT NULLIF(sales.table_number, '')) as tables_served")
            ->get()
            ->keyBy('user_id');

        $itemsSold = SaleItem::whereIn('sale_id', (clone $sales)->select('sales.id'))
            ->join('sales', 'sales.id', '=', 'sale_items.sale_id')
            ->groupByRaw($staff)
            ->selectRaw("{$staff} as user_id, SUM(sale_items.quantity) as qty")
            ->pluck('qty', 'user_id');

        // Voids are attributed to the order's waiter, not who voided it —
        // this is "how many of this waiter's orders got voided".
        $voids = $this->scopedVoids($request, $request->date_from, $request->date_to)
            ->groupByRaw($staff)
            ->selectRaw("{$staff} as user_id, COUNT(*) as void_count, SUM(sales.total) as void_amount")
            ->get()
            ->keyBy('user_id');

        $userIds = $rows->keys()->merge($voids->keys())->unique();
        $names = DB::table('users')->whereIn('id', $userIds)->pluck('name', 'id');

        $data = $userIds->map(fn($id) => [
            'user_id'       => $id,
            'name'          => $rows->get($id)->name ?? $names->get($id) ?? 'Unknown',
            'transactions'  => (int) ($rows->get($id)->transactions ?? 0),
            'revenue'       => (float) ($rows->get($id)->revenue ?? 0),
            'avg_sale'      => (float) ($rows->get($id)->avg_sale ?? 0),
            'discounts'     => (float) ($rows->get($id)->discounts ?? 0),
            'tables_served' => (int) ($rows->get($id)->tables_served ?? 0),
            'items_sold'    => (float) ($itemsSold->get($id) ?? 0),
            'voids'         => (int) ($voids->get($id)->void_count ?? 0),
            'void_amount'   => (float) ($voids->get($id)->void_amount ?? 0),
        ])->sortByDesc('revenue')->values();

        return $this->success($data);
    }

    /** Net takings per payment method, with a per-day breakdown. */
    public function paymentsReport(Request $request): \Illuminate\Http\JsonResponse
    {
        $request->validate(['date_from' => 'required|date', 'date_to' => 'required|date']);
        $sales = $this->scopedSales($request, $request->date_from, $request->date_to)
            ->with('payments:id,sale_id,method,amount')
            ->get(['id', 'completed_at', 'change_due', 'total']);

        [$byMethod, $byDay] = $this->netPayments($sales);

        return $this->success([
            'methods'      => $byMethod,
            'daily'        => $byDay,
            'total'        => (float) collect($byMethod)->sum('amount'),
            'sales_total'  => (float) $sales->sum('total'),
            'transactions' => $sales->count(),
        ]);
    }

    /**
     * GET /reports/tenders — every receipt in the period under the tender it
     * was paid with: one line per receipt per tender ("ZWG Swipe", "USD Cash"),
     * so a receipt paid two ways is under both, each with its own part. The
     * amount is shown as tendered (ZWG at the rate the till used) and in USD,
     * the currency every amount is kept in. Cash is net of change given back,
     * as on the Payment Report; a payment from before tills recorded their
     * currency (29 Nov 2026) was taken in USD.
     */
    public function tenderReport(Request $request): \Illuminate\Http\JsonResponse
    {
        $request->validate(['date_from' => 'required|date', 'date_to' => 'required|date']);
        $sales = $this->scopedSales($request, $request->date_from, $request->date_to)
            ->with(['payments:id,sale_id,method,amount,currency_code,exchange_rate', 'cashier:id,name'])
            ->orderBy('sales.completed_at')->orderBy('sales.id')
            ->get(['id', 'reference', 'user_id', 'status', 'completed_at', 'change_due', 'total']);

        $rows = [];
        foreach ($sales as $sale) {
            $change = (float) $sale->change_due;
            $at = $sale->completed_at ? ShopTime::local($sale->completed_at) : null;
            $lines = [];
            foreach ($sale->payments as $payment) {
                $usd = (float) $payment->amount;
                if ($payment->method === 'cash' && $change > 0) {
                    $deduct = min($change, $usd);
                    $usd -= $deduct;
                    $change -= $deduct;
                }
                if ($usd <= 0 && (float) $payment->amount > 0) {
                    continue; // all of it went back as change
                }
                $currency = $payment->currency_code ?: \App\Models\Currency::BASE;
                $rate = $payment->currency_code ? (float) ($payment->exchange_rate ?: 1) : 1.0;
                $key = $payment->method . '|' . $currency;
                // Two payments of one tender on a receipt are one line.
                $lines[$key] ??= ['method' => $payment->method, 'currency' => $currency, 'rate' => $rate, 'usd' => 0.0];
                $lines[$key]['usd'] += $usd;
            }
            foreach ($lines as $key => $line) {
                $rows[] = [
                    'sale_id'   => $sale->id,
                    'receipt'   => $sale->reference,
                    'date'      => $at?->toDateString(),
                    'time'      => $at?->format('H:i'),
                    'cashier'   => $sale->cashier?->name,
                    'status'    => $sale->status,
                    'tender'    => $key,
                    'method'    => $line['method'],
                    'currency'  => $line['currency'],
                    'rate'      => round($line['rate'], 6),
                    'amount'    => round($line['usd'] * $line['rate'], 2),
                    'usd'       => round($line['usd'], 6),
                    'split'     => count($lines) > 1,
                    'sale_total'=> round((float) $sale->total, 6),
                ];
            }
        }

        $tenders = collect($rows)->groupBy('tender')->map(fn ($lines, $key) => [
            'tender'   => $key,
            'method'   => $lines[0]['method'],
            'currency' => $lines[0]['currency'],
            'receipts' => $lines->count(),
            'amount'   => round($lines->sum('amount'), 2),
            'usd'      => round($lines->sum('usd'), 6),
        ])->sortByDesc('usd')->values();

        return $this->success([
            'rows'     => $rows,
            'tenders'  => $tenders,
            'receipts' => $sales->count(),
            'usd'      => round(collect($rows)->sum('usd'), 6),
        ]);
    }

    /** Side-by-side figures for two single days. */
    public function dayComparison(Request $request): \Illuminate\Http\JsonResponse
    {
        $request->validate(['date_a' => 'required|date', 'date_b' => 'required|date']);

        return $this->success([
            'a' => $this->daySnapshot($request, $request->date_a),
            'b' => $this->daySnapshot($request, $request->date_b),
        ]);
    }

    private function daySnapshot(Request $request, string $date): array
    {
        $sales = $this->scopedSales($request, $date, $date)
            ->with('payments:id,sale_id,method,amount')
            ->get(['id', 'completed_at', 'change_due', 'total', 'discount_amount']);
        [$byMethod] = $this->netPayments($sales);

        $hourly = array_fill(0, 24, 0.0);
        foreach ($sales as $sale) {
            if ($sale->completed_at) $hourly[ShopTime::local($sale->completed_at)->hour] += (float) $sale->total;
        }

        $saleIds = $sales->pluck('id');
        $voids = $this->scopedVoids($request, $date, $date);
        $revenue = (float) $sales->sum('total');
        $cogs = $this->calculateCogs($saleIds);

        $branchId = $this->effectiveBranchId($request);
        $businessType = $this->effectiveBusinessType($request);
        $refunds = (float) DB::table('refunds')
            ->join('sales', 'sales.id', '=', 'refunds.sale_id')
            ->where('refunds.status', 'completed')
            ->when($branchId, fn($q) => $q->where('sales.branch_id', $branchId))
            ->when($businessType, fn($q) => $this->scopeSalesToBusinessType($q, $businessType, 'sales'))
            ->whereShopDays('refunds.created_at', $date, $date)
            ->sum('refunds.amount');

        return [
            'date'         => $date,
            'revenue'      => $revenue,
            'transactions' => $sales->count(),
            'avg_sale'     => $sales->count() ? $revenue / $sales->count() : 0,
            'discounts'    => (float) $sales->sum('discount_amount'),
            'gross_profit' => $revenue - $cogs,
            'items_sold'   => (float) SaleItem::whereIn('sale_id', $saleIds)->sum('quantity'),
            'voids'        => (clone $voids)->count(),
            'void_amount'  => (float) (clone $voids)->sum('total'),
            'refunds'      => $refunds,
            'payments'     => $byMethod,
            'hourly'       => collect($hourly)->map(fn($v, $h) => ['hour' => $h, 'revenue' => $v])->values(),
            'top_products' => SaleItem::whereIn('sale_id', $saleIds)
                ->join('products', 'products.id', '=', 'sale_items.product_id')
                ->groupBy('products.id', 'products.name')
                ->selectRaw('products.name, SUM(sale_items.quantity) as qty, SUM(sale_items.total) as revenue')
                ->orderByDesc('revenue')->limit(5)->get()
                ->map(fn($p) => ['name' => $p->name, 'qty' => (float) $p->qty, 'revenue' => (float) $p->revenue]),
        ];
    }

    /** Every discounted sale and every void in the period, with per-staff totals. */
    public function discountsVoids(Request $request): \Illuminate\Http\JsonResponse
    {
        $request->validate(['date_from' => 'required|date', 'date_to' => 'required|date']);

        $discounted = $this->scopedSales($request, $request->date_from, $request->date_to)
            ->where('discount_amount', '>', 0)
            ->with('cashier:id,name')
            ->orderByDesc('completed_at')
            ->get()
            ->map(fn($s) => [
                'id'             => $s->id,
                'reference'      => $s->reference,
                'date'           => $s->completed_at ? ShopTime::local($s->completed_at)->toDateTimeString() : null,
                'staff'          => $s->cashier?->name ?? 'Unknown',
                'table'          => $s->table_number,
                'subtotal'       => (float) $s->subtotal,
                'discount'       => (float) $s->discount_amount,
                'discount_type'  => $s->discount_type,
                'discount_value' => (float) $s->discount_value,
                'coupon_code'    => $s->coupon_code,
                'total'          => (float) $s->total,
            ]);

        $voids = $this->scopedVoids($request, $request->date_from, $request->date_to)
            ->with('cashier:id,name', 'voidedBy:id,name')
            ->orderByDesc('voided_at')
            ->get()
            ->map(fn($s) => [
                'id'        => $s->id,
                'reference' => $s->reference,
                'sale_date' => $s->completed_at ? ShopTime::local($s->completed_at)->toDateTimeString() : null,
                'voided_at' => $s->voided_at ? ShopTime::local($s->voided_at)->toDateTimeString() : null,
                'rang_by'   => $s->cashier?->name ?? 'Unknown',
                // Voids from before void auditing existed have no voider recorded.
                'voided_by' => $s->voidedBy?->name,
                'reason'    => $s->void_reason,
                'table'     => $s->table_number,
                'total'     => (float) $s->total,
            ]);

        $byStaff = fn($rows, $key, $amountKey) => $rows->groupBy(fn($r) => $r[$key] ?? 'Not recorded')
            ->map(fn($g, $name) => ['name' => $name, 'count' => $g->count(), 'amount' => (float) $g->sum($amountKey)])
            ->sortByDesc('amount')->values();

        return $this->success([
            'discounts' => [
                'rows'     => $discounted,
                'total'    => (float) $discounted->sum('discount'),
                'count'    => $discounted->count(),
                'by_staff' => $byStaff($discounted, 'staff', 'discount'),
            ],
            'voids' => [
                'rows'     => $voids,
                'total'    => (float) $voids->sum('total'),
                'count'    => $voids->count(),
                'by_staff' => $byStaff($voids, 'voided_by', 'total'),
            ],
        ]);
    }
}
