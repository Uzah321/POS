<?php

namespace App\Http\Controllers\Api;

use App\Models\AuditLog;
use App\Models\Department;
use App\Models\Ingredient;
use App\Models\IngredientStock;
use App\Models\IngredientStockAdjustment;
use App\Models\Product;
use App\Models\Stock;
use App\Models\StockAdjustment;
use App\Models\StockAdjustmentItem;
use App\Models\User;
use App\Models\Warehouse;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\DB;
use Illuminate\Validation\ValidationException;

/**
 * Issue Stock: products and ingredients handed to a person or department to
 * use — cleaning materials to the cleaner, flour to the kitchen — rather
 * than sold. Taken off stock under one reference (ISS-…), saying who took
 * it: the stock reports' Issued Qty, and their "Who took what".
 */
class StockIssueController extends BaseApiController
{
    /** GET /inventory/issue-options — who stock can be issued to: departments, staff, and anyone it went to lately. */
    public function options(Request $request): JsonResponse
    {
        $branchId = $this->effectiveBranchId($request);
        $warehouseIds = $branchId ? Warehouse::where('branch_id', $branchId)->pluck('id') : null;
        $lately = fn ($query) => $query->whereNotNull('issued_to')
            ->when($warehouseIds, fn ($q) => $q->whereIn('warehouse_id', $warehouseIds))
            ->latest('id')->limit(200)->pluck('issued_to');

        $names = collect()
            ->concat(Department::orderBy('name')->pluck('name'))
            ->concat($lately(StockAdjustment::query()))
            ->concat($lately(IngredientStockAdjustment::query()))
            ->concat(User::where('is_active', true)->when($branchId, fn ($q) => $q->where('branch_id', $branchId))->orderBy('name')->pluck('name'))
            ->map(fn ($name) => trim((string) $name))
            ->filter()
            ->unique(fn ($name) => mb_strtolower($name))
            ->values();

        return $this->success(['issued_to' => $names]);
    }

