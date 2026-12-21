<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

/**
 * Stock added as a delivery (Add Stock) can say who it came from and on which
 * invoice, as goods received on a purchase order already do — for the GRV
 * report and Stock Movement by Supplier.
 */
return new class extends Migration
{
    private const TABLES = ['stock_adjustments', 'ingredient_stock_adjustments'];

    public function up(): void
    {
        foreach (self::TABLES as $name) {
            Schema::table($name, function (Blueprint $table) {
                $table->foreignId('supplier_id')->nullable()->constrained()->nullOnDelete();
                $table->string('invoice_number')->nullable();
            });
        }
    }

    public function down(): void
    {
        foreach (self::TABLES as $name) {
            Schema::table($name, function (Blueprint $table) {
                $table->dropConstrainedForeignId('supplier_id');
                $table->dropColumn('invoice_number');
            });
        }
    }
};
