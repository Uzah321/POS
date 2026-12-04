<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Schema;

/**
 * A deleted product kept its SKU, barcode and PLU code, and the unique
 * indexes on them count deleted rows: a live product couldn't be given a
 * code a deleted one had ("already taken"), while scanning that code found
 * nothing. Deleting now lets go of them (Product::releaseCodes()); this does
 * the same for products deleted before, noting each one's old codes in the
 * activity log.
 */
return new class extends Migration
{
    public function up(): void
    {
        $now = now();
        $audit = Schema::hasTable('audit_logs');

        DB::table('products')
            ->whereNotNull('deleted_at')
            ->where(fn ($q) => $q->whereNotNull('sku')->orWhereNotNull('barcode')->orWhereNotNull('plu_code'))
            ->orderBy('id')
            ->get(['id', 'name', 'sku', 'barcode', 'plu_code'])
            ->each(function ($product) use ($now, $audit) {
                if ($audit) {
                    DB::table('audit_logs')->insert([
                        'event'          => 'updated',
                        'auditable_type' => 'App\Models\Product',
                        'auditable_id'   => $product->id,
                        'old_values'     => json_encode(['sku' => $product->sku, 'barcode' => $product->barcode, 'plu_code' => $product->plu_code]),
                        'new_values'     => json_encode(['sku' => null, 'barcode' => null, 'plu_code' => null, 'name' => $product->name, 'reason' => 'Codes freed: the product is deleted']),
                        'created_at'     => $now,
                        'updated_at'     => $now,
                    ]);
                }
                DB::table('products')->where('id', $product->id)->update(['sku' => null, 'barcode' => null, 'plu_code' => null]);
            });
    }

    public function down(): void
    {
        // Nothing to put back: each product's old codes are in the activity log.
    }
};
