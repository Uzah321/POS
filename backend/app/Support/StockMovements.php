<?php

namespace App\Support;

use App\Models\Product;
use App\Models\Stock;
use App\Models\Warehouse;
use Carbon\CarbonInterface;
use Illuminate\Database\Query\Builder;
use Illuminate\Support\Facades\DB;

/**
 * Inventory Transactions Movement: for each product, its stock at the start
 * of a period, what moved it during the period, and its stock at the end.
 *
 * Stock isn't kept as a ledger, so the movements come from the records each
 * change leaves behind, dated when the stock changed:
 *   Sales      — sale lines (when rung up), less voids and restocked refunds
 *   GRV        — goods received against purchase orders, and stock added
 *                as a delivery (Add Stock, an Excel import that adds)
 *   Transfers  — out when dispatched, in when received, back if cancelled
 *   Adjusted   — stock adjustments (other stock added, wastage, corrections,
 *                opening stock, Excel imports that set it) and stocktakes
 *   Issued     — stock taken out to make something (production) or issued
 *                to someone (Issue Stock: an "out" adjustment)
 *   Produced   — finished goods a production run made
 *
 * The closing figure is worked back from the stock on hand now, less
 * everything that moved it since the period ended, so a period ending today
 * closes on exactly what's on hand; the opening is the closing less the
 * period's movements. Changes that leave no record would end up in an older
 * period's opening — every change the app makes leaves one since this
 * report was added; before, a stocktake's change is taken from its counts.
 */
final class StockMovements
{
    /** Columns, each as a stock change (+ in, − out). */
    private const KINDS = ['sales', 'grv', 'transfers', 'adjusted', 'issued', 'produced'];

    /**
     * @param  CarbonInterface  $from  first day (the shop's), from its start
     * @param  CarbonInterface  $to    last day (the shop's), to its end
     * @param  array<int>|null  $warehouseIds  null: every warehouse
     * @param  callable(\Illuminate\Database\Eloquent\Builder): mixed  $scopeProducts  narrows the products listed
     * @return array{rows: array<int, array<string, mixed>>, totals: array<string, float>, has_produced: bool}
     */
    public static function report(CarbonInterface $from, CarbonInterface $to, ?array $warehouseIds, callable $scopeProducts): array
    {
        $start = $from->copy()->startOfDay()->utc();
        $end = $to->copy()->endOfDay()->utc();

        $products = Product::query()
            ->with('unit:id,abbreviation')
            ->where('track_stock', true)
            ->where('made_to_order', false)
            ->tap($scopeProducts)
            ->orderBy('name')
            ->get(['id', 'name', 'sku', 'barcode', 'unit_id', 'category_id']);

        $onHand = Stock::query()
            ->when($warehouseIds !== null, fn($q) => $q->whereIn('warehouse_id', $warehouseIds))
            ->whereIn('product_id', $products->pluck('id'))
            ->groupBy('product_id')
            ->selectRaw('product_id, SUM(quantity) as quantity')
            ->pluck('quantity', 'product_id');

        // [product_id][kind] => ['in' => change during the period, 'after' => change since it ended]
        $moves = [];
        foreach (self::movements($start, $end, $warehouseIds) as [$kind, $rows]) {
            foreach ($rows as $row) {
                $m = &$moves[$row->product_id][$kind];
                $m['in'] = ($m['in'] ?? 0) + (float) $row->in_period;
                $m['after'] = ($m['after'] ?? 0) + (float) $row->after_period;
                unset($m);
            }
        }

        $rows = [];
        $totals = array_fill_keys(['opening', ...self::KINDS, 'closing'], 0.0);
        foreach ($products as $product) {
            $in = [];
            $after = 0.0;
            foreach (self::KINDS as $kind) {
                $in[$kind] = (float) ($moves[$product->id][$kind]['in'] ?? 0);
                $after += (float) ($moves[$product->id][$kind]['after'] ?? 0);
            }
            $closing = (float) ($onHand[$product->id] ?? 0) - $after;
            $opening = $closing - array_sum($in);

            $row = [
                'product_id'  => $product->id,
                'code'        => $product->sku ?: ($product->barcode ?: ''),
                'barcode'     => $product->barcode,
                'description' => $product->name,
                'unit'        => $product->unit?->abbreviation,
                'opening'     => self::qty($opening),
                // Out of stock, shown as how many went out.
                'sales'       => self::qty(-$in['sales']),
                'grv'         => self::qty($in['grv']),
                'transfers'   => self::qty($in['transfers']),
                'adjusted'    => self::qty($in['adjusted']),
                'issued'      => self::qty(-$in['issued']),
                'produced'    => self::qty($in['produced']),
                'closing'     => self::qty($closing),
            ];
            $values = array_slice($row, 5);
            if (! array_filter($values, fn($v) => $v != 0)) {
                continue; // nothing on hand and nothing moved
            }
            foreach ($values as $key => $value) {
                $totals[$key] += $value;
            }
            $rows[] = $row;
        }

        return [
            'rows'         => $rows,
            'totals'       => array_map(fn($v) => self::qty($v), $totals),
            'has_produced' => $totals['produced'] != 0,
        ];
    }

