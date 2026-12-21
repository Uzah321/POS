<?php

namespace App\Http\Controllers\Api;

use App\Models\StockTransfer;
use App\Models\StockTransferItem;
use App\Models\Stock;
use App\Models\Product;
use App\Models\Warehouse;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Str;

class StockTransferController extends BaseApiController
{
    private const EAGER = ['fromWarehouse.branch', 'toWarehouse.branch', 'creator', 'items.product', 'items.receivedProduct'];

    public function index(Request $request): \Illuminate\Http\JsonResponse
    {
        $query = StockTransfer::with(self::EAGER)
            ->when($request->status, fn($q) => $q->where('status', $request->status));

        return $this->paginated($query->latest()->paginate($request->per_page ?? 20));
    }

    public function store(Request $request): \Illuminate\Http\JsonResponse
    {
        $data = $request->validate([
            'from_branch_id' => 'required|exists:branches,id|different:to_branch_id',
            'to_branch_id'   => 'required|exists:branches,id',
            'notes'          => 'nullable|string',
            'items'          => 'required|array|min:1',
            'items.*.product_id'         => 'required|exists:products,id',
            'items.*.product_variant_id' => 'nullable|exists:product_variants,id',
            'items.*.quantity'           => 'required|numeric|min:0.001',
        ]);

        $fromWarehouse = self::branchWarehouse($data['from_branch_id']);
        $toWarehouse   = self::branchWarehouse($data['to_branch_id']);

        if (! $fromWarehouse) return $this->error('The source branch has no warehouse configured.', 422);
        if (! $toWarehouse)   return $this->error('The destination branch has no warehouse configured.', 422);

        // What's sent is what's on the source branch's shelf: its stock rows,
        // whichever branch's catalog the product was first made in (stock added
        // to a branch's warehouse can be another branch's product). Dispatch
        // takes it from those rows, so a line must have one, and enough in it.
        $onHand = self::onHand($fromWarehouse->id);
        $wanted = [];
        foreach ($data['items'] as $item) {
            $key = $item['product_id'] . ':' . ($item['product_variant_id'] ?? '');
            $wanted[$key] = ($wanted[$key] ?? 0) + (float) $item['quantity'];
        }
        $names = Product::withTrashed()->whereIn('id', collect($data['items'])->pluck('product_id'))->pluck('name', 'id');
        $branch = $fromWarehouse->branch?->name ?? 'the source branch';
        foreach ($wanted as $key => $quantity) {
            $have = (float) ($onHand[$key] ?? 0);
            $name = $names[(int) $key] ?? 'An item';
            if ($have <= 0) {
                return $this->error("{$name} has no stock at {$branch}.", 422);
            }
            if ($quantity > $have + 0.0005) {
                return $this->error("Only " . self::qty($have) . " of {$name} at {$branch}, not " . self::qty($quantity) . '.', 422);
            }
        }

        return DB::transaction(function () use ($data, $request, $fromWarehouse, $toWarehouse) {
            $transfer = StockTransfer::create([
                'from_warehouse_id' => $fromWarehouse->id,
                'to_warehouse_id'   => $toWarehouse->id,
                'created_by'        => $request->user()->id,
                'status'            => 'pending',
                'transfer_date'     => \App\Support\ShopTime::today(),
                'notes'             => $data['notes'] ?? null,
            ]);

            foreach ($data['items'] as $item) {
                StockTransferItem::create([
                    'stock_transfer_id'  => $transfer->id,
                    'product_id'         => $item['product_id'],
                    'product_variant_id' => $item['product_variant_id'] ?? null,
                    'quantity'           => $item['quantity'],
                ]);
            }

            return $this->success($transfer->load(self::EAGER), 'Transfer created', 201);
        });
    }

