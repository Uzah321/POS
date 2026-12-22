<?php

namespace App\Http\Controllers\Api;

use App\Models\Stock;
use App\Models\Product;
use App\Models\Category;
use App\Models\Warehouse;
use App\Models\StockAdjustment;
use App\Models\StockAdjustmentItem;
use App\Models\StockTransfer;
use App\Models\StockTransferItem;
use App\Models\StockCount;
use App\Models\StockCountItem;
use App\Models\Unit;
use App\Models\AuditLog;
use App\Support\ScaleBarcode;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Str;
use Illuminate\Validation\Rule;

class InventoryController extends BaseApiController
{
    // Stock levels — returns ALL products with their aggregated stock quantity
    public function stockLevels(Request $request): \Illuminate\Http\JsonResponse
    {
        $search   = $request->search ? mb_strtolower($request->search) : null;
        $filter   = $request->filter;
        $branchId = $this->effectiveBranchId($request);
        $businessType = $this->effectiveBusinessType($request);

        // A made-to-order product (e.g. a pizza) never has its own `stocks` rows —
        // its availability comes from its recipe's ingredients instead, which needs
        // a per-ingredient MIN() that doesn't reduce to the raw-SQL threshold check
        // below. Resolve those in PHP via the model accessor and fold their ids in.
        $madeToOrderIds = collect();
        if (in_array($filter, ['low', 'out'], true)) {
            $madeToOrderIds = Product::where('made_to_order', true)
                ->when($branchId, fn($q) => $q->where('branch_id', $branchId))
                ->when($businessType, fn($q) => $this->scopeProductsToBusinessType($q, $businessType))
                ->get()
                ->filter(function (Product $p) use ($filter) {
                    $available = $p->total_stock;
                    return $filter === 'out'
                        ? $available <= 0
                        : ($available > 0 && $available <= $p->reorder_level);
                })
                ->pluck('id');
        }

        $query = Product::with('category', 'branch:id,name')
            ->withSum('stocks', 'quantity')
            ->when($branchId, fn($q) => $q->where('branch_id', $branchId))
            ->when($businessType, fn($q) => $this->scopeProductsToBusinessType($q, $businessType))
            ->when($request->warehouse_id, fn($q) => $q->whereHas('stocks', fn($s) =>
                $s->where('warehouse_id', $request->warehouse_id)
            ))
            ->when($search, function ($q) use ($search) {
                // Words in the name (sizes as whole numbers), the SKU / barcode, or a PLU / scale label.
                $q->where(function ($q) use ($search) {
                    \App\Support\ProductSearch::apply($q, $search);
                    ScaleBarcode::orWherePlu($q, $search);
                });
            })
            ->when($filter === 'low', fn($q) => $q->where(function ($q) use ($madeToOrderIds) {
                $q->where(function ($q) {
                    $q->where('made_to_order', false)->where('track_stock', true)->whereRaw(
                        'COALESCE((SELECT SUM(quantity) FROM stocks WHERE product_id = products.id), 0) > 0 AND COALESCE((SELECT SUM(quantity) FROM stocks WHERE product_id = products.id), 0) <= products.reorder_level'
                    );
                })->orWhereIn('id', $madeToOrderIds);
            }))
            ->when($filter === 'out', fn($q) => $q->where(function ($q) use ($madeToOrderIds) {
                $q->where(function ($q) {
                    $q->where('made_to_order', false)->where('track_stock', true)->whereRaw(
                        'COALESCE((SELECT SUM(quantity) FROM stocks WHERE product_id = products.id), 0) <= 0'
                    );
                })->orWhereIn('id', $madeToOrderIds);
            }));

        return $this->paginated($query->orderBy('name')->paginate($request->per_page ?? 30));
    }

