<?php

namespace App\Http\Controllers\Api;

use App\Models\Sale;
use App\Models\SaleItem;
use App\Models\SalePayment;
use App\Models\Stock;
use App\Models\IngredientStock;
use App\Models\Currency;
use App\Models\Customer;
use App\Models\CustomerCreditTransaction;
use App\Models\HeldSale;
use App\Models\EndOfDay;
use App\Models\RestaurantTable;
use App\Models\ShiftEnd;
use App\Services\Loyalty\LoyaltyService;
use App\Services\Zimra\FiscalSubmissionService;
use Illuminate\Database\UniqueConstraintViolationException;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Log;

use function Illuminate\Support\defer;

class SaleController extends BaseApiController
{
    public function index(Request $request): \Illuminate\Http\JsonResponse
    {
        $branchId = $this->effectiveBranchId($request);
        $businessType = $this->effectiveBusinessType($request);

        // The search box matches a sale reference or anything that identifies
        // a product on it (name, SKU, barcode, PLU code or a scale label),
        // case-insensitively, so typing "hunters" lists every sale that
        // included Hunters.
        $term = trim((string) $request->search);
        $like = '%' . mb_strtolower($term) . '%';
        $productIds = [];
        if ($request->filled('product_id')) {
            $productIds = [(int) $request->product_id];
        } elseif ($term !== '') {
            $productIds = \App\Models\Product::withoutGlobalScopes()
                ->where(function ($q) use ($term) {
                    // Words in the name (sizes as whole numbers), the SKU / barcode, or a PLU / scale label.
                    \App\Support\ProductSearch::apply($q, $term);
                    \App\Support\ScaleBarcode::orWherePlu($q, $term);
                })
                ->pluck('id')->all();
        }

        // Date pickers are the viewer's calendar days, not UTC ones.
        $tz = in_array($request->query('tz'), \DateTimeZone::listIdentifiers(), true) ? $request->query('tz') : config('app.timezone');

        $applyFilters = function ($q) use ($request, $branchId, $businessType, $term, $like, $productIds, $tz) {
            return $q
                ->when($branchId, fn($q) => $q->where('branch_id', $branchId))
                ->when($businessType, fn($q) => $this->scopeSalesToBusinessType($q, $businessType))
                ->when($request->status, fn($q) => $q->where('status', $request->status))
                ->when($request->cashier_id, fn($q) => $q->where('user_id', $request->cashier_id))
                ->when($request->customer_id, fn($q) => $q->where('customer_id', $request->customer_id))
                ->when($request->date_from, fn($q) => $q->where('created_at', '>=', \Illuminate\Support\Carbon::parse($request->date_from, $tz)->startOfDay()->utc()))
                ->when($request->date_to, fn($q) => $q->where('created_at', '<=', \Illuminate\Support\Carbon::parse($request->date_to, $tz)->endOfDay()->utc()))
                // Sales History with no dates picked: the day that's still open
                ->when($request->boolean('since_day_end'), fn($q) => $q->sinceDayEnd($branchId))
                ->when($request->filled('product_id'), fn($q) => $q->whereHas('items', fn($i) => $i->whereIn('product_id', $productIds)))
                ->when(!$request->filled('product_id') && $term !== '', fn($q) => $q->where(fn($w) => $w
                    ->whereRaw('LOWER(reference) LIKE ?', [$like])
                    ->when($productIds, fn($w) => $w->orWhereHas('items', fn($i) => $i->whereIn('product_id', $productIds)))))
                ->when($request->current_shift, function ($q) use ($request) {
                    $user       = $request->user();
                    $lastShift  = ShiftEnd::where('user_id', $user->id)->latest()->first();
                    $shiftStart = $lastShift ? $lastShift->shift_end : \App\Support\ShopTime::dayStart(\App\Support\ShopTime::today());
                    return $q->where('created_at', '>=', $shiftStart);
                });
        };

        $query = $applyFilters(Sale::with('customer', 'cashier', 'branch', 'items.product:id,name,sku')->withCount('items'));

        // Totals for everything matching the filters (not just this page).
        // Only sales that count as money taken go into the total — voided
        // sales and still-open tabs are counted separately — and whatever was
        // refunded on those sales comes off it.
        $counted = $applyFilters(Sale::query())->whereIn('status', Sale::REVENUE_STATUSES);
        $refundedAmount = (float) DB::table('refunds')->where('status', 'completed')
            ->whereIn('sale_id', (clone $counted)->select('sales.id'))
            ->sum('amount');
        $summary = [
            'total'        => (float) (clone $counted)->sum('total') - $refundedAmount,
            'refunded'     => $refundedAmount,
            'count'        => (clone $counted)->count(),
            'voided_count' => $applyFilters(Sale::query())->where('status', 'voided')->count(),
            'open_count'   => $applyFilters(Sale::query())->where('status', 'open')->count(),
        ];
        if ($request->boolean('since_day_end')) {
            // When that day started: one branch's last Day End (null if it has
            // never run one) — across branches, each has its own.
            $summary['each_branch'] = ! $branchId;
            $summary['day_end_at'] = $branchId ? EndOfDay::where('branch_id', $branchId)->latest('id')->value('created_at') : null;
        }

        // How much of each product was sold in the filtered period (quantity,
        // money, number of sales, refunds) — of the products the search
        // matched, or of every product sold. Weighed lines are totalled as
        // kg, apart from pieces: "how many kg of Commercial Blade today"
        // is answered here, not lost in each sale's lump of mixed weights.
        $searchedProducts = $productIds || $term !== '';
        if (! $searchedProducts || $productIds) {
            $saleIds = (clone $counted)->select('sales.id');
            $rows = SaleItem::whereIn('sale_id', $saleIds)->when($productIds, fn ($q) => $q->whereIn('product_id', $productIds))
                ->selectRaw('product_id, SUM(quantity) AS quantity, SUM(CASE WHEN sold_by_weight THEN quantity ELSE 0 END) AS kg, SUM(total) AS amount, COUNT(DISTINCT sale_id) AS sales')
                ->groupBy('product_id')->get()->keyBy('product_id');
            $refunded = DB::table('refund_items as r')->join('sale_items as i', 'i.id', '=', 'r.sale_item_id')
                ->whereIn('i.sale_id', (clone $counted)->select('sales.id'))->when($productIds, fn ($q) => $q->whereIn('i.product_id', $productIds))
                ->selectRaw('i.product_id, SUM(r.quantity) AS quantity, SUM(r.amount) AS amount')
                ->groupBy('i.product_id')->get()->keyBy('product_id');
            $names = \App\Models\Product::withoutGlobalScopes()->whereIn('id', $rows->keys())->get(['id', 'name', 'sku'])->keyBy('id');
            if ($productIds) {
                $summary['product_ids'] = array_values($productIds);
            }
            $summary['products'] = $rows->map(fn ($r) => [
                'product_id'       => (int) $r->product_id,
                'name'             => $names[$r->product_id]->name ?? "#{$r->product_id}",
                'sku'              => $names[$r->product_id]->sku ?? null,
                'quantity'         => round((float) $r->quantity, 3),
                // Of the quantity: pieces counted, and kilograms weighed.
                'pieces'           => round((float) $r->quantity - (float) $r->kg, 3),
                'kg'               => round((float) $r->kg, 3),
                'amount'           => round((float) $r->amount, 2),
                'sales'            => (int) $r->sales,
                'refunded_qty'     => round((float) ($refunded[$r->product_id]->quantity ?? 0), 3),
                'refunded_amount'  => round((float) ($refunded[$r->product_id]->amount ?? 0), 2),
            ])->sortByDesc('amount')->values();
        }

        // Newest first, then by id: sales rung up in the same second (or synced
        // together from an offline till) share a created_at, and without the
        // tie-break the database may order them differently for each page —
        // one sale showing on two pages while another shows on none.
        return response()->json([
            'success' => true,
            'data'    => $query->latest()->orderByDesc('id')->paginate($request->per_page ?? 20),
            'summary' => $summary,
        ]);
    }

