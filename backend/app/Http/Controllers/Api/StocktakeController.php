<?php
namespace App\Http\Controllers\Api;
use App\Models\Stocktake;
use App\Models\StocktakeItem;
use App\Models\Stock;
use App\Models\StockAdjustment;
use App\Models\StockAdjustmentItem;
use App\Models\IngredientStock;
use App\Models\IngredientStockAdjustment;
use App\Models\Warehouse;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Str;

class StocktakeController extends BaseApiController {
    // A stocktake line is always exactly one of a product's stock row or an
    // ingredient's — load both relations so the caller can render whichever is set.
    private function loadItems(Stocktake $stocktake): Stocktake {
        return $stocktake->load([
            'items.product' => fn($q) => $q->withTrashed()->with('unit'),
            'items.ingredient.unit',
        ]);
    }

    public function index(Request $request) {
        $q = Stocktake::with(['branch','user'])->latest();
        if ($request->status) $q->where('status',$request->status);
        return response()->json($q->paginate(20));
    }
    public function store(Request $request) {
        $data = $request->validate(['branch_id'=>'nullable|exists:branches,id','notes'=>'nullable|string']);
        $branchId = $data['branch_id'] ?? $request->user()->branch_id;
        $stocktake = Stocktake::create(['branch_id'=>$branchId,'user_id'=>$request->user()->id,'reference'=>'STK-'.strtoupper(Str::random(8)),'status'=>'draft','notes'=>$data['notes']??null]);
        $warehouseIds = Warehouse::where('branch_id', $branchId)->pluck('id');

        $stocks = Stock::whereIn('warehouse_id', $warehouseIds)->get();
        foreach($stocks as $stock) StocktakeItem::create([
            'stocktake_id'       => $stocktake->id,
            'product_id'         => $stock->product_id,
            'product_variant_id' => $stock->product_variant_id,
            'stock_id'           => $stock->id,
            'expected_qty'       => $stock->quantity,
        ]);

        // Ingredients get counted in the same physical walk-through as products,
        // so they belong in the same stocktake rather than a separate flow.
        $ingredientStocks = IngredientStock::whereIn('warehouse_id', $warehouseIds)->get();
        foreach($ingredientStocks as $stock) StocktakeItem::create([
            'stocktake_id'        => $stocktake->id,
            'ingredient_id'       => $stock->ingredient_id,
            'ingredient_stock_id' => $stock->id,
            'expected_qty'        => $stock->quantity,
        ]);

        return $this->success($this->loadItems($stocktake), 'Stocktake created', 201);
    }
    public function show(Stocktake $stocktake) {
        return $this->success($this->loadItems($stocktake)->load('branch', 'user'));
    }
    public function update(Request $request, Stocktake $stocktake) {
        $data = $request->validate(['items'=>'required|array','items.*.id'=>'required|exists:stocktake_items,id','items.*.counted_qty'=>'required|numeric|min:0']);
        foreach($data['items'] as $item) {
            $si = StocktakeItem::find($item['id']);
            $si->update(['counted_qty'=>$item['counted_qty'],'variance'=>$item['counted_qty']-$si->expected_qty]);
        }
        $stocktake->update(['status'=>'in_progress']);
        return $this->success($this->loadItems($stocktake), 'Counts saved');
    }
    public function complete(Request $request, Stocktake $stocktake) {
        if ($stocktake->status==='completed') return $this->error('Already completed', 422);
        DB::transaction(function () use ($request, $stocktake) {
            // What each count changes a product's stock by is recorded as a
            // correction, one per warehouse (reference STK-…-W{id}): the Stock
            // Movement report's Adjusted Qty on the day it was completed.
            $adjustments = [];
            $setCounted = function (Stock $stock, float $counted) use (&$adjustments, $request, $stocktake) {
                $before = (float) $stock->quantity;
                $stock->quantity = $counted;
                $stock->save();
                if (abs($counted - $before) < 0.0000001) {
                    return;
                }
                $adjustments[$stock->warehouse_id] ??= StockAdjustment::create([
                    'reference'    => "{$stocktake->reference}-W{$stock->warehouse_id}",
                    'warehouse_id' => $stock->warehouse_id,
                    'user_id'      => $request->user()->id,
                    'type'         => 'correction',
                    'reason'       => "Stocktake {$stocktake->reference}",
                ]);
                StockAdjustmentItem::create([
                    'stock_adjustment_id' => $adjustments[$stock->warehouse_id]->id,
                    'product_id'          => $stock->product_id,
                    'product_variant_id'  => $stock->product_variant_id,
                    'quantity_before'     => $before,
                    'quantity_adjusted'   => $counted - $before,
                    'quantity_after'      => $counted,
                    'cost_price'          => (float) ($stock->product?->cost_price ?? 0),
                ]);
            };
            // An ingredient's likewise, on its Stock History: the Kitchen
            // Ingredients report's Adjusted Qty.
            $setIngredientCounted = function (IngredientStock $stock, float $counted) use ($request, $stocktake) {
                $before = (float) $stock->quantity;
                $stock->update(['quantity' => $counted]);
                if (abs($counted - $before) < 0.0000001) {
                    return;
                }
                IngredientStockAdjustment::create([
                    'reference'         => "{$stocktake->reference}-I{$stock->id}",
                    'ingredient_id'     => $stock->ingredient_id,
                    'warehouse_id'      => $stock->warehouse_id,
                    'user_id'           => $request->user()->id,
                    'type'              => 'correction',
                    'reason'            => "Stocktake {$stocktake->reference}",
                    'quantity_before'   => $before,
                    'quantity_adjusted' => $counted - $before,
                    'quantity_after'    => $counted,
                ]);
            };
            foreach($stocktake->items as $item) {
                if (is_null($item->counted_qty)) continue;

                if ($item->ingredient_stock_id) {
                    $stock = IngredientStock::find($item->ingredient_stock_id);
                    if ($stock) $setIngredientCounted($stock, (float) $item->counted_qty);
                } elseif ($item->ingredient_id) {
                    // Legacy ingredient line without a stock_id — shouldn't occur for
                    // items created after this feature shipped, but mirrors the
                    // product fallback below just in case.
                    $wIds = Warehouse::where('branch_id', $stocktake->branch_id)->pluck('id');
                    foreach (IngredientStock::where('ingredient_id', $item->ingredient_id)->whereIn('warehouse_id', $wIds)->get() as $stock) {
                        $setIngredientCounted($stock, (float) $item->counted_qty);
                    }
                } elseif ($item->stock_id) {
                    // Update exactly the stock row this line was counted from — a product
                    // with more than one warehouse/batch row gets one line per row, and
                    // each must only touch its own row, not every row sharing product_id.
                    $stock = Stock::find($item->stock_id);
                    if ($stock) $setCounted($stock, (float) $item->counted_qty);
                } else {
                    // Legacy stocktake items created before stock_id existed.
                    $wIds = Warehouse::where('branch_id', $stocktake->branch_id)->pluck('id');
                    foreach (Stock::where('product_id', $item->product_id)->whereIn('warehouse_id', $wIds)->get() as $stock) {
                        $setCounted($stock, (float) $item->counted_qty);
                    }
                }
            }
            $stocktake->update(['status'=>'completed', 'completed_at'=>now()]);
        });
        return $this->success($stocktake->fresh(), 'Stocktake completed — stock levels updated');
    }
}