    /**
     * Each source of stock changes since $start, summed per product as
     * in_period (to $end) and after_period (after $end), + in / − out.
     *
     * @return iterable<array{0: string, 1: iterable<object>}>
     */
    private static function movements(CarbonInterface $start, CarbonInterface $end, ?array $warehouseIds): iterable
    {
        $in = fn(string $at, string $qty) => "SUM(CASE WHEN {$at} <= ? THEN {$qty} ELSE 0 END) as in_period, "
            . "SUM(CASE WHEN {$at} > ? THEN {$qty} ELSE 0 END) as after_period";
        $within = fn(Builder $q, string $column) => $q->when($warehouseIds !== null, fn($q) => $q->whereIn($column, $warehouseIds));

        // Sold: each line takes its stock off when it's rung up (an open tab's as it's added).
        yield ['sales', $within(DB::table('sale_items')->join('sales', 'sales.id', '=', 'sale_items.sale_id'), 'sales.warehouse_id')
            ->whereNotNull('sale_items.product_id')
            ->where('sale_items.created_at', '>=', $start)
            ->groupBy('sale_items.product_id')
            ->selectRaw('sale_items.product_id, ' . $in('sale_items.created_at', '-sale_items.quantity'), [$end, $end])
            ->get()];

        // A voided sale's lines come back (voids from before voided_at was kept: when the sale last changed).
        $voidedAt = 'COALESCE(sales.voided_at, sales.updated_at)';
        yield ['sales', $within(DB::table('sale_items')->join('sales', 'sales.id', '=', 'sale_items.sale_id'), 'sales.warehouse_id')
            ->where('sales.status', 'voided')
            ->whereNotNull('sale_items.product_id')
            ->whereRaw("{$voidedAt} >= ?", [$start])
            ->groupBy('sale_items.product_id')
            ->selectRaw('sale_items.product_id, ' . $in($voidedAt, 'sale_items.quantity'), [$end, $end])
            ->get()];

        // A refund put back on the shelf.
        yield ['sales', $within(DB::table('refund_items')
                ->join('refunds', 'refunds.id', '=', 'refund_items.refund_id')
                ->join('sale_items', 'sale_items.id', '=', 'refund_items.sale_item_id')
                ->join('sales', 'sales.id', '=', 'refunds.sale_id'), 'sales.warehouse_id')
            ->where('refund_items.restock', true)
            ->whereNotNull('sale_items.product_id')
            ->where('refunds.created_at', '>=', $start)
            ->groupBy('sale_items.product_id')
            ->selectRaw('sale_items.product_id, ' . $in('refunds.created_at', 'refund_items.quantity'), [$end, $end])
            ->get()];

        // Goods received against a purchase order.
        yield ['grv', $within(DB::table('goods_receipt_items')->join('goods_receipts', 'goods_receipts.id', '=', 'goods_receipt_items.goods_receipt_id'), 'goods_receipts.warehouse_id')
            ->where('goods_receipts.created_at', '>=', $start)
            ->groupBy('goods_receipt_items.product_id')
            ->selectRaw('goods_receipt_items.product_id, ' . $in('goods_receipts.created_at', 'goods_receipt_items.quantity'), [$end, $end])
            ->get()];

        // Transfers: out of the source when dispatched (before dispatched_at was
        // kept: when the transfer was made). A cancelled one from before
        // cancelled_at was kept is left out — its stock went and came back.
        $dispatchedAt = 'COALESCE(stock_transfers.dispatched_at, stock_transfers.created_at)';
        $transfers = fn() => DB::table('stock_transfer_items')->join('stock_transfers', 'stock_transfers.id', '=', 'stock_transfer_items.stock_transfer_id');
        yield ['transfers', $within($transfers(), 'stock_transfers.from_warehouse_id')
            ->where(fn($q) => $q->whereIn('stock_transfers.status', ['in_transit', 'received'])
                ->orWhere(fn($q) => $q->where('stock_transfers.status', 'cancelled')->whereNotNull('stock_transfers.dispatched_at')))
            ->whereRaw("{$dispatchedAt} >= ?", [$start])
            ->groupBy('stock_transfer_items.product_id')
            ->selectRaw('stock_transfer_items.product_id, ' . $in($dispatchedAt, '-stock_transfer_items.quantity'), [$end, $end])
            ->get()];
        // …into the destination when received (as the destination branch's own product).
        yield ['transfers', $within($transfers(), 'stock_transfers.to_warehouse_id')
            ->where('stock_transfers.status', 'received')
            ->where('stock_transfers.received_at', '>=', $start)
            ->groupByRaw('COALESCE(stock_transfer_items.received_product_id, stock_transfer_items.product_id)')
            ->selectRaw('COALESCE(stock_transfer_items.received_product_id, stock_transfer_items.product_id) as product_id, '
                . $in('stock_transfers.received_at', 'stock_transfer_items.received_quantity'), [$end, $end])
            ->get()];
        // …and back into the source if cancelled after it left.
        yield ['transfers', $within($transfers(), 'stock_transfers.from_warehouse_id')
            ->where('stock_transfers.status', 'cancelled')
            ->whereNotNull('stock_transfers.dispatched_at')
            ->where('stock_transfers.cancelled_at', '>=', $start)
            ->groupBy('stock_transfer_items.product_id')
            ->selectRaw('stock_transfer_items.product_id, ' . $in('stock_transfers.cancelled_at', 'stock_transfer_items.quantity'), [$end, $end])
            ->get()];

        // Stock adjustments, by what they actually changed (after − before: a
        // removal stops at 0). A production run's are PRD-… (what it made) and
        // PRD-…-OUT (what it used); GRV-… is a delivery; an "out" adjustment
        // is stock issued out.
        $kind = "CASE WHEN stock_adjustments.reference LIKE 'PRD-%-OUT' THEN 'issued' "
            . "WHEN stock_adjustments.reference LIKE 'PRD-%' THEN 'produced' "
            . "WHEN stock_adjustments.reference LIKE 'GRV-%' THEN 'grv' "
            . "WHEN stock_adjustments.type = 'out' THEN 'issued' ELSE 'adjusted' END";
        $adjustments = $within(DB::table('stock_adjustment_items')->join('stock_adjustments', 'stock_adjustments.id', '=', 'stock_adjustment_items.stock_adjustment_id'), 'stock_adjustments.warehouse_id')
            ->where('stock_adjustment_items.created_at', '>=', $start)
            ->groupBy('stock_adjustment_items.product_id')
            ->groupByRaw($kind)
            ->selectRaw("stock_adjustment_items.product_id, {$kind} as kind, "
                . $in('stock_adjustment_items.created_at', '(stock_adjustment_items.quantity_after - stock_adjustment_items.quantity_before)'), [$end, $end])
            ->get()
            ->groupBy('kind');
        foreach ($adjustments as $adjustmentKind => $rows) {
            yield [$adjustmentKind, $rows];
        }

        // A stocktake completed before stocktakes recorded their changes: what
        // it set stock to less what was expected when the count began.
        yield ['adjusted', DB::table('stocktake_items')
            ->join('stocktakes', 'stocktakes.id', '=', 'stocktake_items.stocktake_id')
            ->leftJoin('stocks', 'stocks.id', '=', 'stocktake_items.stock_id')
            ->where('stocktakes.status', 'completed')
            ->whereNull('stocktakes.completed_at')
            ->whereNotNull('stocktake_items.product_id')
            ->whereNotNull('stocktake_items.counted_qty')
            ->where('stocktakes.updated_at', '>=', $start)
            ->when($warehouseIds !== null, fn($q) => $q->where(fn($q) => $q->whereIn('stocks.warehouse_id', $warehouseIds)
                ->orWhere(fn($q) => $q->whereNull('stocktake_items.stock_id')
                    ->whereIn('stocktakes.branch_id', Warehouse::whereIn('id', $warehouseIds)->select('branch_id')))))
            ->groupBy('stocktake_items.product_id')
            ->selectRaw('stocktake_items.product_id, ' . $in('stocktakes.updated_at', '(stocktake_items.counted_qty - stocktake_items.expected_qty)'), [$end, $end])
            ->get()];
    }

    /** Rounded to 3 places (kg), without -0. */
    private static function qty(float $n): float
    {
        $r = round($n, 3);

        return $r == 0 ? 0.0 : $r;
    }
}
