<?php

namespace Tests\Feature;

use App\Models\Branch;
use App\Models\Ingredient;
use App\Models\Product;
use App\Models\StockAdjustment;
use App\Models\Supplier;
use App\Models\User;
use App\Models\Warehouse;
use Database\Seeders\DatabaseSeeder;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Carbon;
use Illuminate\Testing\TestResponse;
use Tests\TestCase;

/**
 * The GRV report (every delivery, by invoice) and Stock Movement by Supplier,
 * from purchase orders received and from stock added as a delivery.
 */
class SupplierStockReportsTest extends TestCase
{
    use RefreshDatabase;

    private User $admin;
    private Branch $branch;
    private Warehouse $store;
    private Supplier $soapCo;
    private Supplier $mill;
    private Product $soap;
    private Product $bucket;

    protected function setUp(): void
    {
        parent::setUp();
        $this->seed(DatabaseSeeder::class);
        $this->admin = User::where('username', 'admin')->firstOrFail();
        $this->branch = Branch::where('code', 'MAIN')->firstOrFail();
        $this->store = Warehouse::defaultForBranch($this->branch->id);
        $this->soapCo = Supplier::create(['name' => 'Soap Co', 'branch_id' => $this->branch->id]);
        $this->mill = Supplier::create(['name' => 'The Mill', 'branch_id' => $this->branch->id]);
        $this->soap = $this->product('Soap', $this->branch);
        $this->bucket = $this->product('Bucket', $this->branch);
        $this->at('2027-03-03 08:00');
    }

    private function product(string $name, Branch $branch): Product
    {
        return Product::create([
            'name' => $name, 'slug' => strtolower($name) . $branch->id, 'sku' => strtoupper($name) . $branch->id, 'branch_id' => $branch->id,
            'cost_price' => 1, 'selling_price' => 2, 'is_active' => true, 'track_stock' => true,
        ]);
    }

    private function at(string $utc): void
    {
        $this->travelTo(Carbon::parse($utc, 'UTC'));
    }

    private function api(string $method, string $path, array $data = [], ?User $as = null): TestResponse
    {
        return $this->actingAs($as ?? $this->admin)->json($method, "/api{$path}", $data);
    }

    /** An approved order for $quantity of a product at 1.50 each. */
    private function order(Supplier $supplier, Product $product, float $quantity): array
    {
        $po = $this->api('POST', '/purchase-orders', [
            'supplier_id' => $supplier->id, 'branch_id' => $this->branch->id, 'warehouse_id' => $this->store->id,
            'order_date' => '2027-03-01', 'items' => [['product_id' => $product->id, 'quantity' => $quantity, 'unit_cost' => 1.5]],
        ])->assertCreated()->json('data');
        $this->api('POST', "/purchase-orders/{$po['id']}/approve")->assertOk();

        return $po;
    }

    private function receive(array $po, float $quantity, string $date, array $invoice = []): void
    {
        $this->api('POST', "/purchase-orders/{$po['id']}/receive", [
            'received_date' => $date, ...$invoice,
            'items' => [['purchase_order_item_id' => $po['items'][0]['id'], 'product_id' => $po['items'][0]['product_id'], 'quantity' => $quantity, 'unit_cost' => 1.5]],
        ])->assertCreated();
    }

    private function addStock(Product $product, float $quantity, array $extra = []): void
    {
        $this->api('POST', '/inventory/adjust', [
            'warehouse_id' => $this->store->id, 'type' => 'in', 'delivery' => true,
            'items' => [['product_id' => $product->id, 'quantity' => $quantity]], ...$extra,
        ])->assertSuccessful();
    }

    private function grv(string $from, string $to, string $query = '', ?User $as = null): array
    {
        return $this->api('GET', "/reports/grv?from={$from}&to={$to}{$query}", as: $as)->assertOk()->json('data.rows');
    }

    private function movement(Supplier $supplier, string $from = '2027-03-01', string $to = '2027-03-31'): array
    {
        return $this->api('GET', "/reports/supplier-movement?supplier_id={$supplier->id}&from={$from}&to={$to}")->assertOk()->json('data');
    }

