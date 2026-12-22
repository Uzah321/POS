<?php

namespace App\Http\Controllers\Api;

use App\Models\Product;
use App\Models\ProductCaseUnit;
use App\Models\Stock;
use App\Support\ProductSearch;
use App\Support\ScaleBarcode;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Str;
use Illuminate\Validation\Rule;

class ProductController extends BaseApiController
{
    public function index(Request $request): \Illuminate\Http\JsonResponse
    {
        $branchId = $this->effectiveBranchId($request);
        $businessType = $this->effectiveBusinessType($request);

        // The branch too: each has its own copy of a product, alike but for it.
        $query = Product::with('category', 'brand', 'unit', 'taxRate', 'scale:id,name', 'branch:id,name')
            ->withSum('stocks', 'quantity')
            ->when($branchId, fn($q) => $q->where('branch_id', $branchId))
            ->when($businessType, fn($q) => $this->scopeProductsToBusinessType($q, $businessType))
            ->when($request->search, function ($q) use ($request) {
                $term = (string) $request->search;
                $q->where(function ($q) use ($term) {
                    ProductSearch::apply($q, $term);
                    ScaleBarcode::orWherePlu($q, $term);
                });
            })
            ->when($request->category_id, fn($q) => $q->where('category_id', $request->category_id))
            ->when($request->brand_id, fn($q) => $q->where('brand_id', $request->brand_id))
            ->when(isset($request->is_active), fn($q) => $q->where('is_active', $request->boolean('is_active')))
            // Asking for the active products is asking what's for sale: every till
            // does (an Android app from before Not for sale existed included), so it
            // never shows stock the shop uses itself. A screen that stocks or issues
            // products asks for those too.
            ->when($request->boolean('is_active') && ! $request->boolean('include_not_for_sale'), fn($q) => $q->where('not_for_sale', false))
            ->when($request->low_stock, fn($q) => $q->whereHas('stocks', function ($sq) {
                $sq->whereRaw('quantity <= products.reorder_level');
            }));

        if ($request->with_stock) {
            $query->with(['stocks.warehouse']);
        }

        return $this->paginated($query->orderBy('name')->paginate($request->per_page ?? 20));
    }