    /**
     * GET /stock-transfers/available?from_branch_id= — what a transfer from that
     * branch can send: everything in stock in its warehouse, with how much.
     */
    public function available(Request $request): \Illuminate\Http\JsonResponse
    {
        $data = $request->validate(['from_branch_id' => 'required|exists:branches,id']);
        $warehouse = self::branchWarehouse((int) $data['from_branch_id']);
        if (! $warehouse) {
            return $this->success([]);
        }

        $rows = Stock::where('warehouse_id', $warehouse->id)->where('quantity', '>', 0)
            ->whereHas('product')
            ->with(['product:id,name,sku,barcode,unit_id', 'product.unit:id,abbreviation', 'variant:id,name'])
            ->get()
            // One line per product/variant, should a warehouse hold it in two rows (batches).
            ->groupBy(fn (Stock $s) => $s->product_id . ':' . $s->product_variant_id)
            ->map(function ($rows) {
                $s = $rows->first();
                return [
                    'product_id'         => $s->product_id,
                    'product_variant_id' => $s->product_variant_id,
                    'name'               => $s->product->name . ($s->variant ? " ({$s->variant->name})" : ''),
                    'sku'                => $s->product->sku,
                    'barcode'            => $s->product->barcode,
                    'unit'               => $s->product->unit?->abbreviation,
                    'quantity'           => round((float) $rows->sum('quantity'), 3),
                ];
            })
            ->sortBy('name', SORT_NATURAL | SORT_FLAG_CASE)
            ->values();

        return $this->success($rows);
    }

    /** The warehouse a branch's transfers leave from and arrive at: its default, else its first. */
    private static function branchWarehouse(int $branchId): ?Warehouse
    {
        return Warehouse::with('branch:id,name')->where('branch_id', $branchId)->orderByDesc('is_default')->orderBy('id')->first();
    }

    /** Quantity on hand in a warehouse, keyed "product:variant". */
    private static function onHand(int $warehouseId): array
    {
        return Stock::where('warehouse_id', $warehouseId)
            ->selectRaw('product_id, product_variant_id, SUM(quantity) as quantity')
            ->groupBy('product_id', 'product_variant_id')
            ->get()
            ->mapWithKeys(fn ($s) => [$s->product_id . ':' . $s->product_variant_id => (float) $s->quantity])
            ->all();
    }

    private static function qty(float $n): string
    {
        return rtrim(rtrim(number_format($n, 3, '.', ''), '0'), '.');
    }

    public function show(StockTransfer $stockTransfer): \Illuminate\Http\JsonResponse
    {
        return $this->success($stockTransfer->load(self::EAGER));
    }

    public function dispatch(Request $request, StockTransfer $stockTransfer): \Illuminate\Http\JsonResponse
    {
        if ($stockTransfer->status !== 'pending') {
            return $this->error('Only a pending transfer can be dispatched.', 422);
        }

        return DB::transaction(function () use ($stockTransfer) {
            foreach ($stockTransfer->items as $item) {
                $stock = Stock::where('warehouse_id', $stockTransfer->from_warehouse_id)
                    ->where('product_id', $item->product_id)
                    ->where('product_variant_id', $item->product_variant_id)
                    ->first();

                if (! $stock || $stock->quantity < $item->quantity) {
                    return $this->error("Insufficient stock for {$item->product->name} at the source warehouse.", 422);
                }
            }

            foreach ($stockTransfer->items as $item) {
                Stock::where('warehouse_id', $stockTransfer->from_warehouse_id)
                    ->where('product_id', $item->product_id)
                    ->where('product_variant_id', $item->product_variant_id)
                    ->first()
                    ->decrement('quantity', $item->quantity);
            }

            $stockTransfer->update(['status' => 'in_transit', 'dispatched_at' => now()]);

            return $this->success($stockTransfer->load(self::EAGER), 'Transfer dispatched');
        });
    }

    public function receive(Request $request, StockTransfer $stockTransfer): \Illuminate\Http\JsonResponse
    {
        if ($stockTransfer->status !== 'in_transit') {
            return $this->error('Transfer must be in transit to receive.', 422);
        }

        return DB::transaction(function () use ($stockTransfer) {
            $toBranchId = $stockTransfer->toWarehouse->branch_id;

            foreach ($stockTransfer->items as $item) {
                $resolvedProductId = $this->resolveDestinationProduct($item->product, $toBranchId);

                $stock = Stock::firstOrCreate(
                    [
                        'product_id'         => $resolvedProductId,
                        'product_variant_id' => $item->product_variant_id,
                        'warehouse_id'       => $stockTransfer->to_warehouse_id,
                    ],
                    ['quantity' => 0]
                );
                $stock->increment('quantity', $item->quantity);
                $item->update(['received_quantity' => $item->quantity, 'received_product_id' => $resolvedProductId]);
            }

            $stockTransfer->update(['status' => 'received', 'received_at' => now()]);

            return $this->success($stockTransfer->load(self::EAGER), 'Transfer received');
        });
    }

