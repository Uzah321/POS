<?php

namespace App\Http\Controllers\Api;

use App\Models\Warehouse;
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
        $branchId = $this->effectiveBranchId($request);
        $businessType = $this->effectiveBusinessType($request);

        return $this->report($from, $to, StockMovements::report($from, $to, $warehouseIds, fn ($q) => $q
            // The branch's products, and any an older import left without one.
            ->when($branchId, fn ($q) => $q->where(fn ($q) => $q->where('branch_id', $branchId)->orWhereNull('branch_id')))
            ->when($businessType, fn ($q) => $this->scopeProductsToBusinessType($q, $businessType))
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
        $businessType = $this->effectiveBusinessType($request);

        return $this->report($from, $to, IngredientMovements::report($from, $to, $warehouseIds, fn ($q) => $q
            // As the Ingredients page lists them: not those only the other shop's recipes use.
            ->when($businessType, fn ($q) => $q->where(fn ($q) => $q
                ->whereDoesntHave('recipeLines.product')
                ->orWhereHas('recipeLines.product', fn ($p) => $this->scopeProductsToBusinessType($p, $businessType))))));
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
