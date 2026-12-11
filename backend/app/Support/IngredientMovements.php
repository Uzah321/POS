<?php

namespace App\Support;

use App\Models\Ingredient;
use App\Models\IngredientStock;
use App\Models\Setting;
use App\Models\Warehouse;
use Carbon\CarbonInterface;
use Illuminate\Database\Query\Builder;
use Illuminate\Support\Carbon;
use Illuminate\Support\Facades\DB;

/**
 * Kitchen Ingredients: StockMovements' report for ingredients — each one's
 * stock at the start of a period, what moved it, and its stock at the end,
 * worked back the same way from what's in stock now.
 *
 *   Received   — stock added as a delivery
 *   Sales      — what the recipes of Made on Order items sold took, less
 *                voids and refunds (IngredientUsage)
 *   Production — what production runs took (PRD-…)
 *   Wastage    — written off (Remove Stock)
 *   Issued     — Issue Stock
 *   Adjusted   — corrections, stocktakes and opening stock
 *
 * Sales and stocktakes only began recording what they did to ingredients
 * when this report was added (the ingredient_usage_since setting). Before
 * that, a sale is taken to have used what the recipes say now, and a
 * stocktake to have changed what it counted less what it expected.
 */
final class IngredientMovements
{
    /** Columns, each as a stock change (+ in, − out). */
    private const KINDS = ['received', 'sales', 'production', 'wastage', 'issued', 'adjusted'];

    /** Those shown as how many went out. */
    private const OUT = ['sales', 'production', 'wastage', 'issued'];

    /**
     * @param  CarbonInterface  $from  first day (the shop's), from its start
     * @param  CarbonInterface  $to    last day (the shop's), to its end
     * @param  array<int>|null  $warehouseIds  null: every warehouse
     * @param  callable(\Illuminate\Database\Eloquent\Builder): mixed  $scopeIngredients  narrows the ingredients listed
     * @return array{rows: array<int, array<string, mixed>>, totals: array<string, float>, has_issued: bool, estimated_before: ?string}
     */
    public static function report(CarbonInterface $from, CarbonInterface $to, ?array $warehouseIds, callable $scopeIngredients): array
    {
        $start = $from->copy()->startOfDay()->utc();
        $end = $to->copy()->endOfDay()->utc();
        $since = self::recordedSince();

        $ingredients = Ingredient::query()
            ->with('unit:id,abbreviation')
            ->tap($scopeIngredients)
            ->orderBy('name')
            ->get(['id', 'name', 'sku', 'barcode', 'unit_id', 'stock_unit']);

        $onHand = IngredientStock::query()
            ->when($warehouseIds !== null, fn ($q) => $q->whereIn('warehouse_id', $warehouseIds))
            ->groupBy('ingredient_id')
            ->selectRaw('ingredient_id, SUM(quantity) as quantity')
            ->pluck('quantity', 'ingredient_id');

        // [ingredient_id][kind] => change during the period; $after: every change since it ended
        $moves = [];
        $after = [];
        foreach (self::movements($start, $end, $since, $warehouseIds) as [$kind, $rows]) {
            foreach ($rows as $row) {
                $moves[$row->ingredient_id][$kind] = ($moves[$row->ingredient_id][$kind] ?? 0) + (float) $row->in_period;
                $after[$row->ingredient_id] = ($after[$row->ingredient_id] ?? 0) + (float) $row->after_period;
            }
        }

        $rows = [];
        $totals = array_fill_keys(['opening', ...self::KINDS, 'closing'], 0.0);
        foreach ($ingredients as $ingredient) {
            $in = array_map(fn ($kind) => (float) ($moves[$ingredient->id][$kind] ?? 0), array_combine(self::KINDS, self::KINDS));
            $closing = (float) ($onHand[$ingredient->id] ?? 0) - ($after[$ingredient->id] ?? 0.0);

            $values = ['opening' => self::qty($closing - array_sum($in))];
            foreach ($in as $kind => $change) {
                $values[$kind] = self::qty(in_array($kind, self::OUT, true) ? -$change : $change);
            }
            $values['closing'] = self::qty($closing);
            if (! array_filter($values, fn ($v) => $v != 0)) {
                continue; // nothing on hand and nothing moved
            }
            foreach ($values as $key => $value) {
                $totals[$key] += $value;
            }
            $rows[] = [
                'ingredient_id' => $ingredient->id,
                'code'          => $ingredient->sku ?: ($ingredient->barcode ?: ''),
                'barcode'       => $ingredient->barcode,
                'description'   => $ingredient->name,
                'unit'          => $ingredient->unit?->abbreviation ?: $ingredient->stock_unit,
                ...$values,
            ];
        }

        return [
            'rows'             => $rows,
            'totals'           => array_map(fn ($v) => self::qty($v), $totals),
            'has_issued'       => $totals['issued'] != 0,
            // The shop's day recording began, when the period reaches back past it.
            'estimated_before' => $since && $start->lt($since) ? ShopTime::local($since)->toDateString() : null,
        ];
    }

    /** When sales and stocktakes began recording what they did to ingredients (null: always have). */
    private static function recordedSince(): ?Carbon
    {
        $since = Setting::get('ingredient_usage_since');

        return $since ? Carbon::parse($since, 'UTC') : null;
    }

