<?php

namespace App\Support;

use App\Models\IngredientStockAdjustment;
use App\Models\StockAdjustment;
use Carbon\CarbonInterface;

/** Who took what: the stock issued in a period (StockIssueController), an item a line. */
final class StockIssues
{
    /**
     * Newest first.
     *
     * @param  CarbonInterface  $from  first day (the shop's), from its start
     * @param  CarbonInterface  $to    last day (the shop's), to its end
     * @param  array<int>|null  $warehouseIds  null: every warehouse
     * @param  'all'|'products'|'internal'|'ingredients'  $items  all: products and ingredients; internal: products marked Not for sale
     * @return array<int, array<string, mixed>>
     */
    public static function between(CarbonInterface $from, CarbonInterface $to, ?array $warehouseIds, string $items): array
    {
        $issues = fn ($query) => $query
            ->with(['user:id,name', 'warehouse:id,name'])
            ->whereNotNull('issued_to')
            ->whereBetween('created_at', [$from->copy()->startOfDay()->utc(), $to->copy()->endOfDay()->utc()])
            ->when($warehouseIds !== null, fn ($q) => $q->whereIn('warehouse_id', $warehouseIds))
            ->get();

        $line = function ($issue, string $reference, $item, ?string $unit, $quantity) {
            $at = ShopTime::local($issue->created_at);

            return [
                'id'          => class_basename($issue) . $issue->id . '-' . ($item?->id ?? 0),
                'at'          => $issue->created_at->toIso8601String(),
                'date'        => $at->toDateString(),
                'time'        => $at->format('H:i'),
                'reference'   => $reference,
                'code'        => $item?->sku ?: ($item?->barcode ?: ''),
                'description' => $item?->name ?? '(deleted item)',
                'unit'        => $unit,
                'quantity'    => -(float) $quantity,
                'issued_to'   => $issue->issued_to,
                'reason'      => $issue->reason,
                'issued_by'   => $issue->user?->name,
                'warehouse'   => $issue->warehouse?->name,
            ];
        };

        $lines = collect();
        if ($items !== 'ingredients') {
            $lines = $lines->concat($issues(StockAdjustment::query())
                ->load(['items.product' => fn ($q) => $q->withTrashed()->with('unit:id,abbreviation')])
                ->flatMap(fn ($issue) => $issue->items
                    ->filter(fn ($item) => $items !== 'internal' || $item->product?->not_for_sale)
                    ->map(fn ($item) => $line($issue, $issue->reference, $item->product, $item->product?->unit?->abbreviation, $item->quantity_adjusted))));
        }
        if (in_array($items, ['all', 'ingredients'], true)) {
            $lines = $lines->concat($issues(IngredientStockAdjustment::query())
                ->load(['ingredient' => fn ($q) => $q->withTrashed()->with('unit:id,abbreviation')])
                ->map(fn ($issue) => $line($issue, preg_replace('/-I\d+$/', '', $issue->reference), $issue->ingredient,
                    $issue->ingredient?->unit?->abbreviation ?: $issue->ingredient?->stock_unit, $issue->quantity_adjusted)));
        }

        return $lines->sortByDesc('at')->values()->all();
    }
}