    public function test_grvs_are_listed_by_invoice_with_their_lines(): void
    {
        $po = $this->order($this->soapCo, $this->soap, 50);
        $this->receive($po, 30, '2027-03-03', ['invoice_number' => 'INV-7', 'invoice_date' => '2027-03-02', 'invoice_amount' => 75]);
        $this->at('2027-03-05 08:00');
        // The rest of the same invoice, two days later.
        $this->receive($po, 20, '2027-03-05', ['invoice_number' => 'inv-7 ', 'invoice_amount' => 75]);
        // Another supplier's invoice of the same number is another invoice.
        $this->addStock($this->bucket, 4, ['supplier_id' => $this->mill->id, 'invoice_number' => 'INV-7', 'items' => [['product_id' => $this->bucket->id, 'quantity' => 4, 'cost_price' => 2]]]);

        $rows = $this->grv('2027-03-01', '2027-03-31');
        $this->assertCount(2, $rows);
        $soap = collect($rows)->firstWhere('supplier', 'Soap Co');
        $this->assertSame('2027-03-02', $soap['invoice_date']);
        $this->assertEquals(75, $soap['invoice_amount']); // asked twice, invoiced once
        $this->assertEquals(75, $soap['total']);
        $this->assertSame(['2027-03-05', '2027-03-03'], array_column($soap['grvs'], 'date'));
        $this->assertSame([$po['reference'], $po['reference']], array_column($soap['grvs'], 'order'));
        $this->assertEquals([20, 30], array_column($soap['lines'], 'quantity'));
        $this->assertEquals([1.5, 1.5], array_column($soap['lines'], 'unit_cost'));
        $this->assertEquals([30, 45], array_column($soap['lines'], 'total'));

        $mill = collect($rows)->firstWhere('supplier', 'The Mill');
        $this->assertSame('INV-7', $mill['invoice_number']);
        $this->assertEquals(8, $mill['total']);
        $this->assertStringStartsWith('GRV-', $mill['grvs'][0]['reference']);
    }

    public function test_the_period_is_the_received_date_or_the_shops_day(): void
    {
        // Entered on the 3rd for goods that came on 27 February.
        $this->receive($this->order($this->soapCo, $this->soap, 5), 5, '2027-02-27');
        // 23:30 UTC on the 9th is 01:30 on the 10th in the shop.
        $this->at('2027-03-09 23:30');
        $this->addStock($this->bucket, 2);

        $february = $this->grv('2027-02-01', '2027-02-28');
        $this->assertCount(1, $february);
        $this->assertSame('2027-02-27', $february[0]['date']);
        $this->assertSame('2027-03-03', $february[0]['grvs'][0]['entered']);
        $this->assertCount(1, $this->grv('2027-02-27', '2027-02-27'));
        $this->assertCount(0, $this->grv('2027-03-03', '2027-03-03'));

        $this->assertCount(0, $this->grv('2027-03-09', '2027-03-09'));
        $tenth = $this->grv('2027-03-10', '2027-03-10');
        $this->assertCount(1, $tenth);
        // No supplier, invoice or cost given: shown as it is, not left out.
        $this->assertNull($tenth[0]['supplier']);
        $this->assertNull($tenth[0]['invoice_number']);
        $this->assertNull($tenth[0]['lines'][0]['unit_cost']);
        $this->assertTrue($tenth[0]['uncosted']);
    }

    public function test_only_deliveries_are_grvs_and_only_they_keep_a_supplier(): void
    {
        $this->addStock($this->soap, 3, ['delivery' => false, 'supplier_id' => $this->soapCo->id, 'invoice_number' => 'X1']);
        $this->addStock($this->soap, 3, ['type' => 'opening']);

        $this->assertSame([], $this->grv('2027-03-01', '2027-03-31'));
        $this->assertSame(0, StockAdjustment::whereNotNull('supplier_id')->orWhereNotNull('invoice_number')->count());
        $this->assertSame([], $this->movement($this->soapCo)['rows']);
    }

