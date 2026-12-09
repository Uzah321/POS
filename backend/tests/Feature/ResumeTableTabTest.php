<?php

namespace Tests\Feature;

use App\Models\Branch;
use App\Models\Product;
use App\Models\RestaurantTable;
use App\Models\Stock;
use App\Models\User;
use App\Models\Warehouse;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Spatie\Permission\Models\Permission;
use Spatie\Permission\Models\Role;
use Spatie\Permission\PermissionRegistrar;
use Tests\TestCase;

/**
 * A table's open tab, picked up again from the Tables page (on this tablet
 * after a reload, or on another one): the till reads the tab back from the
 * server, and needs its table and waiter by name — for the order header,
 * and for the table printed on the next kitchen ticket.
 */
class ResumeTableTabTest extends TestCase
{
    use RefreshDatabase;

    public function test_an_open_tab_comes_back_with_its_table_and_waiter(): void
    {
        $branch = Branch::create(['name' => 'Main', 'code' => 'MAIN', 'currency' => 'USD', 'is_active' => true, 'is_main' => true]);
        $warehouse = Warehouse::create(['name' => 'Main WH', 'code' => 'WH-MAIN', 'branch_id' => $branch->id, 'is_active' => true, 'is_default' => true]);
        Permission::firstOrCreate(['name' => 'create_sales', 'guard_name' => 'web']);
        Role::firstOrCreate(['name' => 'cashier', 'guard_name' => 'web'])->syncPermissions(['create_sales']);
        Role::firstOrCreate(['name' => 'waiter', 'guard_name' => 'web'])->syncPermissions(['create_sales']);
        app(PermissionRegistrar::class)->forgetCachedPermissions();
        $cashier = tap(User::factory()->create(['branch_id' => $branch->id]))->assignRole('cashier');
        $waiter = tap(User::factory()->create(['branch_id' => $branch->id, 'name' => 'Tendai']))->assignRole('waiter');
        $table = RestaurantTable::create(['branch_id' => $branch->id, 'name' => 'Table 4', 'seats' => 4, 'is_active' => true]);
        $stew = Product::create(['name' => 'Sadza & Beef Stew', 'slug' => 'stew', 'sku' => 'STEW', 'branch_id' => $branch->id,
            'cost_price' => 2, 'selling_price' => 5, 'is_active' => true, 'track_stock' => true]);
        Stock::create(['product_id' => $stew->id, 'warehouse_id' => $warehouse->id, 'quantity' => 50]);

        $tab = $this->actingAs($cashier, 'sanctum')->postJson('/api/sales', [
            'branch_id' => $branch->id,
            'status'    => 'open',
            'order_type' => 'sit_in',
            'table_id'  => $table->id,
            'waiter_id' => $waiter->id,
            'items'     => [['product_id' => $stew->id, 'quantity' => 2, 'unit_price' => 5]],
        ])->assertCreated()->json('data.id');

        $this->getJson("/api/sales/{$tab}")->assertOk()
            ->assertJsonPath('data.status', 'open')
            ->assertJsonPath('data.table.name', 'Table 4')
            ->assertJsonPath('data.waiter.name', 'Tendai');
    }
}
