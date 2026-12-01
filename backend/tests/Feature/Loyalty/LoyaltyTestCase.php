<?php

namespace Tests\Feature\Loyalty;

use App\Models\Branch;
use App\Models\Category;
use App\Models\Customer;
use App\Models\Product;
use App\Models\Sale;
use App\Models\Setting;
use App\Models\Stock;
use App\Models\User;
use App\Models\Warehouse;
use App\Services\Loyalty\LoyaltyService;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Testing\TestResponse;
use Spatie\Permission\Models\Permission;
use Spatie\Permission\Models\Role;
use Spatie\Permission\PermissionRegistrar;
use Tests\TestCase;

/** A store with one branch, a few products, an admin, a cashier and a customer. */
abstract class LoyaltyTestCase extends TestCase
{
    use RefreshDatabase;

    protected Branch $branch;
    protected Warehouse $warehouse;
    protected Category $groceries;
    protected Category $tobacco;
    protected User $admin;
    protected User $cashier;
    protected Customer $customer;
    private int $sku = 0;

    protected function setUp(): void
    {
        parent::setUp();
        $this->withoutDefer();

        $this->branch = Branch::create(['name' => 'Main', 'code' => 'MAIN', 'currency' => 'USD', 'is_active' => true, 'is_main' => true]);
        $this->warehouse = Warehouse::create(['name' => 'Main WH', 'code' => 'WH-MAIN', 'branch_id' => $this->branch->id, 'is_active' => true, 'is_default' => true]);
        $this->groceries = Category::create(['name' => 'Groceries', 'slug' => 'groceries']);
        $this->tobacco = Category::create(['name' => 'Tobacco', 'slug' => 'tobacco']);

        foreach (['manage_settings', 'apply_discounts', 'void_sales', 'process_refunds', 'create_sales', 'view_customers', 'manage_customers', 'view_loyalty', 'redeem_loyalty', 'adjust_loyalty'] as $name) {
            Permission::firstOrCreate(['name' => $name, 'guard_name' => 'web']);
        }
        Role::firstOrCreate(['name' => 'admin', 'guard_name' => 'web'])->syncPermissions(Permission::all());
        Role::firstOrCreate(['name' => 'cashier', 'guard_name' => 'web'])->syncPermissions(['create_sales', 'redeem_loyalty']);
        app(PermissionRegistrar::class)->forgetCachedPermissions();

        $this->admin = tap(User::factory()->create(['branch_id' => $this->branch->id]))->assignRole('admin');
        $this->cashier = tap(User::factory()->create(['branch_id' => $this->branch->id]))->assignRole('cashier');
        $this->customer = Customer::create(['name' => 'Tendai Moyo', 'email' => 'tendai@example.com', 'phone' => '077 123 4567', 'branch_id' => $this->branch->id]);

        // Most tests sell to a customer who isn't signed up yet and look at
        // what they earn, so they join on that purchase; the default is off
        // (LoyaltySettingsTest::test_customers_join_only_when_signed_up_by_default).
        $this->settings(['loyalty_enabled' => 'true', 'loyalty_auto_enrol' => 'true']);
    }

    protected function settings(array $values): void
    {
        foreach ($values as $key => $value) {
            Setting::set($key, (string) $value);
        }
    }

    protected function product(float $price, ?Category $category = null, array $extra = []): Product
    {
        $n = ++$this->sku;
        $product = Product::create(array_merge([
            'name' => "Item {$n}", 'slug' => "item-{$n}", 'sku' => "SKU{$n}", 'branch_id' => $this->branch->id,
            'category_id' => ($category ?? $this->groceries)->id,
            'cost_price' => round($price / 2, 2), 'selling_price' => $price, 'is_active' => true, 'is_taxable' => true, 'track_stock' => true,
        ], $extra));
        Stock::create(['product_id' => $product->id, 'warehouse_id' => $this->warehouse->id, 'quantity' => 1000]);

        return $product;
    }

    /**
     * Rings up a sale. $lines: [[product, qty], …]; $payments default to
     * cash for the whole total.
     */
    protected function sell(array $lines, ?array $payments = null, array $extra = [], ?User $as = null, ?Customer $customer = null): TestResponse
    {
        $items = array_map(fn ($l) => ['product_id' => $l[0]->id, 'quantity' => $l[1] ?? 1, 'unit_price' => (float) $l[0]->selling_price], $lines);
        $total = array_sum(array_map(fn ($i) => $i['quantity'] * $i['unit_price'], $items)) - (float) ($extra['discount_value'] ?? 0);

        return $this->actingAs($as ?? $this->admin, 'sanctum')->postJson('/api/sales', array_merge([
            'branch_id'   => $this->branch->id,
            'customer_id' => ($customer ?? $this->customer)->id,
            'items'       => $items,
            'payments'    => $payments ?? [['method' => 'cash', 'amount' => $total]],
        ], $extra));
    }

    protected function loyalty(): LoyaltyService
    {
        return app(LoyaltyService::class);
    }

    /** Gives the customer points by hand (enrolling them first). */
    protected function givePoints(int $points, ?Customer $customer = null): void
    {
        $customer ??= $this->customer;
        $this->loyalty()->enrol($customer, $this->admin);
        $this->loyalty()->adjust($customer->fresh(), $points, 'Opening balance', $this->admin);
    }

    protected function balance(?Customer $customer = null): int
    {
        return (int) ($customer ?? $this->customer)->fresh()->loyalty_points;
    }

    protected function saleFrom(TestResponse $response): Sale
    {
        return Sale::findOrFail($response->assertCreated()->json('data.id'));
    }
}