    public function test_ingredient_deliveries_are_grvs_too(): void
    {
        $flour = Ingredient::findOrFail($this->api('POST', '/ingredients', [
            'name' => 'Flour', 'stock_unit' => 'kg', 'initial_quantity' => 10, 'warehouse_id' => $this->store->id,
        ])->assertCreated()->json('data.id'));
        $yeast = Ingredient::findOrFail($this->api('POST', '/ingredients', ['name' => 'Yeast', 'stock_unit' => 'kg'])->assertCreated()->json('data.id'));
        $invoice = ['warehouse_id' => $this->store->id, 'delivery' => true, 'supplier_id' => $this->mill->id, 'invoice_number' => 'M-1'];
        $this->api('POST', "/ingredients/{$flour->id}/add-stock", ['quantity' => 25, ...$invoice])->assertOk();
        $this->api('POST', "/ingredients/{$yeast->id}/add-stock", ['quantity' => 2, ...$invoice])->assertOk();
        $this->api('POST', "/ingredients/{$flour->id}/subtract-stock", ['quantity' => 1, 'reason' => 'Wet', 'warehouse_id' => $this->store->id])->assertOk();

        // Added one at a time, on one invoice; the opening stock isn't a delivery.
        $rows = $this->grv('2027-03-01', '2027-03-31');
        $this->assertCount(1, $rows);
        $this->assertEqualsCanonicalizing(['Flour', 'Yeast'], array_column($rows[0]['lines'], 'description'));
        $this->assertCount(2, $rows[0]['grvs']);

        $report = $this->movement($this->mill);
        $this->assertSame(['Flour', 'Yeast'], array_column($report['rows'], 'description'));
        $row = $report['rows'][0];
        $this->assertEquals(25, $row['grv']);
        $this->assertEquals(25, $row['supplier_grv']);
        $this->assertEquals(9, $row['adjusted']); // opening stock 10, less 1 wasted
        $this->assertEquals(34, $row['closing']);
        $this->assertEquals($row['closing'], $row['opening'] - $row['sales'] + $row['grv'] + $row['transfers'] + $row['adjusted'] - $row['issued']);
        $this->assertFalse($report['has_other_suppliers']);
    }

    public function test_a_suppliers_movement_has_only_their_items(): void
    {
        $this->receive($this->order($this->soapCo, $this->soap, 50), 50, '2027-03-03', ['invoice_number' => 'A1']);
        $this->addStock($this->bucket, 6, ['supplier_id' => $this->mill->id]);
        // Soap from the mill as well: it's an item of both.
        $this->addStock($this->soap, 10, ['supplier_id' => $this->mill->id]);
        $this->api('POST', '/sales', [
            'branch_id' => $this->branch->id,
            'items' => [['product_id' => $this->soap->id, 'quantity' => 8, 'unit_price' => 2]],
            'payments' => [['method' => 'cash', 'amount' => 16]],
        ])->assertCreated();

        $soapCo = $this->movement($this->soapCo);
        $this->assertSame(['Soap'], array_column($soapCo['rows'], 'description'));
        $this->assertEquals([0, 8, 60, 52, 50], array_values(array_map(fn ($k) => $soapCo['rows'][0][$k], ['opening', 'sales', 'grv', 'closing', 'supplier_grv'])));
        $this->assertTrue($soapCo['has_other_suppliers']);

        $mill = $this->movement($this->mill);
        $this->assertSame(['Bucket', 'Soap'], array_column($mill['rows'], 'description'));
        $this->assertEquals([6, 10], array_column($mill['rows'], 'supplier_grv'));

        // A later period: what's on hand, nothing received.
        $this->at('2027-04-02 08:00');
        $april = $this->movement($this->soapCo, '2027-04-01', '2027-04-30');
        $this->assertEquals([52, 0, 52], [$april['rows'][0]['opening'], $april['rows'][0]['grv'], $april['rows'][0]['closing']]);
        $this->assertFalse($april['has_other_suppliers']);
    }

    public function test_a_deleted_supplier_and_product_still_show_on_the_grv(): void
    {
        $this->receive($this->order($this->soapCo, $this->soap, 5), 5, '2027-03-03');
        $this->soapCo->delete();
        $this->soap->delete();

        $rows = $this->grv('2027-03-03', '2027-03-03');
        $this->assertSame('Soap Co', $rows[0]['supplier']);
        $this->assertSame('Soap', $rows[0]['lines'][0]['description']);
    }

    public function test_a_manager_sees_only_their_branch(): void
    {
        $this->addStock($this->soap, 5, ['supplier_id' => $this->soapCo->id]);
        $north = Branch::create(['name' => 'North', 'code' => 'NORTH', 'is_active' => true]);
        Warehouse::create(['name' => 'North Store', 'code' => 'NTH', 'branch_id' => $north->id, 'is_active' => true, 'is_default' => true]);
        $manager = User::factory()->create(['branch_id' => $north->id]);
        $manager->givePermissionTo('view_reports');

        $this->assertSame([], $this->grv('2027-03-01', '2027-03-31', "&branch_id={$this->branch->id}", $manager));
        $this->assertSame([], $this->api('GET', "/reports/supplier-movement?supplier_id={$this->soapCo->id}&from=2027-03-01&to=2027-03-31", as: $manager)->assertOk()->json('data.rows'));
        $this->api('GET', '/reports/supplier-movement?from=2027-03-01&to=2027-03-31')->assertStatus(422);
    }
}