    public function store(Request $request): \Illuminate\Http\JsonResponse
    {
        $data = $request->validate([
            'branch_id'      => 'required|exists:branches,id',
            'warehouse_id'   => 'nullable|integer', // see saleWarehouseId()
            'register_id'    => 'nullable|exists:registers,id',
            'customer_id'    => 'nullable|exists:customers,id',
            'items'          => 'required|array|min:1',
            'items.*.product_id'         => 'required|exists:products,id',
            'items.*.product_variant_id' => 'nullable|exists:product_variants,id',
            'items.*.quantity'           => 'required|numeric|min:0.001',
            'items.*.unit_price'         => 'required|numeric|min:0.000001', // in USD: R0.10 is $0.0059
            'items.*.label_price'        => 'nullable|numeric|min:0', // a rounded scale label's own price per kg, shown only
            'items.*.sold_by_weight'     => 'nullable|boolean', // weighed: the quantity is kg, not pieces
            'items.*.discount_type'      => 'nullable|in:fixed,percent',
            'items.*.discount_value'     => 'nullable|numeric|min:0',
            'items.*.note'               => 'nullable|string',
            // Not required when status=open — an "Add to Tab" order is sent
            // to the kitchen and deducts stock like any other sale, but isn't
            // paid until the tab is closed later (see closeTab()).
            'payments'       => 'required_unless:status,open|array',
            'payments.*.method'  => 'required|in:cash,card,mobile_money,bank_transfer,loyalty_points,credit,other',
            'payments.*.amount'  => 'required|numeric|min:0',
            'payments.*.reference' => 'nullable|string',
            // A loyalty_points payment says how many points; the server prices them.
            'payments.*.points'  => 'nullable|integer|min:1',
            // … and, when redeeming needs it, the member's card as the till scanned it.
            'payments.*.card'    => 'nullable|string|max:60',
            // A sale split across currencies: the currency each part was paid in (else the sale's).
            'payments.*.currency_code' => 'nullable|string|max:10',
            'payments.*.exchange_rate' => 'nullable|numeric|gt:0',
            'discount_type'  => 'nullable|in:fixed,percent',
            'discount_value' => 'nullable|numeric|min:0',
            'coupon_code'    => 'nullable|string',
            'notes'          => 'nullable|string',
            'table_number'   => 'nullable|string|max:20',
            'table_id'       => 'nullable|exists:restaurant_tables,id',
            // A waiter is mandatory for a sit-in order at a table (paid now or
            // opened as a tab); walk-in, takeaway and delivery need none.
            'waiter_id'      => ['nullable', 'exists:users,id', \Illuminate\Validation\Rule::requiredIf(
                fn () => $request->input('order_type', 'sit_in') === 'sit_in' && $request->filled('table_id')
            )],
            'order_type'     => 'nullable|string|max:20',
            'status'         => 'nullable|in:open',
            'is_offline'     => 'boolean',
            // The till's own name for this sale, the same on every resend.
            'client_ref'     => 'nullable|string|max:64',
            // The currency the till took the payment in and its rate (units per 1 USD).
            'currency_code'  => 'nullable|string|max:10',
            'exchange_rate'  => 'nullable|numeric|gt:0',
        ]);

        // A resend of a sale that's already saved — its first reply was lost
        // (dropped connection, or the till stopped waiting), so the till
        // queued it and tried again. Answer with that sale, not a second one.
        $clientRef = $data['client_ref'] ?? null;
        if ($clientRef && ($existing = Sale::where('client_ref', $clientRef)->first())) {
            return $this->alreadyRecorded($existing);
        }

        if (! $this->mayDiscount($request, $data)) {
            return $this->error(self::NO_DISCOUNT, 403);
        }

        // Each branch owns its own catalog — a cashier can only ring up
        // products that actually belong to their own branch's catalog.
        $productIds = collect($data['items'])->pluck('product_id')->unique();
        $ownedCount = \App\Models\Product::whereIn('id', $productIds)->where('branch_id', $data['branch_id'])->count();
        if ($ownedCount !== $productIds->count()) {
            return $this->error('One or more items do not belong to this branch.', 422);
        }

        $data['warehouse_id'] = $this->saleWarehouseId((int) $data['branch_id'], $data['warehouse_id'] ?? null);
        if (! $data['warehouse_id']) {
            return $this->error('This branch has no warehouse to sell from — add one first.', 422);
        }

        // A tab opened on a table sends only the table's id — stamp its name
        // too, which receipts and the table/waiter reports read.
        if (! empty($data['table_id']) && empty($data['table_number'])) {
            $data['table_number'] = mb_substr((string) RestaurantTable::whereKey($data['table_id'])->value('name'), 0, 20) ?: null;
        }

        try {
            $result = DB::transaction(function () use ($data, $request, $clientRef) {
            // Products keyed by id, with each one's tax rate preloaded — used both for
            // per-item tax calculation below and cost price lookup further down.
            $productIds  = collect($data['items'])->pluck('product_id')->unique();
            $productsById = \App\Models\Product::with('taxRate')->whereIn('id', $productIds)->get()->keyBy('id');

            // A product's own tax rate (if assigned) overrides the store-wide rate;
            // otherwise fall back to the global Settings tax rate, when tax is enabled.
            $taxEnabled    = filter_var(\App\Models\Setting::get('tax_enabled', false), FILTER_VALIDATE_BOOLEAN);
            $globalTaxRate = (float) \App\Models\Setting::get('tax_rate', 0);

            // Re-validate stock server-side — the frontend only blocks adding an
            // out-of-stock item to the cart, which a direct API call, the offline
            // sync queue, or a second concurrent cashier can all bypass. Lock each
            // row now (inside this transaction) so two simultaneous sales for the
            // same product can't both read the same starting quantity and both pass.
            $this->assertStockAvailable($data['items'], $productsById, $data['warehouse_id']);

            // Calculate totals
            [$lineItems, $subtotal, $totalDiscount, $totalTax] = $this->calculateLineItems($data['items'], $productsById, $taxEnabled, $globalTaxRate);

            // Cart-level discount
            $cartDiscount = 0;
            if (! empty($data['discount_type']) && ! empty($data['discount_value'])) {
                $cartDiscount = $data['discount_type'] === 'percent'
                    ? ($subtotal - $totalDiscount) * ($data['discount_value'] / 100)
                    : min((float) $data['discount_value'], $subtotal - $totalDiscount);
            }
            $totalDiscount += $cartDiscount;

            // tax_amount is informational (VAT extracted from the already-inclusive
            // prices above) — it's not added on top, since it's already inside subtotal.
            $total      = $subtotal - $totalDiscount;
            $isOpenTab  = ($data['status'] ?? null) === 'open';
            [$payments, $redeemPoints] = $isOpenTab
                ? [$data['payments'] ?? [], 0]
                : $this->priceLoyaltyPayment($data['payments'] ?? [], $data['customer_id'] ?? null, $total, (int) $data['branch_id'], $request);
            $amountPaid = $isOpenTab ? 0 : collect($payments)->sum('amount');
            $changeDue  = $isOpenTab ? 0 : max(0, $amountPaid - $total);

            $sale = Sale::create([
                'branch_id'       => $data['branch_id'],
                // Stamped from the products actually in the cart (ground truth) so
                // reports can filter by it later without joining through
                // sale_items -> products -> categories on every query.
                'business_type'   => $this->resolveSaleBusinessType($request, $productsById),
                'warehouse_id'    => $data['warehouse_id'],
                'register_id'     => $data['register_id'] ?? null,
                'customer_id'     => $data['customer_id'] ?? null,
                'user_id'         => $request->user()->id,
                'status'          => $isOpenTab ? 'open' : 'completed',
                'subtotal'        => $subtotal,
                'discount_amount' => $totalDiscount,
                'tax_amount'      => $totalTax,
                'total'           => $total,
                'amount_paid'     => $amountPaid,
                'change_due'      => $changeDue,
                'discount_type'   => $data['discount_type'] ?? null,
                'discount_value'  => $data['discount_value'] ?? 0,
                'coupon_code'     => $data['coupon_code'] ?? null,
                'notes'           => $data['notes'] ?? null,
                'table_number'    => $data['table_number'] ?? null,
                'table_id'        => $data['table_id'] ?? null,
                'waiter_id'       => $data['waiter_id'] ?? null,
                'order_type'      => $data['order_type'] ?? null,
                'is_offline'      => $data['is_offline'] ?? false,
                'client_ref'      => $clientRef,
                'currency_code'   => $this->tillCurrency($request)['code'] ?? Currency::BASE,
                'exchange_rate'   => $this->tillCurrency($request)['rate'] ?? 1,
                'completed_at'    => $isOpenTab ? null : now(),
                // Only sales containing a "Made on Order" product go to the kitchen/queue displays.
                'kds_status'      => collect($data['items'])->contains(
                    fn ($i) => $productsById->get($i['product_id'])?->made_to_order
                ) ? 'new' : null,
            ]);

            $this->createLineItemsAndDeductStock($sale, $lineItems, $productsById, $data['warehouse_id']);

            // Record payments — none yet for an open tab, settled later via closeTab().
            $this->recordPayments($sale, $payments, $this->tillCurrency($request));

            // Loyalty — only once a sale is actually paid; an open tab's points
            // are taken and earned when it's closed instead (see closeTab()).
            // Inside this transaction, so points are only ever taken for a
            // sale that's saved, and a sale's points are earned once.
            if (! $isOpenTab) {
                app(LoyaltyService::class)->processSale($sale, $redeemPoints, $request->user());
            }

            $this->bustDashboardCache($data['branch_id']);

            $sale->load('items.product', 'payments', 'customer', 'cashier', 'branch', 'table', 'waiter');

            // Allocating fiscal receipt numbering happens inside this same
            // transaction (see FiscalSubmissionService) so it can never be
            // skipped or double-issued — but it must never be able to fail the
            // sale itself, since ZIMRA availability is entirely outside Core's
            // control and a till going down because a government API is
            // unreachable is not acceptable. Skipped for an open tab — it isn't
            // a finalized transaction yet, so it's fiscalized on closeTab().
            $fiscalReceipt = null;
            if (! $isOpenTab) {
                try {
                    $fiscalReceipt = app(FiscalSubmissionService::class)->prepareForSale($sale);
                } catch (\Throwable $e) {
                    Log::error('Failed to prepare ZIMRA fiscal receipt for sale', ['sale_id' => $sale->id, 'error' => $e->getMessage()]);
                }
            }

            return [$sale, $fiscalReceipt];
            });
        } catch (UniqueConstraintViolationException $e) {
            // Two copies of one sale arrived together: the other one saved it
            // while this one was on its way (the unique client_ref held this
            // insert until that one committed). Same answer as a resend.
            $existing = $clientRef ? Sale::where('client_ref', $clientRef)->first() : null;
            if (! $existing) {
                throw $e;
            }
            return $this->alreadyRecorded($existing);
        } catch (\RuntimeException $e) {
            return $this->error($e->getMessage(), 422);
        }

        [$sale, $fiscalReceipt] = $result;

        // The actual HTTP call to ZIMRA happens only after the sale's own
        // transaction has committed — a slow/unreachable ZIMRA must never hold
        // open a DB transaction or roll back a completed sale.
        if ($fiscalReceipt) {
            try {
                app(FiscalSubmissionService::class)->attemptSubmit($fiscalReceipt);
            } catch (\Throwable $e) {
                Log::error('ZIMRA fiscal receipt submission threw unexpectedly', ['fiscal_receipt_id' => $fiscalReceipt->id, 'error' => $e->getMessage()]);
            }
            $fiscalReceipt->refresh();
        }

        $payload = $sale->toArray();
        $payload['fiscal_receipt'] = app(FiscalSubmissionService::class)->summary($fiscalReceipt);
        $payload['loyalty'] = app(LoyaltyService::class)->saleSummary($sale);

        // The first order after Day End opens the branch's fiscal days.
        defer(fn () => app(FiscalSubmissionService::class)->openDaysForBranch((int) $sale->branch_id));

        return $this->success($payload, 'Sale completed', 201);
    }

