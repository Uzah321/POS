<?php

use App\Models\Setting;
use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Schema;

/**
 * For the Cleaning Materials, Kitchen Ingredients and Production reports:
 *  - products marked Not for sale: stock the shop uses itself;
 *  - who stock was issued to (Issue Stock);
 *  - what each sale of a Made on Order item took out of ingredient stock,
 *    which nothing recorded before. ingredient_usage_since says from when:
 *    the Kitchen Ingredients report estimates older sales from the recipes;
 *  - a production run's cost per item, kept to more than two places.
 */
return new class extends Migration
{
    public function up(): void
    {
        Schema::table('products', function (Blueprint $table) {
            $table->boolean('not_for_sale')->default(false)->after('is_active');
        });
        Schema::table('stock_adjustments', function (Blueprint $table) {
            $table->string('issued_to', 120)->nullable()->after('reason');
        });
        Schema::table('ingredient_stock_adjustments', function (Blueprint $table) {
            $table->string('issued_to', 120)->nullable()->after('reason');
        });

        Schema::create('ingredient_usages', function (Blueprint $table) {
            $table->id();
            $table->foreignId('ingredient_id')->constrained()->cascadeOnDelete();
            $table->foreignId('warehouse_id')->constrained()->cascadeOnDelete();
            $table->foreignId('product_id')->nullable()->constrained()->nullOnDelete();
            $table->foreignId('sale_id')->nullable()->constrained()->nullOnDelete();
            $table->string('kind', 10); // sale, void, refund
            $table->decimal('quantity', 15, 3); // used; below 0 when a void or refund put it back
            $table->timestamp('created_at')->nullable()->index();
        });

        // A bread roll costing 0.0834 to make was kept as 0.08.
        Schema::table('stock_adjustment_items', function (Blueprint $table) {
            $table->decimal('cost_price', 18, 6)->default(0)->change();
        });
        $this->restoreProductionCosts();

        Setting::updateOrCreate(['key' => 'ingredient_usage_since'], ['value' => now()->utc()->format('Y-m-d H:i:s'), 'group' => 'system']);
    }

    public function down(): void
    {
        Setting::where('key', 'ingredient_usage_since')->delete();
        Schema::dropIfExists('ingredient_usages');
        Schema::table('ingredient_stock_adjustments', fn (Blueprint $table) => $table->dropColumn('issued_to'));
        Schema::table('stock_adjustments', fn (Blueprint $table) => $table->dropColumn('issued_to'));
        Schema::table('products', fn (Blueprint $table) => $table->dropColumn('not_for_sale'));
    }

    /** The exact cost per item of the runs recorded so far, from the activity log. */
    private function restoreProductionCosts(): void
    {
        DB::table('stock_adjustments')
            ->where('reference', 'like', 'PRD-%')
            ->where('reference', 'not like', 'PRD-%-OUT')
            ->orderBy('id')
            ->get(['id'])
            ->each(function ($run) {
                $values = DB::table('audit_logs')
                    ->where('auditable_type', \App\Models\StockAdjustment::class)
                    ->where('auditable_id', $run->id)
                    ->where('event', 'created')
                    ->value('new_values');
                $cost = json_decode((string) $values, true)['made']['unit_cost'] ?? null;
                if (is_numeric($cost)) {
                    DB::table('stock_adjustment_items')->where('stock_adjustment_id', $run->id)->update(['cost_price' => $cost]);
                }
            });
    }
};
