<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

/**
 * Purchase order amounts are stored in the base currency (USD) and entered in
 * the user's currency, like sales (2026_11_14_000002). At 2 decimals an order
 * placed in Rands lost its value on the way: at R17 to the dollar, R10.00 is
 * $0.588235, saved as $0.59, which showed as R10.03 and turned a R1,680.00
 * order into R1,685.04. Orders, their lines and goods received now keep 6.
 */
return new class extends Migration {
    public function up(): void
    {
        Schema::table('purchase_orders', function (Blueprint $table) {
            foreach (['subtotal', 'tax_amount', 'discount_amount', 'total', 'amount_paid'] as $column) {
                $table->decimal($column, 18, 6)->default(0)->change();
            }
        });

        Schema::table('purchase_order_items', function (Blueprint $table) {
            $table->decimal('unit_cost', 18, 6)->change();
            $table->decimal('tax_amount', 18, 6)->default(0)->change();
            $table->decimal('subtotal', 18, 6)->change();
        });

        Schema::table('goods_receipt_items', fn (Blueprint $table) => $table->decimal('unit_cost', 18, 6)->change());
        Schema::table('goods_receipts', fn (Blueprint $table) => $table->decimal('invoice_amount', 18, 6)->nullable()->change());
    }

    public function down(): void
    {
        Schema::table('purchase_orders', function (Blueprint $table) {
            foreach (['subtotal', 'tax_amount', 'discount_amount', 'total', 'amount_paid'] as $column) {
                $table->decimal($column, 15, 2)->default(0)->change();
            }
        });

        Schema::table('purchase_order_items', function (Blueprint $table) {
            $table->decimal('unit_cost', 15, 2)->change();
            $table->decimal('tax_amount', 15, 2)->default(0)->change();
            $table->decimal('subtotal', 15, 2)->change();
        });

        Schema::table('goods_receipt_items', fn (Blueprint $table) => $table->decimal('unit_cost', 15, 2)->change());
        Schema::table('goods_receipts', fn (Blueprint $table) => $table->decimal('invoice_amount', 15, 2)->nullable()->change());
    }
};
