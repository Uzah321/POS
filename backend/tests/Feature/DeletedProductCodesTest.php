<?php

namespace Tests\Feature;

use App\Models\AuditLog;
use App\Models\Product;
use App\Models\User;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\DB;
use Tests\TestCase;

/**
 * A deleted product gives up its SKU, barcode and PLU code, so a product
 * still on sale can use them: the scale's label code for Spleen was held by
 * a deleted Tripe at Fat Bone (2026-12-04), so the till couldn't find 102
 * and Products wouldn't let anything else have it.
 */
class DeletedProductCodesTest extends TestCase
{
    use RefreshDatabase;

    private User $admin;

    protected function setUp(): void
    {
        parent::setUp();
        $this->admin = User::create(['name' => 'Admin', 'username' => 'admin' . uniqid(), 'password' => bcrypt('secret1'), 'is_active' => true]);
    }

    private function product(array $attributes): array
    {
        return $this->actingAs($this->admin)->postJson('/api/products', array_merge([
            'cost_price' => 1, 'selling_price' => 2,
        ], $attributes))->assertCreated()->json('data');
    }

    public function test_deleting_a_product_frees_its_codes_for_another(): void
    {
        $tripe = $this->product(['name' => 'TRIPE', 'sku' => 'TRP-1', 'barcode' => '102', 'plu_code' => '102']);

        // While Tripe is on sale, nothing else can have its codes.
        $this->postJson('/api/products', ['name' => 'SPLEEN', 'barcode' => '102', 'cost_price' => 1, 'selling_price' => 2])
            ->assertStatus(422)->assertJsonValidationErrors('barcode');

        $this->deleteJson("/api/products/{$tripe['id']}")->assertOk();

        $deleted = Product::withTrashed()->find($tripe['id']);
        $this->assertNull($deleted->sku);
        $this->assertNull($deleted->barcode);
        $this->assertNull($deleted->plu_code);

        // The activity log still says what they were.
        $log = AuditLog::where('auditable_id', $tripe['id'])->where('event', 'deleted')->latest('id')->first();
        $this->assertSame('102', $log->old_values['barcode'] ?? null);

        // Now a product on sale can take them, and a scan of 102 finds it.
        $spleen = $this->product(['name' => 'SPLEEN', 'sku' => 'TRP-1', 'barcode' => '102', 'plu_code' => '102']);
        $found = collect($this->getJson('/api/products/search?q=102')->assertOk()->json('data'))->pluck('id');
        $this->assertSame([$spleen['id']], $found->all());
    }

    public function test_the_migration_frees_codes_of_products_deleted_before(): void
    {
        $tripe = $this->product(['name' => 'TRIPE', 'barcode' => '102']);
        $kept = $this->product(['name' => 'OX LIVER', 'barcode' => '106']);
        // Deleted the old way, codes and all.
        DB::table('products')->where('id', $tripe['id'])->update(['deleted_at' => now()]);

        (require database_path('migrations/2026_12_04_000001_free_codes_held_by_deleted_products.php'))->up();

        $this->assertNull(Product::withTrashed()->find($tripe['id'])->barcode);
        $this->assertSame('106', Product::find($kept['id'])->barcode);
        $note = AuditLog::where('auditable_id', $tripe['id'])->where('event', 'updated')->latest('id')->first();
        $this->assertSame('102', $note->old_values['barcode'] ?? null);

        $this->product(['name' => 'SPLEEN', 'barcode' => '102']);
    }
}