    /** POST /inventory/issue */
    public function store(Request $request): JsonResponse
    {
        $data = $request->validate([
            'warehouse_id'          => 'required|integer|exists:warehouses,id',
            'issued_to'             => 'required|string|max:120',
            'reason'                => 'nullable|string|max:500',
            'items'                 => 'required|array|min:1|max:200',
            'items.*.product_id'    => 'nullable|required_without:items.*.ingredient_id|integer|distinct|exists:products,id',
            'items.*.ingredient_id' => 'nullable|integer|distinct|exists:ingredients,id',
            'items.*.quantity'      => 'required|numeric|gt:0',
        ], [
            'issued_to.required'    => 'Say who the stock is going to.',
            'items.required'        => 'Add at least one item.',
            'items.*.quantity.gt'   => 'Each item needs a quantity above 0.',
        ]);

        $warehouse = Warehouse::findOrFail($data['warehouse_id']);
        $user = $request->user();
        if (! $user->hasRole('admin') && $warehouse->branch_id && (int) $warehouse->branch_id !== (int) $user->branch_id) {
            return $this->error('That warehouse belongs to another branch.', 403);
        }

        $items = collect($data['items']);
        $productLines = $items->whereNotNull('product_id')->values();
        $ingredientLines = $items->whereNull('product_id')->values();
        $issuedTo = trim($data['issued_to']);
        $reason = trim((string) ($data['reason'] ?? '')) ?: null;
        $reference = 'ISS-' . strtoupper(substr(uniqid(), -8));

        return DB::transaction(function () use ($request, $warehouse, $productLines, $ingredientLines, $issuedTo, $reason, $reference) {
            $products = Product::with('unit:id,abbreviation')->whereIn('id', $productLines->pluck('product_id'))->get()->keyBy('id');
            $ingredients = Ingredient::with('unit:id,abbreviation')->whereIn('id', $ingredientLines->pluck('ingredient_id'))->get()->keyBy('id');

            // Check all of it before taking any, rows locked so a sale can't take the same stock meanwhile.
            $short = [];
            $check = function (string $name, ?string $unit, $stock, float $wanted) use (&$short) {
                $have = (float) ($stock->quantity ?? 0);
                if ($have + 0.0000001 < $wanted) {
                    $unit = $unit ? " {$unit}" : '';
                    $short[] = "{$name} (" . $this->amount(max(0, $have)) . "{$unit} in stock, " . $this->amount($wanted) . "{$unit} asked for)";
                }
            };

            $productStocks = [];
            foreach ($productLines as $line) {
                $product = $products[$line['product_id']];
                if ($product->made_to_order || ! $product->track_stock) {
                    throw ValidationException::withMessages(['items' => "{$product->name} holds no stock of its own, so there is none to issue."]);
                }
                $productStocks[$product->id] = Stock::where('product_id', $product->id)->whereNull('product_variant_id')
                    ->where('warehouse_id', $warehouse->id)->lockForUpdate()->first();
                $check($product->name, $product->unit?->abbreviation, $productStocks[$product->id], (float) $line['quantity']);
            }
            $ingredientStocks = [];
            foreach ($ingredientLines as $line) {
                $ingredient = $ingredients[$line['ingredient_id']];
                $ingredientStocks[$ingredient->id] = IngredientStock::where('ingredient_id', $ingredient->id)
                    ->where('warehouse_id', $warehouse->id)->lockForUpdate()->first();
                $check($ingredient->name, $ingredient->unit?->abbreviation, $ingredientStocks[$ingredient->id], (float) $line['quantity']);
            }
            if ($short) {
                throw ValidationException::withMessages(['items' => "Not enough at {$warehouse->name}: " . implode('; ', $short) . '.']);
            }

            $issued = [];
            if ($productLines->isNotEmpty()) {
                $adjustment = StockAdjustment::create([
                    'reference' => $reference, 'warehouse_id' => $warehouse->id, 'user_id' => $request->user()->id,
                    'type' => 'out', 'reason' => $reason, 'issued_to' => $issuedTo,
                ]);
                $audit = [];
                foreach ($productLines as $line) {
                    $product = $products[$line['product_id']];
                    [$before, $after] = $this->take($productStocks[$product->id], (float) $line['quantity']);
                    StockAdjustmentItem::create([
                        'stock_adjustment_id' => $adjustment->id, 'product_id' => $product->id,
                        'quantity_before' => $before, 'quantity_adjusted' => $after - $before, 'quantity_after' => $after,
                        'cost_price' => (float) $product->cost_price,
                    ]);
                    $audit[] = [
                        'product_id' => $product->id, 'product_name' => $product->name, 'product_sku' => $product->sku,
                        'quantity_before' => $before, 'quantity_adjusted' => $after - $before, 'quantity_after' => $after,
                    ];
                    $issued[] = ['name' => $product->name, 'quantity' => (float) $line['quantity'], 'left' => $after];
                }
                AuditLog::attachExtra($adjustment, ['items' => $audit]);
            }
            foreach ($ingredientLines as $i => $line) {
                $ingredient = $ingredients[$line['ingredient_id']];
                [$before, $after] = $this->take($ingredientStocks[$ingredient->id], (float) $line['quantity']);
                IngredientStockAdjustment::create([
                    'reference' => "{$reference}-I" . ($i + 1), 'ingredient_id' => $ingredient->id, 'warehouse_id' => $warehouse->id,
                    'user_id' => $request->user()->id, 'type' => 'out', 'reason' => $reason, 'issued_to' => $issuedTo,
                    'quantity_before' => $before, 'quantity_adjusted' => $after - $before, 'quantity_after' => $after,
                ]);
                $issued[] = ['name' => $ingredient->name, 'quantity' => (float) $line['quantity'], 'left' => $after];
            }

            return $this->success(
                ['reference' => $reference, 'issued_to' => $issuedTo, 'items' => $issued],
                'Issued to ' . $issuedTo,
                201,
            );
        });
    }

    /**
     * Takes $quantity off a stock row.
     *
     * @return array{0: float, 1: float} what there was, and what's left
     */
    private function take(Stock|IngredientStock $stock, float $quantity): array
    {
        $before = (float) $stock->quantity;
        $after = round($before - $quantity, 3);
        $stock->quantity = $after;
        $stock->save();

        return [$before, $after];
    }

    /** 20, 2.5, 0.125 — no trailing zeros. */
    private function amount(float $n): string
    {
        return rtrim(rtrim(number_format($n, 3, '.', ''), '0'), '.');
    }
}