    public function store(Request $request): \Illuminate\Http\JsonResponse
    {
        // Every product belongs to exactly one branch's own catalog. Only an
        // admin may plant it in a branch other than their own.
        $user = $request->user();
        $branchId = ($user->hasRole('admin') && $request->filled('branch_id'))
            ? (int) $request->branch_id
            : $user->branch_id;
        // Whichever business type this product will actually be saved under —
        // an explicit choice on the request, else whatever mode is active.
        // Uniqueness (name/sku/barcode) is checked against this, not just the
        // branch, so the restaurant and supermarket sides of the same branch's
        // catalog don't collide with each other over a shared name/SKU.
        // A user locked to one shop can only create products for that shop.
        $businessType = $this->lockedBusinessType($request)
            ?: ($request->input('business_type') ?: ($this->effectiveBusinessType($request) ?? 'both'));

        $data = $request->validate([
            'name'            => [
                'required', 'string', 'max:255',
                function ($attribute, $value, $fail) use ($branchId, $businessType) {
                    $exists = Product::where('branch_id', $branchId)
                        ->where('business_type', $businessType)
                        ->whereRaw('LOWER(name) = ?', [mb_strtolower(trim($value))])
                        ->exists();
                    if ($exists) $fail('Stock item name already exists.');
                },
            ],
            'sku'             => ['nullable', 'string', Rule::unique('products')->where(fn($q) => $q->where('branch_id', $branchId)->where('business_type', $businessType))],
            'barcode'         => ['nullable', 'string', Rule::unique('products')->where(fn($q) => $q->where('branch_id', $branchId)->where('business_type', $businessType))],
            'plu_code'        => ['nullable', 'string', 'max:20', Rule::unique('products')->where(fn($q) => $q->where('branch_id', $branchId)->where('business_type', $businessType))],
            // ZIMRA's harmonised system code, sent on each fiscal receipt line
            'hs_code'         => ['nullable', 'regex:/^\d{4,8}$/'],
            'category_id'     => 'nullable|exists:categories,id',
            'business_type'   => 'nullable|in:restaurant,supermarket,both',
            'brand_id'        => 'nullable|exists:brands,id',
            'tax_rate_id'     => 'nullable|exists:tax_rates,id',
            'unit_id'         => 'nullable|exists:units,id',
            'description'     => 'nullable|string',
            'image'           => 'nullable|string|max:4000000',
            'color'           => 'nullable|string|max:9',
            'cost_price'      => 'required|numeric|min:0',
            'not_for_sale'    => 'boolean',
            'selling_price'   => ['required', 'numeric', $request->boolean('not_for_sale') ? 'min:0' : 'min:0.01'],
            'wholesale_price' => 'nullable|numeric|min:0',
            'has_variants'    => 'boolean',
            'track_stock'     => 'boolean',
            'made_to_order'   => 'boolean',
            'is_taxable'      => 'boolean',
            'sold_by_weight'  => 'boolean',
            'scale_id'        => 'nullable|exists:weighing_scales,id',
            'kitchen_station_id' => 'nullable|exists:kitchen_stations,id',
            'reorder_level'   => 'numeric|min:0',
            'reorder_quantity' => 'numeric|min:0',
            'expires'         => 'boolean',
            'alert_quantity'  => 'numeric|min:0',
            'initial_quantity' => 'nullable|numeric|min:0',
        ]);

        $initialQty = (float) ($data['initial_quantity'] ?? 0);
        unset($data['initial_quantity']);

        $data['slug'] = Str::slug($data['name']) . '-' . uniqid();
        $data['branch_id'] = $branchId;
        // Same value the uniqueness checks above ran against — stamped from
        // whichever mode is active when the product is created, which is what
        // stops a restaurant-mode product from leaking into the supermarket
        // catalog just because it has no category assigned.
        $data['business_type'] = $businessType;

        $product = DB::transaction(function () use ($data, $initialQty, $branchId) {
            $product = Product::create($data);

            // Initial stock lands in the same branch the product now belongs to.
            $warehouse = $initialQty > 0
                ? (\App\Models\Warehouse::where('branch_id', $branchId)->orderByDesc('is_default')->first()
                    ?? \App\Models\Warehouse::where('is_default', true)->first()
                    ?? \App\Models\Warehouse::first())
                : null;
            if ($warehouse) {
                Stock::updateOrCreate(
                    ['product_id' => $product->id, 'warehouse_id' => $warehouse->id, 'product_variant_id' => null, 'batch_number' => null],
                    ['quantity' => $initialQty]
                );
                // On record as opening stock: the Stock Movement report's Adjusted Qty that day.
                $opening = \App\Models\StockAdjustment::create([
                    'warehouse_id' => $warehouse->id,
                    'user_id'      => auth()->id(),
                    'type'         => 'opening',
                    'reason'       => 'Opening stock (new product)',
                ]);
                \App\Models\StockAdjustmentItem::create([
                    'stock_adjustment_id' => $opening->id,
                    'product_id'          => $product->id,
                    'quantity_before'     => 0,
                    'quantity_adjusted'   => $initialQty,
                    'quantity_after'      => $initialQty,
                    'cost_price'          => (float) ($product->cost_price ?? 0),
                ]);
            }
            // Recorded even when 0, so the audit log always says how much stock the product started with.
            \App\Models\AuditLog::attachExtra($product, array_filter([
                'opening_stock'           => $warehouse ? $initialQty : 0,
                'opening_stock_warehouse' => $warehouse?->name,
            ], fn ($v) => $v !== null));

            return $product;
        });

        return $this->success($product->load('category', 'brand', 'unit', 'taxRate')->loadSum('stocks', 'quantity'), 'Product created', 201);
    }

    /** True once a branch-locked user tries to touch another branch's product. Admins are exempt. */
    private function forbiddenCrossBranch(Request $request, Product $product): bool
    {
        $user = $request->user();
        return ! $user->hasRole('admin') && $product->branch_id !== $user->branch_id;
    }

    public function show(Request $request, Product $product): \Illuminate\Http\JsonResponse
    {
        if ($this->forbiddenCrossBranch($request, $product)) {
            return $this->error('Product not found.', 404);
        }

        return $this->success(
            $product->load('category', 'brand', 'unit', 'taxRate', 'variants', 'stocks.warehouse')
        );
    }

