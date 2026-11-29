<?php

namespace Tests\Feature;

use App\Models\Branch;
use App\Models\Product;
use App\Models\ProductVariant;
use App\Models\Stock;
use App\Models\User;
use App\Models\Warehouse;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Spatie\Permission\Models\Permission;
use Spatie\Permission\Models\Role;
use Tests\TestCase;

/**
 * The stock on hand at cost, at selling price, and the profit it makes if it
 * all sells. Only stock really there to sell counts.
 */
class StockValuationTest extends TestCase
{
    use RefreshDatabase;

    private Branch $branch;
    private Warehouse $warehouse;
    private User $manager;
    private int $sku = 0;

    protected function setUp(): void
    {
        parent::setUp();

        $this->branch = Branch::create(['name' => 'Main', 'code' => 'MAIN', 'currency' => 'USD', 'is_active' => true, 'is_main' => true]);
        $this->warehouse = Warehouse::create(['name' => 'Main WH', 'code' => 'WH-MAIN', 'branch_id' => $this->branch->id, 'is_active' => true, 'is_default' => true]);

        $viewReports = Permission::firstOrCreate(['name' => 'view_reports', 'guard_name' => 'web']);
        Role::firstOrCreate(['name' => 'manager', 'guard_name' => 'web'])->givePermissionTo($viewReports);
        $this->manager = tap(User::factory()->create(['branch_id' => $this->branch->id]))->assignRole('manager');
    }

    private function product(float $cost, float $price, float $qty, array $extra = [], ?Warehouse $warehouse = null): Product
    {
        $n = ++$this->sku;
        $product = Product::create(array_merge([
            'name' => "Item {$n}", 'slug' => "item-{$n}", 'sku' => "SKU{$n}", 'branch_id' => $this->branch->id,
            'cost_price' => $cost, 'selling_price' => $price, 'is_active' => true, 'track_stock' => true,
        ], $extra));
        Stock::create(['product_id' => $product->id, 'warehouse_id' => ($warehouse ?? $this->warehouse)->id, 'quantity' => $qty]);

        return $product;
    }

    private function valuation(array $query = []): array
    {
        return $this->actingAs($this->manager, 'sanctum')
            ->getJson('/api/reports/stock-valuation?' . http_build_query($query))
            ->assertOk()
            ->json('data');
    }

    public function test_it_values_stock_at_cost_and_at_selling_price(): void
    {
        $this->product(2, 5, 10);      // cost 20, sells for 50
        $this->product(1.5, 2, 4);     // cost 6, sells for 8

        $data = $this->valuation();

        $this->assertEqualsWithDelta(26, $data['cost_value'], 0.001);
        $this->assertEqualsWithDelta(58, $data['selling_value'], 0.001);
        $this->assertEqualsWithDelta(32, $data['expected_profit'], 0.001);
        $this->assertEqualsWithDelta(55.17, $data['margin'], 0.01);
        $this->assertSame(2, $data['products_in_stock']);
    }

    public function test_stock_not_there_to_sell_is_left_out(): void
    {
        $this->product(2, 5, 10);
        $this->product(3, 6, -4);                               // sold past zero
        $this->product(3, 6, 0);                                // out of stock
        $this->product(3, 6, 8, ['track_stock' => false]);      // a service
        $this->product(3, 6, 8, ['is_active' => false]);        // switched off
        $this->product(3, 6, 8, ['made_to_order' => true]);     // made from its recipe

        $data = $this->valuation();

        $this->assertEqualsWithDelta(20, $data['cost_value'], 0.001);
        $this->assertEqualsWithDelta(50, $data['selling_value'], 0.001);
        $this->assertSame(1, $data['products_in_stock']);
    }

    public function test_a_variant_is_valued_at_its_own_prices(): void
    {
        $shirt = $this->product(10, 20, 2, ['has_variants' => true]);  // 2 of the plain shirt
        $xl = ProductVariant::create(['product_id' => $shirt->id, 'name' => 'XL', 'cost_price' => 12, 'selling_price' => 25]);
        $priced = ProductVariant::create(['product_id' => $shirt->id, 'name' => 'S']);  // no prices: the shirt's own
        Stock::create(['product_id' => $shirt->id, 'product_variant_id' => $xl->id, 'warehouse_id' => $this->warehouse->id, 'quantity' => 3]);
        Stock::create(['product_id' => $shirt->id, 'product_variant_id' => $priced->id, 'warehouse_id' => $this->warehouse->id, 'quantity' => 1]);

        $data = $this->valuation();

        $this->assertEqualsWithDelta(2 * 10 + 3 * 12 + 1 * 10, $data['cost_value'], 0.001);
        $this->assertEqualsWithDelta(2 * 20 + 3 * 25 + 1 * 20, $data['selling_value'], 0.001);
        $this->assertSame(1, $data['products_in_stock']);
    }

    public function test_it_counts_stock_with_no_cost_or_no_selling_price(): void
    {
        $this->product(2, 5, 10);
        $this->product(0, 5, 10);
        $this->product(2, 0, 10);

        $data = $this->valuation();

        $this->assertSame(1, $data['without_cost']);
        $this->assertSame(1, $data['without_price']);
    }

    public function test_a_branch_user_sees_only_their_branch(): void
    {
        $this->product(2, 5, 10);
        $other = Branch::create(['name' => 'Town', 'code' => 'TOWN', 'currency' => 'USD', 'is_active' => true]);
        $otherWh = Warehouse::create(['name' => 'Town WH', 'code' => 'WH-TOWN', 'branch_id' => $other->id, 'is_active' => true]);
        $this->product(100, 200, 10, ['branch_id' => $other->id], $otherWh);

        $data = $this->valuation(['branch_id' => $other->id]);  // not theirs to ask for

        $this->assertEqualsWithDelta(20, $data['cost_value'], 0.001);
    }

    public function test_the_inventory_report_agrees_with_the_valuation(): void
    {
        $this->product(2, 5, 10);
        $this->product(3, 6, -4);
        $this->product(3, 6, 8, ['made_to_order' => true]);

        $summary = $this->actingAs($this->manager, 'sanctum')
            ->getJson('/api/reports/inventory')
            ->assertOk()
            ->json('data.summary');
        $data = $this->valuation();

        $this->assertEqualsWithDelta($data['cost_value'], $summary['total_stock_value'], 0.001);
        $this->assertEqualsWithDelta($data['selling_value'], $summary['total_selling_value'], 0.001);
        $this->assertEqualsWithDelta($data['expected_profit'], $summary['expected_profit'], 0.001);
    }

    public function test_it_needs_the_view_reports_permission(): void
    {
        $cashier = User::factory()->create(['branch_id' => $this->branch->id]);

        $this->actingAs($cashier, 'sanctum')->getJson('/api/reports/stock-valuation')->assertForbidden();
    }
}
