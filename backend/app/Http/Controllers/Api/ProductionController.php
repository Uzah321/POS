<?php

namespace App\Http\Controllers\Api;

use App\Models\AuditLog;
use App\Models\Ingredient;
use App\Models\IngredientStock;
use App\Models\IngredientStockAdjustment;
use App\Models\Product;
use App\Models\Setting;
use App\Models\Stock;
use App\Models\StockAdjustment;
use App\Models\StockAdjustmentItem;
use App\Models\Warehouse;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\DB;
use Illuminate\Validation\ValidationException;

/**
 * A production run: a batch of a finished product made at one warehouse from
 * ingredients (its recipe, or what the batch actually used) and/or raw
 * materials kept as products. In one go it checks there's enough of all of it
 * there, takes it off stock and adds the finished goods — under one
 * reference (PRD-…) that shows on each ingredient's Stock History and in the
 * stock adjustments.
 *
 * Ingredients must be in stock, as at the till for a Made on Order item. Raw
 * materials kept as products follow "block negative stock", like a sale.
 * A Made on Order product isn't produced: each sale takes its ingredients.
 */
class ProductionController extends BaseApiController
{
    /**
     * GET /production/plan?product_id=&warehouse_id=[&quantity=][&ingredient_ids[]=] —
     * the product's recipe for that many (default 1), and what each of its
     * ingredients, and any others asked for, has in stock at the warehouse.
     */
    public function plan(Request $request): JsonResponse
    {
        $data = $request->validate([
            'product_id'       => 'required|integer|exists:products,id',
            'quantity'         => 'sometimes|numeric|gt:0',
            'warehouse_id'     => 'required|integer|exists:warehouses,id',
            'ingredient_ids'   => 'sometimes|array',
            'ingredient_ids.*' => 'integer',
        ]);

        $product = Product::with('ingredients.ingredient.unit')->findOrFail($data['product_id']);
        $qty = (float) ($data['quantity'] ?? 1);
        $inStock = IngredientStock::where('warehouse_id', $data['warehouse_id'])
            ->whereIn('ingredient_id', $product->ingredients->pluck('ingredient_id')->merge($data['ingredient_ids'] ?? [])->unique()->values())
            ->pluck('quantity', 'ingredient_id');

        $lines = $product->ingredients->map(fn ($row) => [
            'ingredient_id' => $row->ingredient_id,
            'name'          => $row->ingredient?->name,
            'sku'           => $row->ingredient?->sku,
            'unit'          => $row->ingredient?->unit?->abbreviation,
            'cost_price'    => (float) ($row->ingredient?->cost_price ?? 0),
            'per_unit'      => (float) $row->quantity,
            'needed'        => round((float) $row->quantity * $qty, 3),
            'in_stock'      => (float) ($inStock[$row->ingredient_id] ?? 0),
        ])->values();

        return $this->success([
            'product_id'    => $product->id,
            'name'          => $product->name,
            'made_to_order' => (bool) $product->made_to_order,
            'quantity'      => $qty,
            'lines'         => $lines,
            'in_stock'      => $this->productStock($product->id, (int) $data['warehouse_id']),
            // ingredient id => in stock at this warehouse, for the recipe's and any others asked for (0 when none)
            'stock'         => collect($product->ingredients->pluck('ingredient_id')->merge($data['ingredient_ids'] ?? []))
                ->unique()->mapWithKeys(fn ($id) => [$id => (float) ($inStock[$id] ?? 0)]),
        ]);
    }

