<?php

namespace App\Support;

use App\Models\GoodsReceipt;
use App\Models\Ingredient;
use App\Models\IngredientStockAdjustment;
use App\Models\Product;
use App\Models\StockAdjustment;
use App\Models\Supplier;
use Carbon\CarbonInterface;
use Illuminate\Support\Collection;
use Illuminate\Support\Facades\DB;

/**
 * Goods received (GRVs), from both ways stock comes in from a supplier:
 *  - received on a purchase order (goods_receipts, GR-…);
 *  - added as a delivery: products (GRV-…: Add Stock, an Excel import that
 *    adds) and ingredients (type "in", but for their opening stock).
 *
 * These are the same deliveries StockMovements counts as GRV and
 * IngredientMovements as Received.
 */
final class GoodsReceived
{
    /**
     * Each invoice's goods, newest first. GRVs with the same supplier and
     * invoice number are one invoice (a part delivery, or ingredients, which
     * are added one at a time); a GRV with no invoice number stands alone.
     *
     * A purchase order's GRV is in the period by its received date (what was
     * typed on it), an added delivery by the shop's day it was added.
     *
     * @param  CarbonInterface  $from  first day (the shop's)
     * @param  CarbonInterface  $to    last day (the shop's)
     * @param  array<int>|null  $warehouseIds  null: every warehouse
     * @param  callable(\Illuminate\Database\Eloquent\Builder): mixed  $scopeProducts  a GRV shows if any of its products is one of these
     * @param  callable(\Illuminate\Database\Eloquent\Builder): mixed  $scopeIngredients
     * @return array<int, array<string, mixed>>
     */
    public static function invoices(CarbonInterface $from, CarbonInterface $to, ?array $warehouseIds, callable $scopeProducts, callable $scopeIngredients): array
    {
        [$first, $last] = [$from->toDateString(), $to->toDateString()];
        $within = fn ($q) => $q->when($warehouseIds !== null, fn ($q) => $q->whereIn('warehouse_id', $warehouseIds));
        $withProduct = ['items.product' => fn ($q) => $q->withTrashed()->with('unit:id,abbreviation')];
        $withSupplier = ['supplier' => fn ($q) => $q->withTrashed()->select('id', 'name')];
        $oneOfThese = fn ($q) => $scopeProducts($q->withTrashed());

        $receipts = GoodsReceipt::query()
            ->with([...$withProduct, 'purchaseOrder:id,reference,supplier_id', 'purchaseOrder.supplier' => $withSupplier['supplier'], 'receiver:id,name', 'warehouse:id,name'])
            ->tap($within)
            ->whereDate('received_date', '>=', $first)
            ->whereDate('received_date', '<=', $last)
            ->whereHas('items.product', $oneOfThese)
            ->get()
            ->map(fn (GoodsReceipt $gr) => self::grv(
                $gr, $gr->purchaseOrder?->supplier, $gr->received_date->toDateString(), $gr->receiver?->name, $gr->purchaseOrder?->reference, $gr->notes,
                $gr->items->map(fn ($i) => self::line($i->product, $i->product?->unit?->abbreviation, (float) $i->quantity, (float) $i->unit_cost)),
            ));

        $added = StockAdjustment::query()
            ->with([...$withProduct, ...$withSupplier, 'user:id,name', 'warehouse:id,name'])
            ->tap($within)
            ->where('reference', 'like', 'GRV-%')
            ->whereShopDays('created_at', $first, $last)
            ->whereHas('items.product', $oneOfThese)
            ->get()
            ->map(fn (StockAdjustment $a) => self::grv(
                $a, $a->supplier, ShopTime::local($a->created_at)->toDateString(), $a->user?->name, null, $a->reason,
                $a->items->map(fn ($i) => self::line($i->product, $i->product?->unit?->abbreviation, (float) $i->quantity_adjusted, (float) $i->cost_price)),
            ));

        $ingredients = self::ingredientDeliveries(IngredientStockAdjustment::query())
            ->with(['ingredient' => fn ($q) => $q->withTrashed()->with('unit:id,abbreviation'), ...$withSupplier, 'user:id,name', 'warehouse:id,name'])
            ->tap($within)
            ->whereShopDays('created_at', $first, $last)
            ->whereHas('ingredient', fn ($q) => $scopeIngredients($q->withTrashed()))
            ->get()
            ->map(fn (IngredientStockAdjustment $a) => self::grv(
                $a, $a->supplier, ShopTime::local($a->created_at)->toDateString(), $a->user?->name, null, $a->reason,
                // An ingredient's delivery doesn't ask what it cost.
                collect([self::line($a->ingredient, $a->ingredient?->unit?->abbreviation ?: $a->ingredient?->stock_unit, (float) $a->quantity_adjusted, 0)]),
            ));

        return collect([...$receipts, ...$added, ...$ingredients])
            ->sortBy([['date', 'desc'], ['at', 'desc'], ['reference', 'desc']])
            ->groupBy(fn (array $g) => $g['invoice_number'] !== null
                ? "{$g['supplier_id']}|" . mb_strtolower($g['invoice_number'])
                : $g['reference'])
            ->map(fn (Collection $grvs) => self::invoice($grvs))
            ->values()
            ->all();
    }