    /**
     * Each source of stock changes since $start, summed per ingredient as
     * in_period (to $end) and after_period (after $end), + in / − out.
     *
     * @return iterable<array{0: string, 1: iterable<object>}>
     */
    private static function movements(CarbonInterface $start, CarbonInterface $end, ?CarbonInterface $since, ?array $warehouseIds): iterable
    {
        $in = fn (string $at, string $qty) => "SUM(CASE WHEN {$at} <= ? THEN {$qty} ELSE 0 END) as in_period, "
            . "SUM(CASE WHEN {$at} > ? THEN {$qty} ELSE 0 END) as after_period";
        $within = fn (Builder $q, string $column) => $q->when($warehouseIds !== null, fn ($q) => $q->whereIn($column, $warehouseIds));

        // Sold, and put back by a void or refund.
        yield ['sales', $within(DB::table('ingredient_usages'), 'warehouse_id')
            ->where('created_at', '>=', $start)
            ->groupBy('ingredient_id')
            ->selectRaw('ingredient_id, ' . $in('created_at', '-quantity'), [$end, $end])
            ->get()];

        // Deliveries, wastage, issues, production and corrections, by what
        // they actually changed (after − before).
        $kind = "CASE WHEN reference LIKE 'PRD-%' THEN 'production' "
            . "WHEN type = 'damage' THEN 'wastage' "
            . "WHEN type = 'out' THEN 'issued' "
            . "WHEN type = 'in' AND COALESCE(reason, '') <> 'Opening stock' THEN 'received' ELSE 'adjusted' END";
        $adjustments = $within(DB::table('ingredient_stock_adjustments'), 'warehouse_id')
            ->where('created_at', '>=', $start)
            ->groupBy('ingredient_id')
            ->groupByRaw($kind)
            ->selectRaw("ingredient_id, {$kind} as kind, " . $in('created_at', '(quantity_after - quantity_before)'), [$end, $end])
            ->get()
            ->groupBy('kind');
        foreach ($adjustments as $adjustmentKind => $rows) {
            yield [$adjustmentKind, $rows];
        }

        // ── From before any of it was recorded ──
        if (! $since || $start->gte($since)) {
            return;
        }
        $recipe = fn () => $within(DB::table('sale_items')
            ->join('sales', 'sales.id', '=', 'sale_items.sale_id')
            ->join('products', 'products.id', '=', 'sale_items.product_id')
            ->join('product_ingredients', 'product_ingredients.product_id', '=', 'products.id'), 'sales.warehouse_id')
            ->where('products.made_to_order', true)
            ->groupBy('product_ingredients.ingredient_id');
        $at = fn (Builder $q, string $column) => $q->whereRaw("{$column} >= ?", [$start])->whereRaw("{$column} < ?", [$since]);

        yield ['sales', $at($recipe(), 'sale_items.created_at')
            ->selectRaw('product_ingredients.ingredient_id, ' . $in('sale_items.created_at', '-(sale_items.quantity * product_ingredients.quantity)'), [$end, $end])
            ->get()];

        $voidedAt = 'COALESCE(sales.voided_at, sales.updated_at)';
        yield ['sales', $at($recipe()->where('sales.status', 'voided'), $voidedAt)
            ->selectRaw('product_ingredients.ingredient_id, ' . $in($voidedAt, '(sale_items.quantity * product_ingredients.quantity)'), [$end, $end])
            ->get()];

        yield ['sales', $at($recipe()
                ->join('refund_items', 'refund_items.sale_item_id', '=', 'sale_items.id')
                ->join('refunds', 'refunds.id', '=', 'refund_items.refund_id')
                ->where('refund_items.restock', true), 'refunds.created_at')
            ->selectRaw('product_ingredients.ingredient_id, ' . $in('refunds.created_at', '(refund_items.quantity * product_ingredients.quantity)'), [$end, $end])
            ->get()];

        $completedAt = 'COALESCE(stocktakes.completed_at, stocktakes.updated_at)';
        yield ['adjusted', $at(DB::table('stocktake_items')
                ->join('stocktakes', 'stocktakes.id', '=', 'stocktake_items.stocktake_id')
                ->leftJoin('ingredient_stocks', 'ingredient_stocks.id', '=', 'stocktake_items.ingredient_stock_id')
                ->where('stocktakes.status', 'completed')
                ->whereNotNull('stocktake_items.ingredient_id')
                ->whereNotNull('stocktake_items.counted_qty'), $completedAt)
            ->when($warehouseIds !== null, fn ($q) => $q->where(fn ($q) => $q->whereIn('ingredient_stocks.warehouse_id', $warehouseIds)
                ->orWhere(fn ($q) => $q->whereNull('stocktake_items.ingredient_stock_id')
                    ->whereIn('stocktakes.branch_id', Warehouse::whereIn('id', $warehouseIds)->select('branch_id')))))
            ->groupBy('stocktake_items.ingredient_id')
            ->selectRaw('stocktake_items.ingredient_id, ' . $in($completedAt, '(stocktake_items.counted_qty - stocktake_items.expected_qty)'), [$end, $end])
            ->get()];
    }

    /** Rounded to 3 places (kg), without -0. */
    private static function qty(float $n): float
    {
        $r = round($n, 3);

        return $r == 0 ? 0.0 : $r;
    }
}
