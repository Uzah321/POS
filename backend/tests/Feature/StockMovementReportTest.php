<?php

namespace Tests\Feature;

use App\Models\Branch;
use App\Models\Product;
use App\Models\Stock;
use App\Models\Stocktake;
use App\Models\StocktakeItem;
use App\Models\Supplier;
use App\Models\User;
use App\Models\Warehouse;
use Database\Seeders\DatabaseSeeder;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Carbon;
use Tests\TestCase;

/**
 * Inventory Transactions Movement: opening, sales, GRV, transfers, adjusted,
 * issued, produced and closing per product over a day, week or month — each
 * stock change on the shop's day it happened, through the app's own actions.
 */
class StockMovementReportTest extends TestCase
{
    use RefreshDatabase;

    private User $admin;
    private Branch $main;
    private Branch $north;
    private Warehouse $mainStore;
    private Product $soap;
    private Product $pack;

    protected function setUp(): void
    {
        parent::setUp();
        $this->seed(DatabaseSeeder::class);
        $this->admin = User::where('username', 'admin')->firstOrFail();
        $this->main = Branch::where('code', 'MAIN')->firstOrFail();
        $this->mainStore = Warehouse::where('branch_id', $this->main->id)->orderByDesc('is_default')->firstOrFail();
        $this->north = Branch::create(['name' => 'North', 'code' => 'NORTH', 'is_active' => true]);
        Warehouse::create(['name' => 'North Store', 'code' => 'NTH', 'branch_id' => $this->north->id, 'is_active' => true, 'is_default' => true]);
    }

    private function at(string $utc): void
    {
        $this->travelTo(Carbon::parse($utc, 'UTC'));
    }

    private function sell(float $quantity): array
    {
        return $this->actingAs($this->admin)->postJson('/api/sales', [
            'branch_id' => $this->main->id,
            'items' => [['product_id' => $this->soap->id, 'quantity' => $quantity, 'unit_price' => 2]],
            'payments' => [['method' => 'cash', 'amount' => 2 * $quantity]],
        ])->assertCreated()->json('data');
    }

    private function report(string $from, string $to, ?Branch $branch = null): array
    {
        $branch ??= $this->main;

        return $this->actingAs($this->admin)
            ->getJson("/api/reports/stock-movement?from={$from}&to={$to}&branch_id={$branch->id}")
            ->assertOk()->json('data');
    }

    private static function row(array $report, int $productId): array
    {
        $row = collect($report['rows'])->firstWhere('product_id', $productId);

        return $row ? array_intersect_key($row, array_flip(['opening', 'sales', 'grv', 'transfers', 'adjusted', 'issued', 'produced', 'closing'])) : [];
    }

