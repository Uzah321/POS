<?php

namespace App\Support;

use App\Models\IngredientStockAdjustment;
use App\Models\StockAdjustment;
use Carbon\CarbonInterface;

/**
 * The production runs of a period (ProductionController), put back together
 * from what each left behind: PRD-X is what it made, PRD-X-OUT the raw
 * materials (products) it used and PRD-X-I1… the ingredients.
 */
final class ProductionRuns
{
    /**
     * Newest first.
     *
     * @param  CarbonInterface  $from  first day (the shop's), from its start
     * @param  CarbonInterface  $to    last day (the shop's), to its end
     * @param  array<int>|null  $warehouseIds  null: every warehouse
     * @param  callable(\Illuminate\Database\Eloquent\Builder): mixed  $scopeProducts  narrows the products made
     * @return array<int, array<string, mixed>>
     */
    public static function between(CarbonInterface $from, CarbonInterface $to, ?array $warehouseIds, callable $scopeProducts): array
    {
        $withProduct = ['items.product' => fn ($q) => $q->withTrashed()->with('unit:id,abbreviation')];

        $runs = StockAdjustment::query()
            ->with([...$withProduct, 'user:id,name', 'warehouse:id,name'])
            ->where('reference', 'like', 'PRD-%')
            ->where('reference', 'not like', 'PRD-%-OUT')
            ->whereBetween('created_at', [$from->copy()->startOfDay()->utc(), $to->copy()->endOfDay()->utc()])
            ->when($warehouseIds !== null, fn ($q) => $q->whereIn('warehouse_id', $warehouseIds))
            ->whereHas('items.product', fn ($q) => $scopeProducts($q->withTrashed()))
            ->latest('id')
            ->get();

        $materials = $runs->pluck('reference')->chunk(500)
            ->flatMap(fn ($refs) => StockAdjustment::with($withProduct)->whereIn('reference', $refs->map(fn ($r) => "{$r}-OUT"))->get())
            ->keyBy(fn ($a) => substr($a->reference, 0, -4));

        // A run's ingredient lines are written with it, so within moments of it.
        $ingredients = $runs->isEmpty() ? collect() : IngredientStockAdjustment::query()
            ->with(['ingredient' => fn ($q) => $q->withTrashed()->with('unit:id,abbreviation')])
            ->where('reference', 'like', 'PRD-%')
            ->whereBetween('created_at', [$runs->min('created_at')->copy()->subMinute(), $runs->max('created_at')->copy()->addMinute()])
            ->orderBy('id')
            ->get()
            ->groupBy(fn ($a) => preg_replace('/-I\d+$/', '', $a->reference));

        return $runs->map(function (StockAdjustment $run) use ($materials, $ingredients) {
            $made = $run->items->first();
            $quantity = (float) $made->quantity_adjusted;
            $unitCost = (float) $made->cost_price;
            $at = ShopTime::local($run->created_at);
            $notes = str_contains((string) $run->reason, ' — ') ? explode(' — ', $run->reason, 2)[1] : null;

            return [
                'reference'  => $run->reference,
                'date'       => $at->toDateString(),
                'time'       => $at->format('H:i'),
                'product_id' => $made->product_id,
                'code'       => $made->product?->sku ?: ($made->product?->barcode ?: ''),
                'product'    => $made->product?->name ?? '(deleted product)',
                'unit'       => $made->product?->unit?->abbreviation,
                'quantity'   => $quantity,
                // Break Bulk: cases opened into single items, not something made.
                'case_break' => str_starts_with((string) $notes, 'Case break'),
                'used'       => [
                    ...($ingredients[$run->reference] ?? collect())->map(fn ($line) => [
                        'name'     => $line->ingredient?->name ?? '(deleted ingredient)',
                        'unit'     => $line->ingredient?->unit?->abbreviation ?: $line->ingredient?->stock_unit,
                        'quantity' => -(float) $line->quantity_adjusted,
                    ])->all(),
                    ...($materials[$run->reference]?->items ?? collect())->map(fn ($line) => [
                        'name'     => $line->product?->name ?? '(deleted product)',
                        'unit'     => $line->product?->unit?->abbreviation,
                        'quantity' => -(float) $line->quantity_adjusted,
                    ])->all(),
                ],
                'total_cost' => round($quantity * $unitCost, 6),
                'unit_cost'  => $unitCost,
                'made_by'    => $run->user?->name,
                'warehouse'  => $run->warehouse?->name,
                'notes'      => $notes,
            ];
        })->all();
    }
}