    /**
     * The order number the branch's next sale will get, for the till to show
     * before it's rung up. Another till may take it first — a sale's own
     * number is fixed when it's saved, and comes back with it.
     */
    public function nextOrderNumber(Request $request): \Illuminate\Http\JsonResponse
    {
        $branchId = $this->effectiveBranchId($request) ?? $request->user()->branch_id
            ?? \App\Models\Branch::where('is_main', true)->value('id');

        return $this->success(['order_number' => $branchId ? Sale::nextOrderNumber((int) $branchId, lock: false) : 1]);
    }

    public function show(Sale $sale): \Illuminate\Http\JsonResponse
    {
        // table and waiter: a table's tab picked up again on the till (POSPage, ?sale_id=) shows them
        // by name and prints the table on the next kitchen ticket.
        return $this->success($sale->load('items.product', 'items.variant', 'payments', 'customer', 'cashier', 'branch', 'refunds', 'table', 'waiter'));
    }

    public function cancel(Request $request, Sale $sale): \Illuminate\Http\JsonResponse
    {
        $request->validate(['reason' => 'nullable|string|max:255']);
        if (! auth()->user()->can('void_sales')) {
            return $this->error('You do not have permission to cancel orders', 403);
        }
        if ($sale->status === 'voided') {
            return $this->error('Sale is already cancelled', 422);
        }

        $sale->load('items');

        return DB::transaction(function () use ($request, $sale) {
            // Restore stock for each item — a made-to-order item restores the
            // recipe's ingredients it consumed instead, mirroring how it was deducted.
            $productsById = \App\Models\Product::whereIn('id', $sale->items->pluck('product_id'))->get()->keyBy('id');
            foreach ($sale->items as $item) {
                $product = $productsById->get($item->product_id);
                if ($product && $product->made_to_order) {
                    $this->restoreIngredients($product, $sale, (float) $item->quantity);
                    continue;
                }

                $stock = Stock::where('warehouse_id', $sale->warehouse_id)
                    ->where('product_id', $item->product_id)
                    ->where('product_variant_id', $item->product_variant_id)
                    ->first();
                if ($stock) {
                    $stock->increment('quantity', $item->quantity);
                }
            }

            // A voided sale earns nothing and costs no points: what it earned
            // comes back off the customer, and points it was paid with go back on.
            $loyalty = app(LoyaltyService::class)->reverseForVoid($sale, $request->user());

            $sale->update([
                'status'      => 'voided',
                'voided_by'   => $request->user()->id,
                'voided_at'   => now(),
                'void_reason' => $request->input('reason'),
            ]);
            $this->bustDashboardCache($sale->branch_id);

            return $this->success($sale->fresh()->toArray() + ['loyalty' => $loyalty], 'Sale cancelled successfully');
        });
    }

