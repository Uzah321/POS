<?php

namespace App\Support;

use App\Models\Product;
use Illuminate\Database\Eloquent\Builder;
use Illuminate\Support\Collection;
use Illuminate\Support\Facades\DB;

/**
 * What the stock on hand is worth, at cost and at selling price. The Inventory
 * page, every report tab and the balance sheet value stock through here, so
 * they all show the same figure.
 *
 * Only stock there to sell counts: an active product whose stock is tracked,
 * never one marked Not for sale (cleaning materials) or a made-to-order item (its "stock" is only how many its ingredients
 * could make) and never a balance below zero. A variant is valued at its own
 * prices when it has them, as the till charges it.
 */
class StockValuation
{
    /** The products whose stock has a value, in this branch (null: every branch). Narrow it further before byProduct(). */
    public static function products(?int $branchId): Builder
    {
        return Product::query()
            ->select('products.id')
            ->where('products.is_active', true)
            ->where('products.track_stock', true)
            ->where('products.not_for_sale', false)
            ->where('products.made_to_order', false)
            ->when($branchId, fn ($q) => $q->where('products.branch_id', $branchId));
    }

    /**
     * Each product's stock value, keyed by product id.
     *
     * @return Collection<int, array{cost_value: float, selling_value: float, no_cost: bool, no_price: bool}>
     */
    public static function byProduct(Builder $products, ?int $warehouseId = null): Collection
    {
        return DB::table('stocks')
            ->join('products', 'products.id', '=', 'stocks.product_id')
            ->leftJoin('product_variants', 'product_variants.id', '=', 'stocks.product_variant_id')
            ->whereIn('stocks.product_id', $products)
            ->when($warehouseId, fn ($q) => $q->where('stocks.warehouse_id', $warehouseId))
            ->groupBy('stocks.product_id', 'stocks.product_variant_id')
            ->selectRaw('stocks.product_id, SUM(stocks.quantity) as qty,
                MAX(COALESCE(NULLIF(product_variants.cost_price, 0), products.cost_price, 0)) as unit_cost,
                MAX(COALESCE(NULLIF(product_variants.selling_price, 0), products.selling_price, 0)) as unit_price')
            ->get()
            ->filter(fn ($row) => (float) $row->qty > 0)
            ->groupBy('product_id')
            ->map(fn ($rows) => [
                'cost_value'    => $rows->sum(fn ($r) => (float) $r->qty * (float) $r->unit_cost),
                'selling_value' => $rows->sum(fn ($r) => (float) $r->qty * (float) $r->unit_price),
                'no_cost'       => $rows->contains(fn ($r) => (float) $r->unit_cost <= 0),
                'no_price'      => $rows->contains(fn ($r) => (float) $r->unit_price <= 0),
            ]);
    }

    /**
     * Ingredients on hand at cost (a restaurant's raw stock), in warehouses of
     * this branch (null: every branch). Active ingredients only, as for products.
     *
     * @return array{value: float, items: int, without_cost: int}
     */
    public static function ingredients(?int $branchId): array
    {
        $rows = DB::table('ingredient_stocks')
            ->join('ingredients', 'ingredients.id', '=', 'ingredient_stocks.ingredient_id')
            ->join('warehouses', 'warehouses.id', '=', 'ingredient_stocks.warehouse_id')
            ->whereNull('ingredients.deleted_at')
            ->where('ingredients.is_active', true)
            ->when($branchId, fn ($q) => $q->where('warehouses.branch_id', $branchId))
            ->groupBy('ingredients.id', 'ingredients.cost_price')
            ->selectRaw('ingredients.id, ingredients.cost_price, SUM(ingredient_stocks.quantity) as qty')
            ->get()
            ->filter(fn ($r) => (float) $r->qty > 0);

        return [
            'value'        => (float) $rows->sum(fn ($r) => (float) $r->qty * (float) $r->cost_price),
            'items'        => $rows->count(),
            'without_cost' => $rows->filter(fn ($r) => (float) $r->cost_price <= 0)->count(),
        ];
    }
}