    /** Narrows products to those a supplier supplies: on an order to them that wasn't cancelled, or added as a delivery from them. */
    public static function suppliedBy($products, int $supplierId)
    {
        return $products->where(fn ($q) => $q
            ->whereIn('products.id', DB::table('purchase_order_items')
                ->join('purchase_orders', 'purchase_orders.id', '=', 'purchase_order_items.purchase_order_id')
                ->where('purchase_orders.supplier_id', $supplierId)
                ->where('purchase_orders.status', '<>', 'cancelled')
                ->select('purchase_order_items.product_id'))
            ->orWhereIn('products.id', DB::table('stock_adjustment_items')
                ->join('stock_adjustments', 'stock_adjustments.id', '=', 'stock_adjustment_items.stock_adjustment_id')
                ->where('stock_adjustments.supplier_id', $supplierId)
                ->select('stock_adjustment_items.product_id')));
    }

    /** Narrows ingredients to those a supplier supplies: named among the ingredient's vendors, or added as a delivery from them. */
    public static function ingredientsSuppliedBy($ingredients, int $supplierId)
    {
        return $ingredients->where(fn ($q) => $q
            ->whereHas('vendors', fn ($q) => $q->where('supplier_id', $supplierId))
            ->orWhereIn('ingredients.id', DB::table('ingredient_stock_adjustments')->where('supplier_id', $supplierId)->select('ingredient_id')));
    }

    /**
     * How much of each item came from one supplier while stock moved in the
     * period: the part of its GRV Qty that is theirs, dated as the movement
     * reports date it (when it went into stock).
     *
     * @return array{products: Collection<int, float>, ingredients: Collection<int, float>}
     */
    public static function quantitiesFrom(int $supplierId, CarbonInterface $from, CarbonInterface $to, ?array $warehouseIds): array
    {
        $days = [$from->toDateString(), $to->toDateString()];
        $within = fn ($q, string $column) => $q->when($warehouseIds !== null, fn ($q) => $q->whereIn($column, $warehouseIds));

        $received = $within(DB::table('goods_receipt_items')
            ->join('goods_receipts', 'goods_receipts.id', '=', 'goods_receipt_items.goods_receipt_id')
            ->join('purchase_orders', 'purchase_orders.id', '=', 'goods_receipts.purchase_order_id'), 'goods_receipts.warehouse_id')
            ->where('purchase_orders.supplier_id', $supplierId)
            ->whereShopDays('goods_receipts.created_at', ...$days)
            ->groupBy('goods_receipt_items.product_id')
            ->selectRaw('goods_receipt_items.product_id as id, SUM(goods_receipt_items.quantity) as quantity')
            ->get();
        $added = $within(DB::table('stock_adjustment_items')
            ->join('stock_adjustments', 'stock_adjustments.id', '=', 'stock_adjustment_items.stock_adjustment_id'), 'stock_adjustments.warehouse_id')
            ->where('stock_adjustments.supplier_id', $supplierId)
            ->whereShopDays('stock_adjustment_items.created_at', ...$days)
            ->groupBy('stock_adjustment_items.product_id')
            ->selectRaw('stock_adjustment_items.product_id as id, SUM(stock_adjustment_items.quantity_after - stock_adjustment_items.quantity_before) as quantity')
            ->get();
        $ingredients = $within(self::ingredientDeliveries(DB::table('ingredient_stock_adjustments')), 'warehouse_id')
            ->where('supplier_id', $supplierId)
            ->whereShopDays('created_at', ...$days)
            ->groupBy('ingredient_id')
            ->selectRaw('ingredient_id as id, SUM(quantity_after - quantity_before) as quantity')
            ->get();
        $sum = fn (Collection $rows) => $rows->groupBy('id')->map(fn ($r) => (float) $r->sum('quantity'));

        return ['products' => $sum($received->concat($added)), 'ingredients' => $sum($ingredients)];
    }