    /**
     * The answer to a resent sale (same client_ref): the one already saved,
     * shaped like store()'s reply so the till prints and files it as usual.
     * 200, not 201 — nothing new was made.
     */
    private function alreadyRecorded(Sale $sale): \Illuminate\Http\JsonResponse
    {
        $payload = $sale->load('items.product', 'payments', 'customer', 'cashier', 'branch', 'table', 'waiter')->toArray();
        $payload['fiscal_receipt'] = app(FiscalSubmissionService::class)->summary($sale->goFiscalReceipt ?? $sale->fiscalReceipt);
        $payload['loyalty'] = app(LoyaltyService::class)->saleSummary($sale);

        return $this->success($payload, 'Sale already recorded');
    }

    public function receipt(Sale $sale): \Illuminate\Http\JsonResponse
    {
        $payload = $sale->load('items.product', 'payments', 'customer', 'cashier', 'branch')->toArray();
        // A reprint carries the same verification code and QR as the original.
        $payload['fiscal_receipt'] = app(FiscalSubmissionService::class)->summary($sale->goFiscalReceipt ?? $sale->fiscalReceipt);
        $payload['loyalty'] = app(LoyaltyService::class)->saleSummary($sale);

        return $this->success($payload);
    }

    /**
     * Punches more items onto an already-open tab (table tile still occupied,
     * customer still ordering) — creates sale_items and deducts stock exactly
     * like store() does, but doesn't touch payments; the tab stays open.
     */
    public function addToTab(Request $request, Sale $sale): \Illuminate\Http\JsonResponse
    {
        if ($sale->status !== 'open') {
            return $this->error('This order is not an open tab.', 422);
        }

        $data = $request->validate([
            'items'                       => 'required|array|min:1',
            'items.*.product_id'         => 'required|exists:products,id',
            'items.*.product_variant_id' => 'nullable|exists:product_variants,id',
            'items.*.quantity'           => 'required|numeric|min:0.001',
            'items.*.unit_price'         => 'required|numeric|min:0.000001', // in USD: R0.10 is $0.0059
            'items.*.label_price'        => 'nullable|numeric|min:0', // a rounded scale label's own price per kg, shown only
            'items.*.sold_by_weight'     => 'nullable|boolean', // weighed: the quantity is kg, not pieces
            'items.*.discount_type'      => 'nullable|in:fixed,percent',
            'items.*.discount_value'     => 'nullable|numeric|min:0',
            'items.*.note'               => 'nullable|string',
        ]);

        if (! $this->mayDiscount($request, $data)) {
            return $this->error(self::NO_DISCOUNT, 403);
        }

        $productIds = collect($data['items'])->pluck('product_id')->unique();
        $ownedCount = \App\Models\Product::whereIn('id', $productIds)->where('branch_id', $sale->branch_id)->count();
        if ($ownedCount !== $productIds->count()) {
            return $this->error('One or more items do not belong to this branch.', 422);
        }

        try {
            $sale = DB::transaction(function () use ($data, $sale) {
                $productsById = \App\Models\Product::with('taxRate')->whereIn('id', $productIds = collect($data['items'])->pluck('product_id')->unique())->get()->keyBy('id');

                $this->assertStockAvailable($data['items'], $productsById, $sale->warehouse_id);

                $taxEnabled    = filter_var(\App\Models\Setting::get('tax_enabled', false), FILTER_VALIDATE_BOOLEAN);
                $globalTaxRate = (float) \App\Models\Setting::get('tax_rate', 0);
                [$lineItems, $subtotal, $discount, $tax] = $this->calculateLineItems($data['items'], $productsById, $taxEnabled, $globalTaxRate);

                $this->createLineItemsAndDeductStock($sale, $lineItems, $productsById, $sale->warehouse_id);

                $sale->increment('subtotal', $subtotal);
                $sale->increment('discount_amount', $discount);
                $sale->increment('tax_amount', $tax);
                $sale->increment('total', $subtotal - $discount);

                // A made-to-order item just added means the kitchen has something new to prep.
                if ($sale->kds_status === null && collect($data['items'])->contains(fn ($i) => $productsById->get($i['product_id'])?->made_to_order)) {
                    $sale->update(['kds_status' => 'new']);
                }

                $this->bustDashboardCache($sale->branch_id);

                return $sale->fresh(['items.product', 'table', 'waiter']);
            });
        } catch (\RuntimeException $e) {
            return $this->error($e->getMessage(), 422);
        }

        return $this->success($sale, 'Items added to tab');
    }

