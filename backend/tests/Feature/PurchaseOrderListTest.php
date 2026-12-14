<?php

namespace Tests\Feature;

use App\Models\AuditLog;
use App\Models\Branch;
use App\Models\Product;
use App\Models\PurchaseOrder;
use App\Models\PurchaseOrderItem;
use App\Models\Stock;
use App\Models\Supplier;
use App\Models\User;
use App\Models\Warehouse;
use Database\Seeders\DatabaseSeeder;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Tests\TestCase;

/**
 * Deleting a purchase order: only before goods come in on it, and only by
 * someone who manages orders at its branch. And finding one.
 */
class PurchaseOrderListTest extends TestCase
{
    use RefreshDatabase;

    private User $admin;
    private Branch $branch;
    private Warehouse $store;
    private Product $soap;

    protected function setUp(): void
    {
        parent::setUp();
        $this->seed(DatabaseSeeder::class);
        $this->admin = User::where('username', 'admin')->firstOrFail();
        $this->branch = Branch::where('code', 'MAIN')->firstOrFail();
        $this->store = Warehouse::defaultForBranch($this->branch->id);
        $this->soap = Product::create([
            'name' => 'Soap', 'slug' => 'soap', 'sku' => 'SOAP-9', 'branch_id' => $this->branch->id,
            'cost_price' => 1, 'selling_price' => 2, 'is_active' => true, 'track_stock' => true,
        ]);
    }

    private function order(): PurchaseOrder
    {
        $supplier = Supplier::firstOrCreate(['name' => 'Soap Co']);

        return PurchaseOrder::findOrFail($this->actingAs($this->admin)->postJson('/api/purchase-orders', [
            'supplier_id' => $supplier->id, 'branch_id' => $this->branch->id, 'warehouse_id' => $this->store->id,
            'order_date' => '2026-12-11', 'items' => [['product_id' => $this->soap->id, 'quantity' => 50, 'unit_cost' => 1]],
        ])->assertCreated()->json('data.id'));
    }

    private function receive(PurchaseOrder $po, float $quantity): void
    {
        $this->actingAs($this->admin)->postJson("/api/purchase-orders/{$po->id}/receive", [
            'received_date' => '2026-12-11',
            'items' => [['purchase_order_item_id' => $po->items()->first()->id, 'product_id' => $this->soap->id, 'quantity' => $quantity, 'unit_cost' => 1]],
        ])->assertCreated();
    }

    public function test_a_draft_or_approved_order_is_deleted_with_its_lines(): void
    {
        $draft = $this->order();
        $approved = $this->order();
        $this->actingAs($this->admin)->postJson("/api/purchase-orders/{$approved->id}/approve")->assertOk();

        foreach ([$draft, $approved] as $po) {
            $this->actingAs($this->admin)->deleteJson("/api/purchase-orders/{$po->id}")->assertOk();
            $this->assertNull(PurchaseOrder::find($po->id));
            $this->assertSame(0, PurchaseOrderItem::where('purchase_order_id', $po->id)->count());

            // The activity log still says what it was.
            $log = AuditLog::where('auditable_type', PurchaseOrder::class)->where('auditable_id', $po->id)->where('event', 'deleted')->firstOrFail();
            $this->assertSame($po->reference, $log->old_values['reference']);
            $this->assertSame('Soap', $log->old_values['items'][0]['product_name']);
        }
        $this->actingAs($this->admin)->deleteJson("/api/purchase-orders/{$draft->id}")->assertNotFound();
    }

    public function test_an_order_with_goods_received_stays_and_so_does_its_stock(): void
    {
        $po = $this->order();
        $this->actingAs($this->admin)->postJson("/api/purchase-orders/{$po->id}/approve")->assertOk();

        foreach ([10, 40] as $quantity) { // partly, then all of it
            $this->receive($po, $quantity);
            $this->actingAs($this->admin)->deleteJson("/api/purchase-orders/{$po->id}")->assertStatus(422)
                ->assertJsonFragment(['message' => "{$po->reference} can't be deleted: goods have been received on it, so it's part of your stock records."]);
        }
        $this->assertNotNull(PurchaseOrder::find($po->id));
        $this->assertEquals(50, (float) Stock::where('product_id', $this->soap->id)->sum('quantity'));
    }