    /** Ingredient stock added as a delivery, as IngredientMovements tells it apart. */
    private static function ingredientDeliveries($query)
    {
        return $query->where('type', 'in')
            ->where('reference', 'not like', 'PRD-%')
            ->whereRaw("COALESCE(reason, '') <> 'Opening stock'");
    }

    private static function grv(GoodsReceipt|StockAdjustment|IngredientStockAdjustment $record, ?Supplier $supplier, string $date, ?string $by, ?string $order, ?string $notes, Collection $lines): array
    {
        $number = trim((string) $record->invoice_number);
        $entered = ShopTime::local($record->created_at)->toDateString();

        return [
            'reference'      => $record->reference,
            'date'           => $date,
            'at'             => $record->created_at->toIso8601String(),
            // When it went into stock, if that wasn't the day it's dated.
            'entered'        => $entered !== $date ? $entered : null,
            'supplier_id'    => $supplier?->id,
            'supplier'       => $supplier?->name,
            'invoice_number' => $number !== '' ? $number : null,
            'invoice_date'   => $record->invoice_date?->toDateString(),
            'invoice_amount' => $record->invoice_amount !== null ? (float) $record->invoice_amount : null,
            'order'          => $order,
            'received_by'    => $by,
            'warehouse'      => $record->warehouse?->name,
            // What Add Stock writes when no reason is given says nothing here.
            'notes'          => in_array($notes, ['Delivery', 'Manual stock addition'], true) ? null : $notes,
            'lines'          => $lines->values()->all(),
        ];
    }

    private static function line(Product|Ingredient|null $item, ?string $unit, float $quantity, float $unitCost): array
    {
        return [
            'code'        => $item?->sku ?: ($item?->barcode ?: ''),
            'description' => $item?->name ?? '(deleted item)',
            'unit'        => $unit,
            'quantity'    => $quantity,
            // null: no cost was entered, which isn't the same as free.
            'unit_cost'   => $unitCost > 0 ? $unitCost : null,
            'total'       => round($quantity * $unitCost, 6),
        ];
    }

    /** One invoice from its GRVs, newest first. */
    private static function invoice(Collection $grvs): array
    {
        $first = $grvs->first();
        $lines = $grvs->flatMap(fn (array $g) => array_map(fn (array $line) => ['reference' => $g['reference'], ...$line], $g['lines']));
        // Each part delivery of an invoice is asked its amount: the same one
        // again is the whole invoice's, not another to add.
        $amounts = $grvs->pluck('invoice_amount')->reject(fn ($v) => $v === null)->unique();

        return [
            'key'            => $first['reference'],
            'supplier_id'    => $first['supplier_id'],
            'supplier'       => $first['supplier'],
            'invoice_number' => $first['invoice_number'],
            'invoice_date'   => $grvs->pluck('invoice_date')->filter()->first(),
            'invoice_amount' => $amounts->isEmpty() ? null : round($amounts->sum(), 6),
            'date'           => $first['date'],
            'grvs'           => $grvs->map(fn (array $g) => array_intersect_key($g, array_flip(['reference', 'date', 'entered', 'order', 'received_by', 'warehouse', 'notes'])))->values()->all(),
            'lines'          => $lines->values()->all(),
            'total'          => round($lines->sum('total'), 6),
            // Whether some line's cost wasn't entered, so the total is short of it.
            'uncosted'       => $lines->contains(fn (array $line) => $line['unit_cost'] === null),
        ];
    }
}