    private function runTheWeek(): void
    {
        // Mon 1 Mar: a new product with 100 in stock.
        $this->at('2027-03-01 08:00');
        $soapId = $this->actingAs($this->admin)->postJson('/api/products', [
            'name' => 'Bath Soap', 'sku' => 'SOAP-1', 'cost_price' => 1, 'selling_price' => 2,
            'branch_id' => $this->main->id, 'track_stock' => true, 'initial_quantity' => 100,
        ])->assertCreated()->json('data.id');
        $this->soap = Product::findOrFail($soapId);
        $this->pack = Product::create([
            'name' => 'Soap Gift Pack', 'slug' => 'soap-gift-pack', 'sku' => 'PACK-1', 'branch_id' => $this->main->id,
            'cost_price' => 3, 'selling_price' => 6, 'is_active' => true, 'track_stock' => true,
        ]);

        // Tue 2 Mar: 10 and 5 sold, the 5 voided.
        $this->at('2027-03-02 08:00');
        $sale = $this->sell(10);
        $voided = $this->sell(5);
        $this->at('2027-03-02 09:00');
        $this->actingAs($this->admin)->patchJson("/api/sales/{$voided['id']}/cancel", ['reason' => 'test'])->assertOk();

        // Wed 3 Mar: 2 refunded back onto the shelf; 50 received from a supplier.
        $this->at('2027-03-03 08:00');
        $this->actingAs($this->admin)->postJson('/api/refunds', [
            'sale_id' => $sale['id'],
            'items' => [['sale_item_id' => $sale['items'][0]['id'], 'quantity' => 2]],
        ])->assertCreated();
        $this->at('2027-03-03 09:00');
        $supplier = Supplier::first() ?? Supplier::create(['name' => 'Soap Co']);
        $po = $this->actingAs($this->admin)->postJson('/api/purchase-orders', [
            'supplier_id' => $supplier->id, 'branch_id' => $this->main->id, 'warehouse_id' => $this->mainStore->id,
            'order_date' => '2027-03-03', 'items' => [['product_id' => $this->soap->id, 'quantity' => 50, 'unit_cost' => 1]],
        ])->assertCreated()->json('data');
        $this->actingAs($this->admin)->postJson("/api/purchase-orders/{$po['id']}/approve");
        $this->actingAs($this->admin)->postJson("/api/purchase-orders/{$po['id']}/receive", [
            'received_date' => '2027-03-03',
            'items' => [['purchase_order_item_id' => $po['items'][0]['id'], 'product_id' => $this->soap->id, 'quantity' => 50, 'unit_cost' => 1]],
        ])->assertCreated();

        // Thu 4 Mar: 3 written off; 8 soaps made into 4 gift packs.
        $this->at('2027-03-04 08:00');
        $this->actingAs($this->admin)->postJson('/api/inventory/adjust', [
            'warehouse_id' => $this->mainStore->id, 'type' => 'damage', 'reason' => 'Wet',
            'items' => [['product_id' => $this->soap->id, 'quantity' => 3]],
        ])->assertSuccessful();
        $this->at('2027-03-04 09:00');
        $this->actingAs($this->admin)->postJson('/api/production', [
            'warehouse_id' => $this->mainStore->id, 'product_id' => $this->pack->id, 'quantity' => 4,
            'ingredients' => [], 'products' => [['product_id' => $this->soap->id, 'quantity' => 8]],
        ])->assertCreated();

        // Fri 5 Mar: 20 sent to North, which receives them on Sat 6 Mar.
        $this->at('2027-03-05 08:00');
        $transfer = $this->actingAs($this->admin)->postJson('/api/stock-transfers', [
            'from_branch_id' => $this->main->id, 'to_branch_id' => $this->north->id,
            'items' => [['product_id' => $this->soap->id, 'quantity' => 20]],
        ])->assertCreated()->json('data');
        $this->actingAs($this->admin)->postJson("/api/stock-transfers/{$transfer['id']}/dispatch")->assertOk();
        $this->at('2027-03-06 08:00');
        $this->actingAs($this->admin)->postJson("/api/stock-transfers/{$transfer['id']}/receive")->assertOk();

        // Sun 7 Mar: a stocktake finds 110 soaps where 111 should be.
        $this->at('2027-03-07 08:00');
        $stocktake = $this->actingAs($this->admin)->postJson('/api/stocktakes', ['branch_id' => $this->main->id])->assertSuccessful()->json('data');
        $line = StocktakeItem::where('stocktake_id', $stocktake['id'])->where('product_id', $this->soap->id)->firstOrFail();
        $this->actingAs($this->admin)->putJson("/api/stocktakes/{$stocktake['id']}", ['items' => [['id' => $line->id, 'counted_qty' => 110]]])->assertOk();
        $this->actingAs($this->admin)->postJson("/api/stocktakes/{$stocktake['id']}/complete")->assertOk();

        // 00:30 on Mon 8 Mar in Harare (22:30 UTC on the 7th): 1 sold.
        $this->at('2027-03-07 22:30');
        $this->sell(1);
    }