    /**
     * Settles an open tab: takes payment, marks the Sale completed, and frees
     * up the table. Mirrors the finalization half of store() (loyalty points,
     * fiscal receipt) since this is the moment the sale actually becomes final.
     */
    public function closeTab(Request $request, Sale $sale): \Illuminate\Http\JsonResponse
    {
        if ($sale->status !== 'open') {
            return $this->error('This order is not an open tab.', 422);
        }

        $data = $request->validate([
            'payments'             => 'required|array|min:1',
            'payments.*.method'    => 'required|in:cash,card,mobile_money,bank_transfer,loyalty_points,credit,other',
            'payments.*.amount'    => 'required|numeric|min:0',
            'payments.*.reference' => 'nullable|string',
            'payments.*.points'    => 'nullable|integer|min:1',
            'payments.*.card'      => 'nullable|string|max:60',
            'payments.*.currency_code' => 'nullable|string|max:10',
            'payments.*.exchange_rate' => 'nullable|numeric|gt:0',
            // The customer picked at payment, for a tab opened without one.
            'customer_id'          => 'nullable|exists:customers,id',
            'currency_code'        => 'nullable|string|max:10',
            'exchange_rate'        => 'nullable|numeric|gt:0',
        ]);

        try {
        $result = DB::transaction(function () use ($data, $sale, $request) {
            // Locked and checked again: two presses of Close Tab at once used
            // to both find the tab open and both take its payment.
            $sale = Sale::whereKey($sale->id)->lockForUpdate()->firstOrFail();
            if ($sale->status !== 'open') {
                throw new \RuntimeException('This tab has already been closed.');
            }
            if (! empty($data['customer_id']) && ! $sale->customer_id) {
                $sale->update(['customer_id' => $data['customer_id']]);
            }

            [$payments, $redeemPoints] = $this->priceLoyaltyPayment($data['payments'], $sale->customer_id, (float) $sale->total, (int) $sale->branch_id, $request);
            $amountPaid = collect($payments)->sum('amount');
            $changeDue  = max(0, $amountPaid - (float) $sale->total);

            $currency = $this->tillCurrency($request);
            $this->recordPayments($sale, $payments, $currency);

            $sale->update([
                'currency_code' => $currency['code'] ?? $sale->currency_code,
                'exchange_rate' => $currency['rate'] ?? $sale->exchange_rate,
                'status'       => 'completed',
                'amount_paid'  => $amountPaid,
                'change_due'   => $changeDue,
                'completed_at' => now(),
            ]);

            app(LoyaltyService::class)->processSale($sale, $redeemPoints, $request->user());

            $this->bustDashboardCache($sale->branch_id);
            $sale->load('items.product', 'payments', 'customer', 'cashier', 'branch', 'table', 'waiter');

            $fiscalReceipt = null;
            try {
                $fiscalReceipt = app(FiscalSubmissionService::class)->prepareForSale($sale);
            } catch (\Throwable $e) {
                Log::error('Failed to prepare ZIMRA fiscal receipt for sale', ['sale_id' => $sale->id, 'error' => $e->getMessage()]);
            }

            return [$sale, $fiscalReceipt];
        });
        } catch (\RuntimeException $e) {
            return $this->error($e->getMessage(), 422);
        }

        [$sale, $fiscalReceipt] = $result;

        if ($fiscalReceipt) {
            try {
                app(FiscalSubmissionService::class)->attemptSubmit($fiscalReceipt);
            } catch (\Throwable $e) {
                Log::error('ZIMRA fiscal receipt submission threw unexpectedly', ['fiscal_receipt_id' => $fiscalReceipt->id, 'error' => $e->getMessage()]);
            }
            $fiscalReceipt->refresh();
        }

        $payload = $sale->toArray();
        $payload['fiscal_receipt'] = app(FiscalSubmissionService::class)->summary($fiscalReceipt);
        $payload['loyalty'] = app(LoyaltyService::class)->saleSummary($sale);

        return $this->success($payload, 'Tab closed');
    }

