<?php

namespace Tests\Feature;

use App\Models\Branch;
use App\Models\Product;
use App\Models\Stock;
use App\Models\StockAdjustment;
use App\Models\User;
use App\Models\Warehouse;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Spatie\Permission\Models\Role;
use Tests\TestCase;

/**
 * Bringing in stock in bulk: the Excel import adds a delivery to what's on
 * the shelf (mode=add) or sets the stock to a count (mode=set), weights keep
 * their decimals, and Add Stock takes several products in one go.
 */
class StockImportModeTest extends TestCase
{
    use RefreshDatabase;

    private Branch $branch;
    private Warehouse $warehouse;
    private User $admin;
    private Product $beef;

    protected function setUp(): void
    {
        parent::setUp();
        $this->branch = Branch::create(['name' => 'Main', 'code' => 'MAIN', 'currency' => 'USD', 'is_active' => true, 'is_main' => true]);
        $this->warehouse = Warehouse::create(['name' => 'Main Warehouse', 'code' => 'WH-MAIN', 'branch_id' => $this->branch->id, 'is_active' => true, 'is_default' => true]);
        Role::firstOrCreate(['name' => 'admin', 'guard_name' => 'web']);
        $this->admin = tap(User::factory()->create(['branch_id' => $this->branch->id]))->assignRole('admin');

        $this->beef = Product::create(['name' => 'Stewing Beef', 'slug' => 'stewing-beef', 'sku' => 'BEEF-STW', 'branch_id' => $this->branch->id,
            'cost_price' => 4.30, 'selling_price' => 6.50, 'is_active' => true, 'track_stock' => true]);
        Stock::create(['product_id' => $this->beef->id, 'warehouse_id' => $this->warehouse->id, 'quantity' => 5]);
    }

    private function import(array $rows, ?string $mode): \Illuminate\Testing\TestResponse
    {
        return $this->actingAs($this->admin, 'sanctum')->postJson('/api/inventory/import', array_filter([
            'warehouse_id' => $this->warehouse->id, 'rows' => $rows, 'mode' => $mode,
        ]));
    }

    private function stock(string $sku): float
    {
        return (float) Stock::where('product_id', Product::where('sku', $sku)->value('id'))->where('warehouse_id', $this->warehouse->id)->value('quantity');
    }

    public function test_a_delivery_is_added_to_the_stock_with_its_decimals(): void
    {
        $this->import([
            ['name' => 'Stewing Beef', 'sku' => 'BEEF-STW', 'quantity' => '11.256'],
            ['name' => 'T-Bone Steak', 'sku' => 'BEEF-TBN', 'quantity' => 8.5, 'selling_price' => 11, 'unit' => 'kg'],
        ], 'add')->assertOk()
            ->assertJsonPath('data.created', 1)->assertJsonPath('data.updated', 1)->assertJsonPath('data.stocked', 2);

        $this->assertSame(16.256, $this->stock('BEEF-STW'));
        $this->assertSame(8.5, $this->stock('BEEF-TBN'));

        // The adjustments history shows it, with before and after.
        $adjustment = StockAdjustment::with('items')->sole();
        $this->assertSame('in', $adjustment->type);
        $line = $adjustment->items->firstWhere('product_id', $this->beef->id);
        $this->assertEquals([5, 11.256, 16.256], [(float) $line->quantity_before, (float) $line->quantity_adjusted, (float) $line->quantity_after]);
    }

    public function test_a_count_sets_the_stock(): void
    {
        $this->import([['name' => 'Stewing Beef', 'sku' => 'BEEF-STW', 'quantity' => 3.75]], 'set')->assertOk();
        $this->assertSame(3.75, $this->stock('BEEF-STW'));
        $this->assertSame('correction', StockAdjustment::sole()->type);

        // A caller that doesn't say (an older page) still sets, as the import always did.
        $this->import([['name' => 'Stewing Beef', 'sku' => 'BEEF-STW', 'quantity' => 2]], null)->assertOk()->assertJsonPath('data.mode', 'set');
        $this->assertSame(2.0, $this->stock('BEEF-STW'));
    }

    public function test_a_bad_row_is_reported_and_the_others_still_import(): void
    {
        $this->import([
            ['name' => 'Stewing Beef', 'sku' => 'BEEF-STW', 'quantity' => -4],
            ['name' => 'Chicken Wings', 'sku' => 'CHK-WNG', 'quantity' => 12.4],
            ['name' => '', 'quantity' => 3],
        ], 'add')->assertOk()
            ->assertJsonPath('data.created', 1)->assertJsonPath('data.skipped', 1)->assertJsonCount(1, 'data.errors')
            ->assertJsonPath('data.errors.0', "Row 1 (Stewing Beef): the quantity can't be below 0");

        $this->assertSame(5.0, $this->stock('BEEF-STW'));
        $this->assertSame(12.4, $this->stock('CHK-WNG'));
    }

    public function test_an_import_that_changes_no_stock_leaves_no_adjustment(): void
    {
        $this->import([['name' => 'Stewing Beef', 'sku' => 'BEEF-STW', 'selling_price' => 7]], 'add')->assertOk();
        $this->assertSame(0, StockAdjustment::count());
        $this->assertSame(7.0, (float) $this->beef->fresh()->selling_price);
    }

    public function test_add_stock_takes_several_products_at_once(): void
    {
        $wings = Product::create(['name' => 'Chicken Wings', 'slug' => 'chicken-wings', 'sku' => 'CHK-WNG', 'branch_id' => $this->branch->id,
            'cost_price' => 2, 'selling_price' => 3, 'is_active' => true, 'track_stock' => true]);

        $this->actingAs($this->admin, 'sanctum')->postJson('/api/inventory/adjust', [
            'warehouse_id' => $this->warehouse->id, 'type' => 'in', 'reason' => 'Delivery',
            'items' => [
                ['product_id' => $this->beef->id, 'quantity' => 11.2, 'cost_price' => 4.30],
                ['product_id' => $wings->id, 'quantity' => 6.125],
            ],
        ])->assertCreated();

        $this->assertSame(16.2, $this->stock('BEEF-STW'));
        $this->assertSame(6.125, $this->stock('CHK-WNG'));
        $this->assertSame(2, StockAdjustment::sole()->items()->count());
    }
}
