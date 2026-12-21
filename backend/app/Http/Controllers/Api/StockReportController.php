<?php

namespace App\Http\Controllers\Api;

use App\Models\Warehouse;
use App\Support\GoodsReceived;
use App\Support\IngredientMovements;
use App\Support\ProductionRuns;
use App\Support\ShopTime;
use App\Support\StockIssues;
use App\Support\StockMovements;
use Carbon\CarbonInterface;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Carbon;

/**
 * The stock reports, each over the shop's days from–to (a day, a week, a
 * month): ?from=&to=[&branch_id=][&warehouse_id=].
 */
class StockReportController extends BaseApiController
{
    /**
     * GET /reports/stock-movement[&category_id=][&items=internal] — Inventory
     * Transactions Movement: each product's opening stock, sales, GRV,
     * transfers, adjustments, issues (and production) and closing stock.
     * items=internal is the Cleaning Materials report: only products marked
     * Not for sale. See StockMovements.
     */
    public function movement(Request $request): JsonResponse
    {
        [$from, $to, $warehouseIds] = $this->period($request);
        $data = $request->validate(['category_id' => 'nullable|integer', 'items' => 'nullable|in:all,internal']);

        return $this->report($from, $to, StockMovements::report($from, $to, $warehouseIds, fn ($q) => $q
            ->tap($this->shopProducts($request))
            ->when(($data['items'] ?? null) === 'internal', fn ($q) => $q->where('not_for_sale', true))
            ->when($data['category_id'] ?? null, fn ($q, $categoryId) => $q->where('category_id', $categoryId))));
    }

    /**
     * GET /reports/ingredient-movement — Kitchen Ingredients: each
     * ingredient's opening stock, what was received, used by sales and
     * production, wasted, issued and adjusted, and its closing stock.
     */
    public function ingredients(Request $request): JsonResponse
    {
        [$from, $to, $warehouseIds] = $this->period($request);

        return $this->report($from, $to, IngredientMovements::report($from, $to, $warehouseIds, $this->shopIngredients($request)));
    }

    /**
     * GET /reports/supplier-movement?supplier_id= — Stock Movement by
     * Supplier: the same movement of only the items that supplier supplies,
     * their ingredients with their products. An item others supply too shows
     * all of its movement; supplier_grv is how much of its GRV was theirs.
     */
    public function supplierMovement(Request $request): JsonResponse
    {
        [$from, $to, $warehouseIds] = $this->period($request);
        $supplierId = (int) $request->validate(['supplier_id' => 'required|integer|exists:suppliers,id'])['supplier_id'];
        $theirs = GoodsReceived::quantitiesFrom($supplierId, $from, $to, $warehouseIds);

        $products = StockMovements::report($from, $to, $warehouseIds, fn ($q) => GoodsReceived::suppliedBy(
            $q->tap($this->shopProducts($request)), $supplierId));
        $ingredients = IngredientMovements::report($from, $to, $warehouseIds, fn ($q) => GoodsReceived::ingredientsSuppliedBy(
            $q->tap($this->shopIngredients($request)), $supplierId));

        $rows = collect($products['rows'])
            ->map(fn ($r) => [...$r, 'supplier_grv' => round($theirs['products'][$r['product_id']] ?? 0, 3)])
            // An ingredient's movement in Stock Movement's columns: production
            // counts as issued and wastage as adjusted, as they do for a product.
            ->concat(collect($ingredients['rows'])->map(fn ($r) => [
                ...array_intersect_key($r, array_flip(['ingredient_id', 'code', 'barcode', 'description', 'unit', 'opening', 'sales', 'closing'])),
                'grv'          => $r['received'],
                'transfers'    => 0.0,
                'adjusted'     => round($r['adjusted'] - $r['wastage'], 3),
                'issued'       => round($r['issued'] + $r['production'], 3),
                'produced'     => 0.0,
                'supplier_grv' => round($theirs['ingredients'][$r['ingredient_id']] ?? 0, 3),
            ]))
            ->sortBy('description', SORT_NATURAL | SORT_FLAG_CASE)
            ->values();

        return $this->report($from, $to, [
            'rows'                => $rows,
            'has_produced'        => $products['has_produced'],
            // Some of what came in was someone else's, or doesn't say whose.
            'has_other_suppliers' => $rows->contains(fn ($r) => abs($r['grv'] - $r['supplier_grv']) > 0.0005),
            'estimated_before'    => $ingredients['rows'] ? $ingredients['estimated_before'] : null,
        ]);
    }

