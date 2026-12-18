<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Schema;

/**
 * Whether a sale line was weighed: its quantity is kilograms, not a count of
 * pieces. Receipts print "kg" for it and reports total it as weight, apart
 * from the items counted by the piece, instead of adding 1.868 kg of
 * boerewors to 2 trays of eggs as "3.868 items".
 *
 * Earlier lines are marked from what they show: a scale label's line
 * (label_price), a quantity no piece count could be (1.868), or a product
 * ticked Sold by weight.
 */
return new class extends Migration {
    public function up(): void
    {
        Schema::table('sale_items', function (Blueprint $table) {
            $table->boolean('sold_by_weight')->default(false)->after('quantity');
        });

        DB::table('sale_items')
            ->where(fn ($q) => $q->whereNotNull('label_price')
                ->orWhereRaw('quantity <> ROUND(quantity)')
                ->orWhereIn('product_id', DB::table('products')->where('sold_by_weight', true)->select('id')))
            ->update(['sold_by_weight' => true]);
    }

    public function down(): void
    {
        Schema::table('sale_items', function (Blueprint $table) {
            $table->dropColumn('sold_by_weight');
        });
    }
};