    // Hold/Park a sale
    public function hold(Request $request): \Illuminate\Http\JsonResponse
    {
        $data = $request->validate([
            'branch_id'    => 'required|exists:branches,id',
            'customer_id'  => 'nullable|exists:customers,id',
            'cart_data'    => 'required|array',
            'note'         => 'nullable|string',
            'table_number' => 'nullable|string|max:20',
        ]);

        // Same ground-truth derivation as store() — the products actually held,
        // not whatever the global mode toggle currently says (see
        // resolveSaleBusinessType() for why that's unreliable).
        $productIds   = collect($data['cart_data']['items'] ?? [])->pluck('product_id')->filter()->unique();
        $productsById = \App\Models\Product::whereIn('id', $productIds)->get()->keyBy('id');

        $held = HeldSale::create([
            'branch_id'      => $data['branch_id'],
            'business_type'  => $this->resolveSaleBusinessType($request, $productsById),
            'user_id'        => $request->user()->id,
            'customer_id'    => $data['customer_id'] ?? null,
            'cart_data'      => $data['cart_data'],
            'note'           => $data['note'] ?? null,
            'order_status'   => 'open',
            'table_number'   => $data['table_number'] ?? null,
        ]);

        defer(fn () => app(FiscalSubmissionService::class)->openDaysForBranch((int) $held->branch_id));

        return $this->success($held, 'Sale held successfully', 201);
    }

    public function updateHeldStatus(Request $request, int $id): \Illuminate\Http\JsonResponse
    {
        $data = $request->validate(['order_status' => 'required|in:open,preparing,ready']);
        $held = HeldSale::findOrFail($id);
        $held->update(['order_status' => $data['order_status']]);
        return $this->success($held, 'Status updated');
    }

    public function heldSales(Request $request): \Illuminate\Http\JsonResponse
    {
        $branchId     = $this->effectiveBranchId($request);
        $businessType = $this->effectiveBusinessType($request);

        $held = HeldSale::with('customer')
            ->when($branchId, fn($q) => $q->where('branch_id', $branchId))
            ->when($businessType, fn($q) => $q->where(fn($q2) => $q2->where('business_type', $businessType)->orWhereNull('business_type')))
            ->latest()
            ->get();
        return $this->success($held);
    }

    public function deleteHeld(int $id): \Illuminate\Http\JsonResponse
    {
        HeldSale::findOrFail($id)->delete();
        return $this->success(null, 'Held sale removed');
    }

    /**
     * The warehouse a sale's stock comes out of: the one asked for if it's
     * the branch's own, else the branch's default — where a new product's
     * opening stock goes too (ProductController::store). The tills used to
     * send warehouse 1 whatever the branch: gone once a factory reset had
     * recreated the warehouses, so every sale was refused ("The selected
     * warehouse id is invalid"), and on another branch it took the stock
     * out of the first branch's warehouse.
     */
    /**
     * The sale's payments with any paid in loyalty points priced by the
     * server: the points asked for, checked against the programme's rules and
     * the customer's balance, at the redemption value — whatever amount the
     * till worked out. Returns [payments, points to redeem]. The points are
     * taken in LoyaltyService::processSale(), inside the sale's transaction.
     */
    private function priceLoyaltyPayment(array $payments, ?int $customerId, float $total, int $branchId, Request $request): array
    {
        $loyalty = collect($payments)->where('method', 'loyalty_points');
        if ($loyalty->isEmpty()) {
            return [$payments, 0];
        }
        if ($loyalty->contains(fn ($p) => empty($p['points']))) {
            throw new \RuntimeException('Say how many loyalty points pay for this sale.');
        }

        $points = (int) $loyalty->sum('points');
        $card = $loyalty->pluck('card')->filter()->first();
        $value = app(LoyaltyService::class)->priceRedemption($customerId, $points, $total, $branchId, $request->user(), $card);
        $others = collect($payments)->where('method', '!=', 'loyalty_points')->values()->all();

        return [[...$others, ['method' => 'loyalty_points', 'amount' => $value, 'reference' => number_format($points) . ' points']], $points];
    }