    // Stock adjustment
    public function adjust(Request $request): \Illuminate\Http\JsonResponse
    {
        $data = $request->validate([
            'warehouse_id' => 'required|exists:warehouses,id',
            'type'         => 'required|in:in,out,damage,correction,opening,return',
            // A write-off (damage/wastage or an "out" removal) needs a reason on
            // record — additions/corrections don't force one.
            'reason'       => [Rule::requiredIf(in_array($request->type, ['damage', 'out'], true)), 'nullable', 'string'],
            // Added stock that came from a supplier (GRV-…: the Stock Movement
            // report's GRV Qty) rather than a correction (its Adjusted Qty).
            'delivery'     => 'sometimes|boolean',
            // …and, if it's known, who from and on which invoice (the GRV report).
            'supplier_id'    => 'nullable|exists:suppliers,id',
            'invoice_number' => 'nullable|string|max:255',
            'items'        => 'required|array|min:1',
            'items.*.product_id'         => 'required|exists:products,id',
            'items.*.product_variant_id' => 'nullable|exists:product_variants,id',
            'items.*.quantity'           => 'required|numeric',
            'items.*.cost_price'         => 'nullable|numeric|min:0',
        ]);

        return DB::transaction(function () use ($data, $request) {
            $adj = StockAdjustment::create([
                ...($data['type'] === 'in' && ($data['delivery'] ?? false) ? [
                    'reference'      => self::deliveryReference(),
                    'supplier_id'    => $data['supplier_id'] ?? null,
                    'invoice_number' => $data['invoice_number'] ?? null,
                ] : []),
                'warehouse_id' => $data['warehouse_id'],
                'user_id'      => $request->user()->id,
                'type'         => $data['type'],
                'reason'       => $data['reason'] ?? null,
            ]);

            // Audited separately below — StockAdjustmentItem itself isn't an
            // observed model (it's a pure line-item child), and at the point
            // the observer logged $adj's own "created" event above, none of
            // these child rows (which hold the actual quantities) existed yet.
            $auditItems = [];

            foreach ($data['items'] as $item) {
                $stock = Stock::firstOrNew([
                    'product_id'         => $item['product_id'],
                    'product_variant_id' => $item['product_variant_id'] ?? null,
                    'warehouse_id'       => $data['warehouse_id'],
                ]);
                $stock->quantity ??= 0;

                $before    = $stock->quantity;
                $quantity  = (float) $item['quantity'];
                $isNegative = in_array($data['type'], ['out', 'damage']);

                $after = $isNegative
                    ? max(0, $before - abs($quantity))
                    : $before + abs($quantity);

                $stock->quantity = $after;
                $stock->save();

                StockAdjustmentItem::create([
                    'stock_adjustment_id' => $adj->id,
                    'product_id'          => $item['product_id'],
                    'product_variant_id'  => $item['product_variant_id'] ?? null,
                    'quantity_before'     => $before,
                    'quantity_adjusted'   => $isNegative ? -abs($quantity) : abs($quantity),
                    'quantity_after'      => $after,
                    'cost_price'          => $item['cost_price'] ?? 0,
                ]);

                $product = Product::find($item['product_id']);
                $auditItems[] = [
                    'product_id'        => $item['product_id'],
                    'product_name'      => $product?->name,
                    'product_sku'       => $product?->sku,
                    'quantity_before'   => $before,
                    'quantity_adjusted' => $isNegative ? -abs($quantity) : abs($quantity),
                    'quantity_after'    => $after,
                    'cost_price'        => $item['cost_price'] ?? 0,
                ];
            }

            AuditLog::attachExtra($adj, [
                'warehouse_id' => $data['warehouse_id'],
                'type'         => $data['type'],
                'reason'       => $data['reason'] ?? null,
                'items'        => $auditItems,
            ]);

            return $this->success($adj->load('items.product'), 'Stock adjusted', 201);
        });
    }

    /** What marks added stock as a delivery: the Stock Movement report's GRV Qty. */
    private static function deliveryReference(): string
    {
        return 'GRV-' . strtoupper(uniqid());
    }

