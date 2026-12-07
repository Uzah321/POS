<?php

namespace Tests\Feature;

use App\Models\Branch;
use App\Models\Product;
use App\Models\Stock;
use App\Models\User;
use App\Models\Warehouse;
use Database\Seeders\DatabaseSeeder;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Carbon;
use Tests\TestCase;

/**
 * The dashboard's Sales Trend over a chosen range, by day, week or month:
 * the shop's own days (Harare), less refunds, empty periods included.
 */
class SalesTrendTest extends TestCase
{
    use RefreshDatabase;

    private User $admin;
    private Branch $branch;
    private Product $soap;

    protected function setUp(): void
    {
        parent::setUp();
        $this->seed(DatabaseSeeder::class);
        $this->admin = User::where('username', 'admin')->firstOrFail();
        $this->branch = Branch::where('code', 'MAIN')->firstOrFail();

        $this->soap = Product::create([
            'name' => 'Bath Soap', 'slug' => 'bath-soap', 'sku' => 'SOAP', 'branch_id' => $this->branch->id,
            'cost_price' => 1, 'selling_price' => 2, 'is_active' => true, 'is_taxable' => false, 'track_stock' => true,
        ]);
        $warehouse = Warehouse::where('branch_id', $this->branch->id)->firstOrFail();
        Stock::create(['product_id' => $this->soap->id, 'warehouse_id' => $warehouse->id, 'quantity' => 50]);

        // Well clear of the demo sales, which are around the day the seed ran.
        $this->sellAt('2027-03-05 21:00', 1);   // Fri 5 Mar, 23:00 in Harare
        $this->sellAt('2027-03-06 23:30', 1);   // Sun 7 Mar, 01:30 in Harare — not the 6th
        $sale = $this->sellAt('2027-03-07 10:00', 2);
        $this->actingAs($this->admin)->postJson('/api/refunds', [
            'sale_id' => $sale['id'],
            'items' => [['sale_item_id' => $sale['items'][0]['id'], 'quantity' => 1]],
        ])->assertCreated();                    // $2 back on Sun 7 Mar
        $this->sellAt('2027-03-08 08:00', 3);   // Mon 8 Mar
    }

    private function sellAt(string $utc, int $quantity): array
    {
        $this->travelTo(Carbon::parse($utc, 'UTC'));

        return $this->actingAs($this->admin)->postJson('/api/sales', [
            'branch_id' => $this->branch->id,
            'items' => [['product_id' => $this->soap->id, 'quantity' => $quantity, 'unit_price' => 2]],
            'payments' => [['method' => 'cash', 'amount' => 2 * $quantity]],
        ])->assertCreated()->json('data');
    }

    private function trend(string $from, string $to, string $group): array
    {
        return $this->actingAs($this->admin)
            ->getJson("/api/reports/sales-trend?from={$from}&to={$to}&group={$group}")
            ->assertOk()->json('data.points');
    }

    private static function pick(array $points): array
    {
        return array_map(fn ($p) => [$p['date'], $p['end'], $p['revenue'], $p['transactions']], $points);
    }

    public function test_by_day_on_the_shops_days_less_refunds_with_empty_days(): void
    {
        $this->assertEquals([
            ['2027-03-04', '2027-03-04', 0, 0],
            ['2027-03-05', '2027-03-05', 2, 1],
            ['2027-03-06', '2027-03-06', 0, 0],
            ['2027-03-07', '2027-03-07', 4, 2],
            ['2027-03-08', '2027-03-08', 6, 1],
            ['2027-03-09', '2027-03-09', 0, 0],
        ], self::pick($this->trend('2027-03-04', '2027-03-09', 'day')));
    }

    public function test_by_week_monday_to_sunday_cut_to_the_range(): void
    {
        $this->assertEquals([
            ['2027-03-03', '2027-03-07', 6, 3],
            ['2027-03-08', '2027-03-09', 6, 1],
        ], self::pick($this->trend('2027-03-03', '2027-03-09', 'week')));
    }

    public function test_by_month(): void
    {
        $this->assertEquals([
            ['2027-02-20', '2027-02-28', 0, 0],
            ['2027-03-01', '2027-03-09', 12, 4],
        ], self::pick($this->trend('2027-02-20', '2027-03-09', 'month')));
    }

    public function test_a_backwards_or_too_long_range_is_refused(): void
    {
        $this->actingAs($this->admin)->getJson('/api/reports/sales-trend?from=2027-03-09&to=2027-03-01')->assertStatus(422);
        $this->actingAs($this->admin)->getJson('/api/reports/sales-trend?from=2020-01-01&to=2027-03-01')->assertStatus(422);
    }
}