    /**
     * The currency the till took this sale in and its rate (units per 1 USD),
     * or null when the till didn't say (an older app) or named one this shop
     * doesn't have — then it isn't guessed.
     *
     * @return array{code: string, rate: float}|null
     */
    private function tillCurrency(Request $request): ?array
    {
        return self::currencyAt($request->input('currency_code'), $request->input('exchange_rate'));
    }

    /**
     * A currency this shop has, by code, at the rate the till gave (units per
     * 1 USD; the shop's own rate if it gave none) — null for none or unknown.
     *
     * @return array{code: string, rate: float}|null
     */
    private static function currencyAt(mixed $code, mixed $rate): ?array
    {
        $code = strtoupper(trim((string) $code));
        $currency = $code !== '' ? Currency::where('code', $code)->first() : null;
        if (! $currency) {
            return null;
        }
        $rate = $code === Currency::BASE ? 1.0 : (float) $rate;

        return ['code' => $code, 'rate' => $rate > 0 ? $rate : (float) $currency->exchange_rate];
    }

    /**
     * Each payment, with the currency the till took it in: its own when the
     * sale was split across currencies, else the sale's. Loyalty points have none.
     */
    private function recordPayments(Sale $sale, array $payments, ?array $currency = null): void
    {
        foreach ($payments as $payment) {
            $paidIn = $payment['method'] === 'loyalty_points' ? null
                : (self::currencyAt($payment['currency_code'] ?? null, $payment['exchange_rate'] ?? null) ?? $currency);
            SalePayment::create([
                'sale_id'   => $sale->id,
                'method'    => $payment['method'],
                'amount'    => $payment['amount'],
                'currency_code' => $paidIn['code'] ?? null,
                'exchange_rate' => $paidIn['rate'] ?? null,
                'reference' => $payment['reference'] ?? null,
            ]);
        }
    }

    private const NO_DISCOUNT = 'Only staff allowed to give discounts (Users & Roles: apply_discounts) can sell at a discount.';

    /** A sale or tab with a discount on any line, or on the whole sale, needs apply_discounts. */
    private function mayDiscount(Request $request, array $data): bool
    {
        $discounted = (float) ($data['discount_value'] ?? 0) > 0
            || collect($data['items'] ?? [])->contains(fn ($item) => (float) ($item['discount_value'] ?? 0) > 0);
        return ! $discounted || (bool) $request->user()?->can('apply_discounts');
    }

    private function saleWarehouseId(int $branchId, ?int $asked): ?int
    {
        if ($asked && \App\Models\Warehouse::whereKey($asked)->where('branch_id', $branchId)->exists()) {
            return $asked;
        }

        return \App\Models\Warehouse::where('branch_id', $branchId)->orderByDesc('is_default')->orderBy('id')->value('id')
            ?? \App\Models\Warehouse::where('is_default', true)->orderBy('id')->value('id')
            ?? \App\Models\Warehouse::orderBy('id')->value('id');
    }

    /**
     * Re-validates stock/ingredient availability for a set of cart items
     * server-side (extracted from store() so addToTab() can reuse it for
     * items added to an already-open tab). Throws RuntimeException on the
     * first line that can't be fulfilled.
     */
    private function assertStockAvailable(array $items, $productsById, int $warehouseId): void
    {
        $blockNegativeStock = filter_var(\App\Models\Setting::get('block_negative_stock', true), FILTER_VALIDATE_BOOLEAN);
        if (! $blockNegativeStock) return;

        // Aggregate quantity per product+variant first — the same line can
        // appear more than once in a cart (e.g. split notes), and checking
        // each occurrence in isolation would let their combined demand
        // exceed stock even though each individual line "passed".
        $neededByKey = [];
        foreach ($items as $item) {
            $key = $item['product_id'].':'.($item['product_variant_id'] ?? '');
            $neededByKey[$key] = ($neededByKey[$key] ?? 0) + (float) $item['quantity'];
        }

        foreach ($neededByKey as $key => $needed) {
            [$productId, $variantId] = array_pad(explode(':', $key, 2), 2, null);
            $product = $productsById->get((int) $productId);
            if ($product && ! $product->track_stock) continue;

            if ($product && $product->made_to_order) {
                $this->assertRecipeCanMake($product, $warehouseId, $needed);
                continue;
            }

            $stock = Stock::where('warehouse_id', $warehouseId)
                ->where('product_id', $productId)
                ->where('product_variant_id', $variantId === '' ? null : $variantId)
                ->lockForUpdate()
                ->first();

            $available = (float) ($stock->quantity ?? 0);
            if ($available < $needed) {
                throw new \RuntimeException(($product->name ?? 'Item')." is out of stock (available: {$available})");
            }
        }
    }

    /**
     * Computes per-line subtotal/discount/tax for a cart of items (extracted
     * from store() so addToTab() can reuse the exact same math for items
     * added to an already-open tab). Returns [lineItems, subtotal, discount, tax].
     */
    private function calculateLineItems(array $items, $productsById, bool $taxEnabled, float $globalTaxRate): array
    {
        $subtotal      = 0;
        $totalDiscount = 0;
        $totalTax      = 0;
        $lineItems     = [];

        foreach ($items as $item) {
            $unitPrice    = (float) $item['unit_price'];
            $qty          = (float) $item['quantity'];
            $lineSubtotal = $unitPrice * $qty;

            $discAmt = 0;
            if (! empty($item['discount_type']) && ! empty($item['discount_value'])) {
                $discAmt = $item['discount_type'] === 'percent'
                    ? $lineSubtotal * ($item['discount_value'] / 100)
                    : min((float) $item['discount_value'], $lineSubtotal);
            }

            // Prices in the system are VAT-inclusive — the configured rate is
            // baked into unit_price already, so tax is extracted out of the
            // taxable amount rather than added on top of it. Net + tax must
            // reconcile back to the taxable (inclusive) amount.
            $taxable   = $lineSubtotal - $discAmt;
            $product   = $productsById->get($item['product_id']);
            $isTaxable = $product?->is_taxable ?? true;
            $rate      = ($taxEnabled && $isTaxable) ? (float) ($product?->taxRate?->rate ?? $globalTaxRate) : 0.0;
            // Kept to 6 decimals like every sale amount: it's in USD and shown
            // converted (R x 17), where cents of a dollar are rands off.
            $taxAmt    = round($taxable - ($taxable / (1 + $rate / 100)), 6);

            $lineItems[] = array_merge($item, [
                'subtotal'        => $lineSubtotal,
                'discount_amount' => $discAmt,
                'tax_amount'      => $taxAmt,
                'total'           => $taxable,
            ]);

            $subtotal      += $lineSubtotal;
            $totalDiscount += $discAmt;
            $totalTax      += $taxAmt;
        }

        return [$lineItems, $subtotal, $totalDiscount, $totalTax];
    }