    /** GET /reports/grv — the GRV report: every delivery from a supplier, by invoice, with its lines. */
    public function grv(Request $request): JsonResponse
    {
        [$from, $to, $warehouseIds] = $this->period($request);
        $businessType = $this->effectiveBusinessType($request);

        return $this->report($from, $to, ['rows' => GoodsReceived::invoices($from, $to, $warehouseIds,
            fn ($q) => $this->scopeProductsToBusinessType($q, $businessType), $this->shopIngredients($request))]);
    }

    /** GET /reports/production — each production run, what it used and what it cost. */
    public function production(Request $request): JsonResponse
    {
        [$from, $to, $warehouseIds] = $this->period($request);
        $businessType = $this->effectiveBusinessType($request);

        return $this->report($from, $to, ['rows' => ProductionRuns::between($from, $to, $warehouseIds,
            fn ($q) => $this->scopeProductsToBusinessType($q, $businessType))]);
    }

    /** GET /reports/stock-issues[&items=all|products|internal|ingredients] — who took what (Issue Stock). */
    public function issues(Request $request): JsonResponse
    {
        [$from, $to, $warehouseIds] = $this->period($request);
        $data = $request->validate(['items' => 'nullable|in:all,products,internal,ingredients']);

        return $this->report($from, $to, ['rows' => StockIssues::between($from, $to, $warehouseIds, $data['items'] ?? 'all')]);
    }

    /** Narrows products to the branch's (and any an older import left without one) and the shop's in use. */
    private function shopProducts(Request $request): \Closure
    {
        $branchId = $this->effectiveBranchId($request);
        $businessType = $this->effectiveBusinessType($request);

        return fn ($q) => $this->scopeProductsToBusinessType(
            $q->when($branchId, fn ($q) => $q->where(fn ($q) => $q->where('branch_id', $branchId)->orWhereNull('branch_id'))),
            $businessType,
        );
    }

    /** Narrows ingredients as the Ingredients page lists them: not those only the other shop's recipes use. */
    private function shopIngredients(Request $request): \Closure
    {
        $businessType = $this->effectiveBusinessType($request);

        return fn ($q) => $q->when($businessType, fn ($q) => $q->where(fn ($q) => $q
            ->whereDoesntHave('recipeLines.product')
            ->orWhereHas('recipeLines.product', fn ($p) => $this->scopeProductsToBusinessType($p, $businessType))));
    }

    /**
     * The days asked for, and the warehouses (null: all) — one asked for, or the branch's.
     *
     * @return array{0: Carbon, 1: Carbon, 2: array<int>|null}
     */
    private function period(Request $request): array
    {
        $data = $request->validate([
            'from'         => 'required|date_format:Y-m-d',
            'to'           => 'required|date_format:Y-m-d|after_or_equal:from',
            'warehouse_id' => 'nullable|integer|exists:warehouses,id',
        ]);
        $zone = ShopTime::zone();
        $from = Carbon::parse($data['from'], $zone)->startOfDay();
        $to = Carbon::parse($data['to'], $zone)->startOfDay();
        abort_if($from->diffInDays($to) > 400, 422, 'Choose up to a year at a time.');

        $branchId = $this->effectiveBranchId($request);
        if (! empty($data['warehouse_id'])) {
            $warehouse = Warehouse::findOrFail($data['warehouse_id']);
            abort_if($branchId && (int) $warehouse->branch_id !== (int) $branchId, 403, 'That warehouse belongs to another branch.');

            return [$from, $to, [$warehouse->id]];
        }

        return [$from, $to, $branchId ? Warehouse::where('branch_id', $branchId)->pluck('id')->all() : null];
    }

    private function report(CarbonInterface $from, CarbonInterface $to, array $report): JsonResponse
    {
        return $this->success(['from' => $from->toDateString(), 'to' => $to->toDateString(), ...$report]);
    }
}