    public function update(Request $request, Product $product): \Illuminate\Http\JsonResponse
    {
        if ($this->forbiddenCrossBranch($request, $product)) {
            return $this->error('Product not found.', 404);
        }

        // Whichever business type this product will end up with after saving —
        // the request's new value if it's changing type, else what it already
        // has. Uniqueness is checked against that, so renaming/retagging a
        // product can't collide with the *other* side's catalog.
        $businessType = $request->input('business_type') ?: $product->business_type;

        $data = $request->validate([
            'name'           => [
                'sometimes', 'string', 'max:255',
                function ($attribute, $value, $fail) use ($product, $businessType) {
                    $exists = Product::where('branch_id', $product->branch_id)
                        ->where('business_type', $businessType)
                        ->where('id', '!=', $product->id)
                        ->whereRaw('LOWER(name) = ?', [mb_strtolower(trim($value))])
                        ->exists();
                    if ($exists) $fail('Stock item name already exists.');
                },
            ],
            'sku'            => ['nullable', 'string', Rule::unique('products')->where(fn($q) => $q->where('branch_id', $product->branch_id)->where('business_type', $businessType))->ignore($product->id)],
            'barcode'        => ['nullable', 'string', Rule::unique('products')->where(fn($q) => $q->where('branch_id', $product->branch_id)->where('business_type', $businessType))->ignore($product->id)],
            'plu_code'       => ['nullable', 'string', 'max:20', Rule::unique('products')->where(fn($q) => $q->where('branch_id', $product->branch_id)->where('business_type', $businessType))->ignore($product->id)],
            'hs_code'        => ['nullable', 'regex:/^\d{4,8}$/'],
            'category_id'    => 'nullable|exists:categories,id',
            'business_type'  => 'sometimes|in:restaurant,supermarket,both',
            'brand_id'       => 'nullable|exists:brands,id',
            'tax_rate_id'    => 'nullable|exists:tax_rates,id',
            'unit_id'        => 'nullable|exists:units,id',
            'description'    => 'nullable|string',
            'image'          => 'nullable|string|max:4000000',
            'color'          => 'nullable|string|max:9',
            'cost_price'     => 'sometimes|numeric|min:0',
            'not_for_sale'   => 'boolean',
            'selling_price'  => ['sometimes', 'numeric', $request->boolean('not_for_sale', (bool) $product->not_for_sale) ? 'min:0' : 'min:0.01'],
            'wholesale_price'=> 'nullable|numeric|min:0',
            'has_variants'   => 'boolean',
            'track_stock'    => 'boolean',
            'made_to_order'  => 'boolean',
            'is_active'      => 'boolean',
            'is_taxable'     => 'boolean',
            'sold_by_weight' => 'boolean',
            'scale_id'       => 'nullable|exists:weighing_scales,id',
            'kitchen_station_id' => 'nullable|exists:kitchen_stations,id',
            'reorder_level'  => 'numeric|min:0',
            'reorder_quantity'=> 'numeric|min:0',
            'expires'        => 'boolean',
            'alert_quantity' => 'numeric|min:0',
        ]);

        if (isset($data['name'])) {
            $data['slug'] = Str::slug($data['name']) . '-' . $product->id;
        }

        $product->update($data);

        return $this->success($product->load('category', 'brand', 'unit', 'taxRate'), 'Product updated');
    }

    public function destroy(Request $request, Product $product): \Illuminate\Http\JsonResponse
    {
        if ($this->forbiddenCrossBranch($request, $product)) {
            return $this->error('Product not found.', 404);
        }

        $caseUnit = ProductCaseUnit::where('case_product_id', $product->id)
            ->orWhere('unit_product_id', $product->id)
            ->first();

        if ($caseUnit) {
            $other = Product::find($caseUnit->case_product_id === $product->id ? $caseUnit->unit_product_id : $caseUnit->case_product_id);
            return $this->error(
                'Cannot delete — this product is used in a case/bulk breakdown definition with "' . ($other->name ?? 'another product') . '"',
                422
            );
        }

        $product->delete();
        // Its codes go free for the products still on sale: the activity
        // log's "deleted" entry, written just now, keeps what they were.
        $product->releaseCodes();
        return $this->success(null, 'Product deleted');
    }

    public function search(Request $request): \Illuminate\Http\JsonResponse
    {
        $term = $request->q ?? '';
        $warehouseId = $request->warehouse_id;
        $branchId = $this->effectiveBranchId($request);
        $businessType = $this->effectiveBusinessType($request);

        $products = Product::with('category', 'taxRate', 'variants')
            ->where('is_active', true)
            ->where('not_for_sale', false)
            ->when($branchId, fn($q) => $q->where('branch_id', $branchId))
            ->when($businessType, fn($q) => $this->scopeProductsToBusinessType($q, $businessType))
            ->where(function ($q) use ($term) {
                ProductSearch::apply($q, (string) $term);
                ScaleBarcode::orWherePlu($q, (string) $term);
            })
            ->when($warehouseId, fn($q) => $q->whereHas('stocks', fn($s) => $s->where('warehouse_id', $warehouseId)->where('quantity', '>', 0)))
            ->limit(20)
            ->get()
            ->map(function ($product) use ($warehouseId) {
                $product->stock_quantity = $warehouseId
                    ? Stock::where('product_id', $product->id)->where('warehouse_id', $warehouseId)->sum('quantity')
                    : $product->stocks()->sum('quantity');
                return $product;
            });

        return $this->success($products);
    }
}