    /** Audit trail — every manual stock adjustment (add/remove/wastage/correction), optionally scoped to one product. */
    public function adjustments(Request $request): \Illuminate\Http\JsonResponse
    {
        $query = StockAdjustment::with(['warehouse:id,name', 'user:id,name', 'items' => function ($q) use ($request) {
                $q->with('product:id,name,sku');
                if ($request->product_id) {
                    $q->where('product_id', $request->product_id);
                }
            }])
            ->when($request->product_id, fn ($q) => $q->whereHas('items', fn ($iq) => $iq->where('product_id', $request->product_id)))
            ->when($request->type, fn ($q) => $q->where('type', $request->type));

        return $this->paginated($query->latest()->paginate($request->per_page ?? 20));
    }

    // Stock transfers
    public function transferIndex(Request $request): \Illuminate\Http\JsonResponse
    {
        $query = StockTransfer::with('fromWarehouse', 'toWarehouse', 'creator')
            ->when($request->status, fn($q) => $q->where('status', $request->status));
        return $this->paginated($query->latest()->paginate(20));
    }

    public function createTransfer(Request $request): \Illuminate\Http\JsonResponse
    {
        $data = $request->validate([
            'from_warehouse_id' => 'required|exists:warehouses,id',
            'to_warehouse_id'   => 'required|exists:warehouses,id|different:from_warehouse_id',
            'transfer_date'     => 'required|date',
            'notes'             => 'nullable|string',
            'items'             => 'required|array|min:1',
            'items.*.product_id'         => 'required|exists:products,id',
            'items.*.product_variant_id' => 'nullable|exists:product_variants,id',
            'items.*.quantity'           => 'required|numeric|min:0.001',
        ]);

        return DB::transaction(function () use ($data, $request) {
            $transfer = StockTransfer::create([
                'from_warehouse_id' => $data['from_warehouse_id'],
                'to_warehouse_id'   => $data['to_warehouse_id'],
                'created_by'        => $request->user()->id,
                'status'            => 'draft',
                'transfer_date'     => $data['transfer_date'],
                'notes'             => $data['notes'] ?? null,
            ]);

            $auditItems = [];
            foreach ($data['items'] as $item) {
                StockTransferItem::create([
                    'stock_transfer_id'  => $transfer->id,
                    'product_id'         => $item['product_id'],
                    'product_variant_id' => $item['product_variant_id'] ?? null,
                    'quantity'           => $item['quantity'],
                ]);

                $product = Product::find($item['product_id']);
                $auditItems[] = [
                    'product_id'   => $item['product_id'],
                    'product_name' => $product?->name,
                    'product_sku'  => $product?->sku,
                    'quantity'     => $item['quantity'],
                ];
            }

            AuditLog::attachExtra($transfer, [
                'from_warehouse_id' => $data['from_warehouse_id'],
                'to_warehouse_id'   => $data['to_warehouse_id'],
                'notes'             => $data['notes'] ?? null,
                'items'             => $auditItems,
            ]);

            return $this->success($transfer->load('items.product'), 'Transfer created', 201);
        });
    }

    public function receiveTransfer(Request $request, StockTransfer $stockTransfer): \Illuminate\Http\JsonResponse
    {
        if ($stockTransfer->status !== 'in_transit') {
            return $this->error('Transfer must be in transit to receive.');
        }

        return DB::transaction(function () use ($request, $stockTransfer) {
            $auditItems = [];
            foreach ($stockTransfer->items as $item) {
                // Deduct from source
                $from = Stock::where('warehouse_id', $stockTransfer->from_warehouse_id)
                    ->where('product_id', $item->product_id)
                    ->where('product_variant_id', $item->product_variant_id)
                    ->first();
                if ($from) $from->decrement('quantity', $item->quantity);

                // Add to destination
                $to = Stock::firstOrNew([
                    'product_id'         => $item->product_id,
                    'product_variant_id' => $item->product_variant_id,
                    'warehouse_id'       => $stockTransfer->to_warehouse_id,
                ]);
                $toBefore = $to->quantity ?? 0;
                $to->quantity = $toBefore + $item->quantity;
                $to->save();

                $item->update(['received_quantity' => $item->quantity]);

                $auditItems[] = [
                    'product_id'         => $item->product_id,
                    'product_name'       => $item->product?->name,
                    'product_sku'        => $item->product?->sku,
                    'received_quantity'  => $item->quantity,
                    'destination_before' => $toBefore,
                    'destination_after'  => $to->quantity,
                ];
            }

            // Out of the source and into the destination in one go.
            $stockTransfer->update(['status' => 'received', 'dispatched_at' => now(), 'received_at' => now()]);

            AuditLog::attachExtra($stockTransfer, ['items' => $auditItems]);

            return $this->success($stockTransfer->load('items'), 'Transfer received');
        });
    }