    public function test_searching_finds_an_order_by_its_reference_supplier_or_product(): void
    {
        $po = $this->order();
        $other = $this->order();
        $other->update(['supplier_id' => Supplier::create(['name' => 'Gwanda Wholesalers'])->id]);
        $other->items()->first()->product->update(['name' => 'Bath Soap']);

        $found = fn (string $search, string $more = '') => collect($this->actingAs($this->admin)
            ->getJson('/api/purchase-orders?search=' . urlencode($search) . $more)->assertOk()->json('data.data'))->pluck('id')->sort()->values()->all();

        $this->assertSame([$po->id], $found(strtolower($po->reference)));
        $this->assertSame([$other->id], $found('gwanda'));
        $this->assertSame([$po->id, $other->id], $found('bath'));
        $this->assertSame([$po->id, $other->id], $found('  '));
        $this->assertSame([], $found('nothing like it'));
        // Any other filter still narrows it.
        $this->assertSame([], $found('gwanda', '&status=received'));
    }

    /**
     * An order typed in Rands reaches the server in USD (R10 at R17 to the
     * dollar is $0.5882...), and must still come back as R10 a unit and
     * R1,680 for 168, not R10.03 and R1,685.04 as it did at 2 decimals.
     */
    public function test_an_order_typed_in_another_currency_keeps_its_value(): void
    {
        $rate = 17;
        $supplier = Supplier::firstOrCreate(['name' => 'Dragon Wholesale']);
        $id = $this->actingAs($this->admin)->postJson('/api/purchase-orders', [
            'supplier_id' => $supplier->id, 'branch_id' => $this->branch->id, 'warehouse_id' => $this->store->id,
            'order_date' => '2026-12-13', 'items' => [['product_id' => $this->soap->id, 'quantity' => 168, 'unit_cost' => 10 / $rate]],
        ])->assertCreated()->json('data.id');

        $po = $this->actingAs($this->admin)->getJson("/api/purchase-orders/{$id}")->assertOk()->json('data');
        $this->assertSame('10.00', number_format($po['items'][0]['unit_cost'] * $rate, 2));
        $this->assertSame('1680.00', number_format($po['items'][0]['subtotal'] * $rate, 2, '.', ''));
        $this->assertSame('1680.00', number_format($po['total'] * $rate, 2, '.', ''));

        $this->actingAs($this->admin)->postJson("/api/purchase-orders/{$id}/approve")->assertOk();
        $this->actingAs($this->admin)->postJson("/api/purchase-orders/{$id}/receive", [
            'received_date' => '2026-12-14', 'invoice_amount' => 1680 / $rate,
            'items' => [['purchase_order_item_id' => $po['items'][0]['id'], 'product_id' => $this->soap->id, 'quantity' => 168, 'unit_cost' => 10 / $rate]],
        ])->assertCreated();

        $receipt = $this->actingAs($this->admin)->getJson("/api/purchase-orders/{$id}")->json('data.goods_receipts.0');
        $this->assertSame('10.00', number_format($receipt['items'][0]['unit_cost'] * $rate, 2));
        $this->assertSame('1680.00', number_format($receipt['invoice_amount'] * $rate, 2, '.', ''));
    }

    public function test_only_someone_who_manages_orders_at_its_branch_can_delete_it(): void
    {
        $po = $this->order();
        foreach (['cashier', 'storekeeper'] as $role) {
            $user = tap(User::factory()->create(['branch_id' => $this->branch->id]))->assignRole($role);
            $this->actingAs($user)->deleteJson("/api/purchase-orders/{$po->id}")->assertStatus(403);
        }
        $north = Branch::create(['name' => 'North', 'code' => 'NORTH', 'is_active' => true]);
        $elsewhere = tap(User::factory()->create(['branch_id' => $north->id]))->assignRole('manager');
        $this->actingAs($elsewhere)->deleteJson("/api/purchase-orders/{$po->id}")->assertStatus(403);
        $this->assertNotNull(PurchaseOrder::find($po->id));

        $manager = tap(User::factory()->create(['branch_id' => $this->branch->id]))->assignRole('manager');
        $this->actingAs($manager)->deleteJson("/api/purchase-orders/{$po->id}")->assertOk();
    }
}