    /**
     * Each branch owns its own product catalog, so the source branch's product
     * row usually isn't the row the destination branch stocks against. Find the
     * destination branch's matching product (by SKU, then barcode), or — if this
     * is the first time this item has ever moved to that branch — clone it into
     * a new row there so the branch has its own editable catalog entry going
     * forward. Variant-level items keep their source variant id as-is (cloning
     * variant trees across branches is not handled here).
     */
    private function resolveDestinationProduct(?Product $sourceProduct, int $toBranchId): ?int
    {
        if (! $sourceProduct) {
            return null;
        }
        if ($sourceProduct->branch_id === $toBranchId) {
            return $sourceProduct->id;
        }

        if (! $sourceProduct->sku && ! $sourceProduct->barcode) {
            $match = null; // nothing reliable to match on — always clone a fresh row
        } else {
            $match = Product::where('branch_id', $toBranchId)
                ->where(function ($q) use ($sourceProduct) {
                    if ($sourceProduct->sku) {
                        $q->orWhere('sku', $sourceProduct->sku);
                    }
                    if ($sourceProduct->barcode) {
                        $q->orWhere('barcode', $sourceProduct->barcode);
                    }
                })
                ->first();
        }

        if ($match) {
            return $match->id;
        }

        $clone = Product::create([
            'branch_id'        => $toBranchId,
            'name'             => $sourceProduct->name,
            'slug'             => Str::slug($sourceProduct->name) . '-' . uniqid(),
            'sku'              => $sourceProduct->sku,
            'barcode'          => $sourceProduct->barcode,
            'category_id'      => $sourceProduct->category_id,
            'business_type'    => $sourceProduct->business_type,
            'brand_id'         => $sourceProduct->brand_id,
            'tax_rate_id'      => $sourceProduct->tax_rate_id,
            'unit_id'          => $sourceProduct->unit_id,
            'description'      => $sourceProduct->description,
            'cost_price'       => $sourceProduct->cost_price,
            'selling_price'    => $sourceProduct->selling_price,
            'wholesale_price'  => $sourceProduct->wholesale_price,
            'track_stock'      => $sourceProduct->track_stock,
            'not_for_sale'     => (bool) $sourceProduct->not_for_sale,
            'reorder_level'    => $sourceProduct->reorder_level,
            'reorder_quantity' => $sourceProduct->reorder_quantity,
            'expires'          => $sourceProduct->expires,
            'alert_quantity'   => $sourceProduct->alert_quantity,
        ]);

        return $clone->id;
    }

    public function cancel(Request $request, StockTransfer $stockTransfer): \Illuminate\Http\JsonResponse
    {
        if (! in_array($stockTransfer->status, ['pending', 'in_transit'])) {
            return $this->error('Only a pending or in-transit transfer can be cancelled.', 422);
        }

        return DB::transaction(function () use ($stockTransfer) {
            // Stock already left the source warehouse once dispatched — put it back.
            if ($stockTransfer->status === 'in_transit') {
                foreach ($stockTransfer->items as $item) {
                    $stock = Stock::firstOrCreate(
                        [
                            'product_id'         => $item->product_id,
                            'product_variant_id' => $item->product_variant_id,
                            'warehouse_id'       => $stockTransfer->from_warehouse_id,
                        ],
                        ['quantity' => 0]
                    );
                    $stock->increment('quantity', $item->quantity);
                }
            }

            $stockTransfer->update(['status' => 'cancelled', 'cancelled_at' => now()]);

            return $this->success($stockTransfer->load(self::EAGER), 'Transfer cancelled');
        });
    }
}