    /**
     * POST /api/inventory/import
     * Accepts a JSON array of rows parsed from Excel on the frontend.
     * Each row: { name, sku?, barcode?, category?, cost_price?, selling_price?, quantity?, warehouse? }
     * Creates or updates products, and with each row's quantity either adds
     * to the stock in the warehouse (mode=add — a delivery) or sets it
     * (mode=set — opening stock or a count; what an import always did, so
     * it's the default for a caller that doesn't say). The stock changes are
     * one stock adjustment, so they show in the adjustments history.
     */
    public function importStock(Request $request): \Illuminate\Http\JsonResponse
    {
        $request->validate([
            'rows'              => 'required|array|min:1|max:2000',
            'warehouse_id'      => 'required|exists:warehouses,id',
            'branch_id'         => 'nullable|exists:branches,id',
            'mode'              => 'nullable|in:add,set',
        ]);

        $warehouseId = $request->warehouse_id;
        $adding = $request->input('mode') === 'add';
        // Every product belongs to one branch's catalogue — the tills list, and a
        // sale accepts, only their own branch's products. Imported products join
        // the branch of the warehouse their stock goes into (else the importer's).
        $branchId = Warehouse::whereKey($warehouseId)->value('branch_id')
            ?? $this->effectiveBranchId($request)
            ?? $request->user()?->branch_id;
        $created = 0; $updated = 0; $skipped = 0; $stocked = 0;
        $errors  = [];
        $parseNumber = static function (mixed $value): ?float {
            if ($value === null || $value === '') {
                return null;
            }

            if (is_numeric($value)) {
                return (float) $value;
            }

            $normalized = preg_replace('/[^0-9.\-]/', '', (string) $value);

            if ($normalized === null || $normalized === '' || $normalized === '.' || $normalized === '-') {
                return null;
            }

            return is_numeric($normalized) ? (float) $normalized : null;
        };

        // This branch's products — and any left without a branch by an older
        // import, which an import into this branch takes in.
        $catalog = fn () => Product::where(fn ($q) => $q->where('branch_id', $branchId)->orWhereNull('branch_id'))
            ->orderByRaw('branch_id IS NULL');

        DB::transaction(function () use ($request, $warehouseId, $branchId, $catalog, $parseNumber, $adding, &$created, &$updated, &$skipped, &$stocked, &$errors) {
            // Every stock change in the file, as one adjustment.
            $adjustment = StockAdjustment::create([
                // Adding is for a delivery, as the import window says.
                ...($adding ? ['reference' => self::deliveryReference()] : []),
                'warehouse_id' => $warehouseId,
                'user_id'      => $request->user()?->id,
                'type'         => $adding ? 'in' : 'correction',
                'reason'       => $adding ? 'Excel import — added to stock' : 'Excel import — stock set to the counts in the file',
            ]);

            foreach ($request->rows as $index => $row) {
                try {
                    // Each row on its own savepoint: a row that fails takes
                    // only its own changes with it, and the rest still import.
                    // Counted once the row is in, so a row that fails isn't.
                    [$outcome, $didStock] = DB::transaction(function () use ($request, $row, $warehouseId, $branchId, $catalog, $parseNumber, $adding, $adjustment) {
                        $didStock = false;
                        $row = is_array($row) ? $row : (array) $row;

                        $name = trim((string) ($row['name'] ?? $row['product_name'] ?? ''));
                        if (!$name) { return ['skipped', false]; }

                        $categoryName = trim((string) ($row['category'] ?? ''));
                        $costPrice = $parseNumber($row['cost_price'] ?? $row['unit_cost'] ?? null);
                        $sellingPrice = $parseNumber($row['selling_price'] ?? $row['unit_selling_price'] ?? $row['price'] ?? null);
                        $quantity = $parseNumber($row['quantity'] ?? $row['in_stock'] ?? null);
                        if ($quantity !== null && $quantity < 0) {
                            throw new \RuntimeException('the quantity can\'t be below 0');
                        }

                        // Resolve or create category — a newly-created one is tagged
                        // with whichever mode is active during the import (matching
                        // CategoryController::store()'s default), not left at a bare
                        // null, since scopeProductsToBusinessType() only treats an
                        // explicit 'both'/matching type as visible.
                        $categoryId = null;
                        if ($categoryName !== '') {
                            $cat = Category::firstOrCreate(
                                ['name' => $categoryName],
                                ['slug' => Str::slug($categoryName), 'business_type' => $this->effectiveBusinessType($request) ?? 'both']
                            );
                            $categoryId = $cat->id;
                        }

                        $unitId = null;
                        if (!empty($row['unit'])) {
                            $unitValue = trim((string) $row['unit']);
                            $unit = Unit::query()
                                ->whereRaw('LOWER(name) = ?', [Str::lower($unitValue)])
                                ->orWhereRaw('LOWER(abbreviation) = ?', [Str::lower($unitValue)])
                                ->first();
                            $unitId = $unit?->id;
                        }

                        // Resolve product by SKU, barcode, or name — within this branch's catalogue
                        $product = null;
                        if (!empty($row['sku'])) {
                            $product = $catalog()->where('sku', trim($row['sku']))->first();
                        }
                        if (!$product && !empty($row['barcode'])) {
                            $product = $catalog()->where('barcode', trim($row['barcode']))->first();
                        }
                        if (!$product) {
                            $product = $catalog()->where('name', $name)->first();
                        }

                        $attrs = [
                            'name'          => $name,
                            'slug'          => Str::slug($name) . '-' . Str::random(4),
                            'category_id'   => $categoryId,
                            'cost_price'    => $costPrice ?? 0,
                            'selling_price' => $sellingPrice ?? 0,
                            'reorder_level' => !empty($row['reorder_level']) ? floatval($row['reorder_level'])   : 5,
                            'track_stock'   => true,
                            'is_active'     => true,
                        ];
                        if (!empty($row['sku']))     $attrs['sku']     = trim($row['sku']);
                        if (!empty($row['barcode'])) $attrs['barcode'] = trim($row['barcode']);
                        if ($unitId)                 $attrs['unit_id'] = $unitId;

                        if ($product) {
                            // Update existing — only non-empty values overwrite
                            $updateable = array_filter($attrs, fn($v) => $v !== null && $v !== '' && $v !== 0);
                            unset($updateable['slug']); // keep existing slug
                            if ($product->branch_id === null && $branchId) {
                                $updateable['branch_id'] = $branchId;
                            }
                            $product->update($updateable);
                            $outcome = 'updated';
                        } else {
                            // Only stamped on brand-new rows — re-importing to update an
                            // existing product must never silently retag it into
                            // whichever mode happens to be active during that import.
                            $attrs['business_type'] = $this->effectiveBusinessType($request) ?? 'both';
                            $attrs['branch_id'] = $branchId;
                            $product = Product::create($attrs);
                            $outcome = 'created';
                        }

                        // Add to the stock, or set it
                        if ($quantity !== null && ! ($adding && $quantity == 0)) {
                            $before = (float) (Stock::where('product_id', $product->id)->where('warehouse_id', $warehouseId)->value('quantity') ?? 0);
                            $qty = $adding ? $before + $quantity : $quantity;
                            Stock::updateOrCreate(
                                ['product_id' => $product->id, 'warehouse_id' => $warehouseId],
                                ['quantity' => $qty, 'branch_id' => $request->branch_id ?? null]
                            );
                            if ((float) $qty !== $before) {
                                StockAdjustmentItem::create([
                                    'stock_adjustment_id' => $adjustment->id,
                                    'product_id'          => $product->id,
                                    'quantity_before'     => $before,
                                    'quantity_adjusted'   => $qty - $before,
                                    'quantity_after'      => $qty,
                                    'cost_price'          => $costPrice ?? $product->cost_price ?? 0,
                                ]);
                                $didStock = true;
                            }
                            // Stock rows aren't audited on their own, so record what the import did.
                            $whName = \App\Models\Warehouse::whereKey($warehouseId)->value('name');
                            if ($product->wasRecentlyCreated) {
                                AuditLog::attachExtra($product, ['opening_stock' => $qty, 'opening_stock_warehouse' => $whName]);
                            } elseif ((float) $qty !== $before) {
                                AuditLog::create([
                                    'user_id'        => $request->user()?->id,
                                    'event'          => 'updated',
                                    'auditable_type' => Product::class,
                                    'auditable_id'   => $product->id,
                                    'old_values'     => ['stock_quantity' => $before],
                                    'new_values'     => ['stock_quantity' => $qty, 'name' => $product->name, 'stock_on_hand' => (float) $product->stocks()->sum('quantity'), 'reason' => ($adding ? 'Excel import (added)' : 'Excel import') . " at {$whName}"],
                                    'url'            => $request->url(),
                                    'ip_address'     => $request->ip(),
                                    'user_agent'     => $request->userAgent(),
                                ]);
                            }
                        }

                        return [$outcome, $didStock];
                    });
                    match ($outcome) { 'created' => $created++, 'updated' => $updated++, default => $skipped++ };
                    $stocked += $didStock ? 1 : 0;
                } catch (\Throwable $e) {
                    $row = is_array($row) ? $row : (array) $row;
                    $errors[] = "Row " . ($index + 1) . ' (' . ($row['name'] ?? $row['product_name'] ?? '?') . '): ' . $e->getMessage();
                }
            }

            if (! $adjustment->items()->exists()) {
                $adjustment->delete();
            }
        });

        return $this->success([
            'mode'    => $adding ? 'add' : 'set',
            'created' => $created,
            'updated' => $updated,
            'skipped' => $skipped,
            'stocked' => $stocked,
            'errors'  => $errors,
        ], "Import complete: {$created} created, {$updated} updated, {$skipped} skipped; stock " . ($adding ? 'added to' : 'set for') . " {$stocked}.");
    }

    /**
     * GET /api/inventory/import-template
     * Returns a CSV template the user can fill in for import.
     */
    public function importTemplate(): \Symfony\Component\HttpFoundation\StreamedResponse
    {
        $headers = [
            'Content-Type'        => 'text/csv',
            'Content-Disposition' => 'attachment; filename="stock-import-template.csv"',
        ];
        return response()->stream(function () {
            $f = fopen('php://output', 'w');
            fputcsv($f, ['name', 'sku', 'barcode', 'category', 'cost_price', 'selling_price', 'quantity', 'reorder_level', 'unit']);
            fputcsv($f, ['Stewing Beef', 'BEEF-STW', '', 'Beef', '4.30', '6.50', '11.25', '5', 'kg']);
            fputcsv($f, ['T-Bone Steak', 'BEEF-TBN', '', 'Beef', '7.80', '11.00', '8.456', '3', 'kg']);
            fputcsv($f, ['Pampers Size 3', 'PAM-S3', '6001101234567', 'Diapers', '12.50', '18.00', '100', '10', 'Pack']);
            fclose($f);
        }, 200, $headers);
    }
}