    public function test_each_movement_lands_in_its_column_on_its_day(): void
    {
        $this->runTheWeek();

        $this->assertEquals(['opening' => 0, 'sales' => 0, 'grv' => 0, 'transfers' => 0, 'adjusted' => 100, 'issued' => 0, 'produced' => 0, 'closing' => 100],
            self::row($this->report('2027-03-01', '2027-03-01'), $this->soap->id));
        $this->assertEquals(['opening' => 100, 'sales' => 10, 'grv' => 0, 'transfers' => 0, 'adjusted' => 0, 'issued' => 0, 'produced' => 0, 'closing' => 90],
            self::row($this->report('2027-03-02', '2027-03-02'), $this->soap->id));
        $this->assertEquals(['opening' => 90, 'sales' => -2, 'grv' => 50, 'transfers' => 0, 'adjusted' => 0, 'issued' => 0, 'produced' => 0, 'closing' => 142],
            self::row($this->report('2027-03-03', '2027-03-03'), $this->soap->id));
        $this->assertEquals(['opening' => 142, 'sales' => 0, 'grv' => 0, 'transfers' => 0, 'adjusted' => -3, 'issued' => 8, 'produced' => 0, 'closing' => 131],
            self::row($this->report('2027-03-04', '2027-03-04'), $this->soap->id));
        $this->assertEquals(['opening' => 131, 'sales' => 0, 'grv' => 0, 'transfers' => -20, 'adjusted' => 0, 'issued' => 0, 'produced' => 0, 'closing' => 111],
            self::row($this->report('2027-03-05', '2027-03-05'), $this->soap->id));
        $this->assertEquals(['opening' => 111, 'sales' => 0, 'grv' => 0, 'transfers' => 0, 'adjusted' => -1, 'issued' => 0, 'produced' => 0, 'closing' => 110],
            self::row($this->report('2027-03-07', '2027-03-07'), $this->soap->id));
        $this->assertEquals(['opening' => 110, 'sales' => 1, 'grv' => 0, 'transfers' => 0, 'adjusted' => 0, 'issued' => 0, 'produced' => 0, 'closing' => 109],
            self::row($this->report('2027-03-08', '2027-03-08'), $this->soap->id));

        // The week (Mon–Sun) and the month, and the gift packs made.
        $this->assertEquals(['opening' => 0, 'sales' => 8, 'grv' => 50, 'transfers' => -20, 'adjusted' => 96, 'issued' => 8, 'produced' => 0, 'closing' => 110],
            self::row($this->report('2027-03-01', '2027-03-07'), $this->soap->id));
        $month = $this->report('2027-03-01', '2027-03-31');
        $this->assertEquals(109, self::row($month, $this->soap->id)['closing']);
        $this->assertEquals(109, (float) Stock::where('product_id', $this->soap->id)->sum('quantity'));
        $this->assertEquals(['opening' => 0, 'sales' => 0, 'grv' => 0, 'transfers' => 0, 'adjusted' => 0, 'issued' => 0, 'produced' => 4, 'closing' => 4],
            self::row($month, $this->pack->id));
        $this->assertTrue($month['has_produced']);

        // North's own copy of the soap arrived on the Saturday.
        $northSoap = Product::where('branch_id', $this->north->id)->where('name', 'Bath Soap')->firstOrFail();
        $this->assertEquals(['opening' => 0, 'sales' => 0, 'grv' => 0, 'transfers' => 20, 'adjusted' => 0, 'issued' => 0, 'produced' => 0, 'closing' => 20],
            self::row($this->report('2027-03-06', '2027-03-06', $this->north), $northSoap->id));
    }

    public function test_a_stocktake_from_before_stocktakes_were_recorded_counts_from_its_counts(): void
    {
        $this->at('2027-04-01 08:00');
        $product = Product::create([
            'name' => 'Candle', 'slug' => 'candle', 'sku' => 'CNDL', 'branch_id' => $this->main->id,
            'cost_price' => 1, 'selling_price' => 2, 'is_active' => true, 'track_stock' => true,
        ]);
        $stock = Stock::create(['product_id' => $product->id, 'warehouse_id' => $this->mainStore->id, 'quantity' => 7]);
        // Counted 7 where 10 were expected, and completed the old way: no completed_at, no adjustment.
        $stocktake = Stocktake::create(['branch_id' => $this->main->id, 'user_id' => $this->admin->id, 'reference' => 'STK-OLD1', 'status' => 'completed']);
        StocktakeItem::create(['stocktake_id' => $stocktake->id, 'product_id' => $product->id, 'stock_id' => $stock->id, 'expected_qty' => 10, 'counted_qty' => 7, 'variance' => -3]);

        $this->at('2027-04-02 08:00');
        $this->assertEquals(['opening' => 10, 'sales' => 0, 'grv' => 0, 'transfers' => 0, 'adjusted' => -3, 'issued' => 0, 'produced' => 0, 'closing' => 7],
            self::row($this->report('2027-04-01', '2027-04-01'), $product->id));
    }

    public function test_a_backwards_or_too_long_range_is_refused(): void
    {
        $this->actingAs($this->admin)->getJson('/api/reports/stock-movement?from=2027-03-09&to=2027-03-01')->assertStatus(422);
        $this->actingAs($this->admin)->getJson('/api/reports/stock-movement?from=2025-01-01&to=2027-03-01')->assertStatus(422);
    }
}