    /**
     * Creates sale_items rows and deducts stock/ingredients for a computed
     * set of line items (extracted from store() so addToTab() can reuse it).
     */
    private function createLineItemsAndDeductStock(Sale $sale, array $lineItems, $productsById, int $warehouseId): void
    {
        $costPrices = $productsById->pluck('cost_price', 'id');
        // A variant line costs what that variant costs, not its parent product.
        $variantCosts = \App\Models\ProductVariant::whereIn('id', collect($lineItems)->pluck('product_variant_id')->filter())
            ->pluck('cost_price', 'id');

        foreach ($lineItems as $item) {
            $variantCost = (float) ($variantCosts[$item['product_variant_id'] ?? 0] ?? 0);
            // Snapshot which scale weighed this line (if any) straight from the
            // product's own assignment — the client never sends this, since a
            // product's scale is configured once in Products, not per-sale.
            $product = $productsById->get($item['product_id']);
            SaleItem::create([
                'sale_id'            => $sale->id,
                'product_id'         => $item['product_id'],
                'product_variant_id' => $item['product_variant_id'] ?? null,
                'scale_id'           => $product?->scale_id,
                'quantity'           => $item['quantity'],
                'sold_by_weight'     => self::lineIsWeighed($item, $product),
                'unit_price'         => $item['unit_price'],
                'label_price'        => $item['label_price'] ?? null,
                'cost_price'         => $variantCost > 0 ? $variantCost : (float) ($costPrices[$item['product_id']] ?? 0),
                'discount_amount'    => $item['discount_amount'],
                'tax_amount'         => $item['tax_amount'],
                'subtotal'           => $item['subtotal'],
                'total'              => $item['total'],
                'discount_type'      => $item['discount_type'] ?? null,
                'discount_value'     => $item['discount_value'] ?? 0,
                'note'               => $item['note'] ?? null,
            ]);

            // Deduct from stock — a made-to-order item deducts its recipe's
            // ingredients instead, since it never carries its own stock row.
            if ($product && $product->made_to_order) {
                $this->deductIngredients($product, $warehouseId, (float) $item['quantity'], $sale);
            } else {
                $this->deductStock($warehouseId, $item['product_id'], $item['product_variant_id'] ?? null, $item['quantity']);
            }
        }
    }

    /**
     * Whether a sale line's quantity is kilograms rather than pieces: the till
     * says so (a scale label or a weighed product), or the product is ticked
     * Sold by weight, or it's a scale label's line, or the quantity is one no
     * piece count could be. Tills that don't send the flag (older apps,
     * sales queued offline before it existed) are judged by the rest.
     */
    private static function lineIsWeighed(array $item, ?\App\Models\Product $product): bool
    {
        $qty = (float) $item['quantity'];
        return ! empty($item['sold_by_weight'])
            || (bool) $product?->sold_by_weight
            || ($item['label_price'] ?? null) !== null
            || abs($qty - round($qty)) > 0.0000001;
    }

    private function deductStock(int $warehouseId, int $productId, ?int $variantId, float $qty): void
    {
        $stock = Stock::where('warehouse_id', $warehouseId)
            ->where('product_id', $productId)
            ->where('product_variant_id', $variantId)
            ->first();

        if ($stock) {
            $stock->decrement('quantity', $qty);
        }
    }

    /** Throws if a made-to-order product's recipe can't cover $qtySold more units. */
    private function assertRecipeCanMake(\App\Models\Product $product, int $warehouseId, float $qtySold): void
    {
        $recipe = $product->ingredients()->with('ingredient')->get();
        if ($recipe->isEmpty()) {
            throw new \RuntimeException("{$product->name} has no recipe set up — add its ingredients first.");
        }

        foreach ($recipe as $row) {
            $needed = (float) $row->quantity * $qtySold;
            if ($needed <= 0) continue;

            $ingredientStock = IngredientStock::where('warehouse_id', $warehouseId)
                ->where('ingredient_id', $row->ingredient_id)
                ->lockForUpdate()
                ->first();

            $available = (float) ($ingredientStock->quantity ?? 0);
            if ($available < $needed) {
                $ingredientName = $row->ingredient->name ?? 'an ingredient';
                throw new \RuntimeException("{$product->name} is out of stock — not enough {$ingredientName} (available: {$available}, need: {$needed})");
            }
        }
    }

    /** Deducts a made-to-order product's recipe ingredients for $qtySold units. */
    private function deductIngredients(\App\Models\Product $product, int $warehouseId, float $qtySold, Sale $sale): void
    {
        $product->useIngredients($warehouseId, $qtySold, 'sale', $sale->id);
    }

    /** Restores a made-to-order product's recipe ingredients when its sale is voided. */
    private function restoreIngredients(\App\Models\Product $product, Sale $sale, float $qtySold): void
    {
        $product->useIngredients($sale->warehouse_id, -$qtySold, 'void', $sale->id);
    }
}