    /** POST /production — record a run. */
    public function store(Request $request): JsonResponse
    {
        $data = $request->validate([
            'warehouse_id'                => 'required|integer|exists:warehouses,id',
            'product_id'                  => 'required|integer|exists:products,id',
            'quantity'                    => 'required|numeric|gt:0|max:1000000',
            'ingredients'                 => 'present|array',
            'ingredients.*.ingredient_id' => 'required|integer|distinct|exists:ingredients,id',
            'ingredients.*.quantity'      => 'required|numeric|gt:0',
            'products'                    => 'sometimes|array',
            'products.*.product_id'       => 'required|integer|distinct|exists:products,id',
            'products.*.quantity'         => 'required|numeric|gt:0',
            'notes'                       => 'nullable|string|max:500',
        ], [
            'product_id.required'          => 'Choose the product you made.',
            'quantity.gt'                  => 'Enter how many you made.',
            'ingredients.*.quantity.gt'    => 'Each ingredient needs an amount above 0.',
            'products.*.quantity.gt'       => 'Each raw material needs an amount above 0.',
            'ingredients.*.ingredient_id.distinct' => 'An ingredient is listed twice.',
            'products.*.product_id.distinct'       => 'A raw material is listed twice.',
        ]);

        $warehouse = Warehouse::findOrFail($data['warehouse_id']);
        $product = Product::findOrFail($data['product_id']);
        $qty = (float) $data['quantity'];
        $ingredientLines = collect($data['ingredients'] ?? []);
        $productLines = collect($data['products'] ?? []);

        if ($product->made_to_order) {
            throw ValidationException::withMessages(['product_id' => "{$product->name} is Made on Order — each sale takes its ingredients off stock, so it isn't produced into stock. Untick Made on Order on its recipe to make it in batches."]);
        }
        if ($ingredientLines->isEmpty() && $productLines->isEmpty()) {
            throw ValidationException::withMessages(['ingredients' => 'Add the ingredients (or raw materials) this batch used.']);
        }
        if ($productLines->contains('product_id', $product->id)) {
            throw ValidationException::withMessages(['products' => "{$product->name} can't be used to make itself."]);
        }
        if ($product->branch_id && $warehouse->branch_id && (int) $product->branch_id !== (int) $warehouse->branch_id) {
            throw ValidationException::withMessages(['warehouse_id' => "{$product->name} belongs to another branch's products — choose that branch's warehouse."]);
        }

        $blockNegative = filter_var(Setting::get('block_negative_stock', true), FILTER_VALIDATE_BOOLEAN);
        $reference = 'PRD-' . strtoupper(substr(uniqid(), -8));
        $made = $this->amount($qty) . ' × ' . $product->name;
        $reason = "Production {$reference}: {$made}" . (! empty($data['notes']) ? ' — ' . $data['notes'] : '');

        return DB::transaction(function () use ($request, $warehouse, $product, $qty, $ingredientLines, $productLines, $blockNegative, $reference, $reason, $made) {
            $userId = $request->user()->id;

            // Check everything before changing anything, rows locked so a sale can't take the same stock meanwhile.
            $ingredients = Ingredient::with('unit:id,abbreviation')->whereIn('id', $ingredientLines->pluck('ingredient_id'))->get()->keyBy('id');
            $ingredientStocks = [];
            $short = [];
            foreach ($ingredientLines as $line) {
                $stock = IngredientStock::where('ingredient_id', $line['ingredient_id'])->where('warehouse_id', $warehouse->id)->lockForUpdate()->first();
                $ingredientStocks[$line['ingredient_id']] = $stock;
                $have = (float) ($stock->quantity ?? 0);
                if ($have + 0.0000001 < (float) $line['quantity']) {
                    $ingredient = $ingredients[$line['ingredient_id']];
                    $unit = $ingredient->unit?->abbreviation ? ' ' . $ingredient->unit->abbreviation : '';
                    $short[] = "{$ingredient->name} (" . $this->amount($have) . "{$unit} in stock, " . $this->amount((float) $line['quantity']) . "{$unit} needed)";
                }
            }

            $rawMaterials = Product::whereIn('id', $productLines->pluck('product_id'))->get()->keyBy('id');
            $productStocks = [];
            foreach ($productLines as $line) {
                $stock = Stock::where('product_id', $line['product_id'])->whereNull('product_variant_id')->where('warehouse_id', $warehouse->id)->lockForUpdate()->first();
                $productStocks[$line['product_id']] = $stock;
                $have = (float) ($stock->quantity ?? 0);
                $raw = $rawMaterials[$line['product_id']];
                if ($raw->made_to_order) {
                    throw ValidationException::withMessages(['products' => "{$raw->name} is Made on Order — it holds no stock to use. Add its ingredients instead."]);
                }
                if ($blockNegative && $have + 0.0000001 < (float) $line['quantity']) {
                    $short[] = "{$raw->name} (" . $this->amount($have) . ' in stock, ' . $this->amount((float) $line['quantity']) . ' needed)';
                }
            }

            if ($short) {
                throw ValidationException::withMessages(['ingredients' => "Not enough at {$warehouse->name} to make {$made}: " . implode('; ', $short) . '.']);
            }

            // Ingredients off stock — each on its own Stock History, under the run's reference.
            $cost = 0.0;
            $used = [];
            foreach ($ingredientLines->values() as $i => $line) {
                $ingredient = $ingredients[$line['ingredient_id']];
                $take = (float) $line['quantity'];
                $stock = $ingredientStocks[$line['ingredient_id']] ?? IngredientStock::create(['ingredient_id' => $ingredient->id, 'warehouse_id' => $warehouse->id, 'quantity' => 0]);
                $before = (float) $stock->quantity;
                $stock->quantity = $before - $take;
                $stock->save();

                IngredientStockAdjustment::create([
                    'reference'         => "{$reference}-I" . ($i + 1),
                    'ingredient_id'     => $ingredient->id,
                    'warehouse_id'      => $warehouse->id,
                    'user_id'           => $userId,
                    'type'              => 'out',
                    'reason'            => $reason,
                    'quantity_before'   => $before,
                    'quantity_adjusted' => -$take,
                    'quantity_after'    => $before - $take,
                ]);

                $cost += $take * (float) $ingredient->cost_price;
                $used[] = [
                    'ingredient_id' => $ingredient->id, 'name' => $ingredient->name, 'unit' => $ingredient->unit?->abbreviation,
                    'quantity' => $take, 'before' => $before, 'after' => $before - $take,
                ];
            }

            // Raw materials kept as products off stock.
            $rawUsed = [];
            if ($productLines->isNotEmpty()) {
                $out = StockAdjustment::create([
                    'reference' => "{$reference}-OUT", 'warehouse_id' => $warehouse->id, 'user_id' => $userId,
                    'type' => 'out', 'reason' => $reason,
                ]);
                foreach ($productLines as $line) {
                    $raw = $rawMaterials[$line['product_id']];
                    $take = (float) $line['quantity'];
                    $stock = $productStocks[$line['product_id']] ?? new Stock(['product_id' => $raw->id, 'warehouse_id' => $warehouse->id, 'quantity' => 0]);
                    $before = (float) $stock->quantity;
                    $stock->quantity = $before - $take;
                    $stock->save();
                    StockAdjustmentItem::create([
                        'stock_adjustment_id' => $out->id, 'product_id' => $raw->id,
                        'quantity_before' => $before, 'quantity_adjusted' => -$take, 'quantity_after' => $before - $take,
                        'cost_price' => (float) $raw->cost_price,
                    ]);
                    $cost += $take * (float) $raw->cost_price;
                    $rawUsed[] = ['product_id' => $raw->id, 'name' => $raw->name, 'quantity' => $take, 'before' => $before, 'after' => $before - $take];
                }
            }

            // The finished goods into stock, at what the batch cost per unit.
            $unitCost = round($cost / $qty, 6);
            $in = StockAdjustment::create([
                'reference' => $reference, 'warehouse_id' => $warehouse->id, 'user_id' => $userId,
                'type' => 'in', 'reason' => $reason,
            ]);
            $stock = Stock::firstOrNew(['product_id' => $product->id, 'product_variant_id' => null, 'warehouse_id' => $warehouse->id]);
            $before = (float) ($stock->quantity ?? 0);
            $stock->quantity = $before + $qty;
            $stock->save();
            StockAdjustmentItem::create([
                'stock_adjustment_id' => $in->id, 'product_id' => $product->id,
                'quantity_before' => $before, 'quantity_adjusted' => $qty, 'quantity_after' => $before + $qty,
                'cost_price' => $unitCost,
            ]);

            AuditLog::attachExtra($in, [
                'production'   => $reference,
                'warehouse_id' => $warehouse->id,
                'made'         => ['product_id' => $product->id, 'product_name' => $product->name, 'quantity' => $qty, 'unit_cost' => $unitCost],
                'ingredients'  => $used,
                'products'     => $rawUsed,
            ]);

            return $this->success([
                'reference'   => $reference,
                'product'     => ['id' => $product->id, 'name' => $product->name, 'quantity' => $qty, 'before' => $before, 'after' => $before + $qty],
                'ingredients' => $used,
                'products'    => $rawUsed,
                'total_cost'  => round($cost, 6),
                'unit_cost'   => $unitCost,
            ], "Produced {$made}", 201);
        });
    }

    private function productStock(int $productId, int $warehouseId): float
    {
        return (float) (Stock::where('product_id', $productId)->whereNull('product_variant_id')->where('warehouse_id', $warehouseId)->value('quantity') ?? 0);
    }

    /** 20, 2.5, 0.125 — no trailing zeros. */
    private function amount(float $n): string
    {
        return rtrim(rtrim(number_format($n, 3, '.', ''), '0'), '.');
    }
}
