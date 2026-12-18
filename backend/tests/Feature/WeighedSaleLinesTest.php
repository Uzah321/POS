<?php

namespace Tests\Feature;

use App\Models\Branch;
use App\Models\Product;
use App\Models\SaleItem;
use App\Models\User;
use App\Models\Warehouse;
use App\Support\ShopTime;
use Database\Seeders\DatabaseSeeder;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Tests\TestCase;

/**
 * A butchery customer buys 2 kg chicken, 1 kg commercial blade and 2 kg super
 * blade. Each sale line keeps its own kg, and Sales History and Day End total
 * each product on its own — "how many kg of commercial blade went today" —
 * instead of only the sale's 5 kg of mixed meat.
 */
class WeighedSaleLinesTest extends TestCase
{
    use RefreshDatabase;

    private User $admin;
    private Branch $branch;
    private Product $chicken;
    private Product $comBlade;
    private Product $superBlade;
    private Product $eggs;

    protected function setUp(): void
    {
        parent::setUp();
        $this->seed(DatabaseSeeder::class);
        $this->admin = User::where('username', 'admin')->firstOrFail();
        $this->branch = Branch::where('code', 'MAIN')->firstOrFail();
        Warehouse::firstOrCreate(['branch_id' => $this->branch->id], ['name' => 'Main WH', 'code' => 'WH-MAIN', 'is_default' => true, 'is_active' => true]);

        $product = fn (string $name, float $price, bool $weighed) => Product::create([
            'name' => $name, 'slug' => \Illuminate\Support\Str::slug($name), 'branch_id' => $this->branch->id,
            'sold_by_weight' => $weighed, 'cost_price' => 0, 'selling_price' => $price, 'is_active' => true, 'track_stock' => false,
        ]);
        // Like the shop's own list: chicken is sold by the kg but isn't ticked Sold by weight.
        $this->chicken = $product('CHICKEN PORTIONS', 3.30, false);
        $this->comBlade = $product('COMMERCIAL BLADE', 5.50, true);
        $this->superBlade = $product('SUPER BLADE', 6.20, true);
        $this->eggs = $product('EGGS - TRAY', 4.00, false);
    }

    /** @param array<int, array{0: Product, 1: float, 2?: array}> $lines */
    private function sell(array $lines): array
    {
        return $this->actingAs($this->admin, 'sanctum')->postJson('/api/sales', [
            'branch_id' => $this->branch->id,
            'items' => array_map(fn ($l) => ['product_id' => $l[0]->id, 'quantity' => $l[1], 'unit_price' => (float) $l[0]->selling_price] + ($l[2] ?? []), $lines),
            'payments' => [['method' => 'cash', 'amount' => 100]],
        ])->assertCreated()->json('data');
    }

    private function weighedFlags(array $sale): array
    {
        return SaleItem::where('sale_id', $sale['id'])->orderBy('id')->pluck('sold_by_weight')->all();
    }

    public function test_each_line_records_whether_it_was_weighed(): void
    {
        // The till says so for a scale label's line, even of a product not ticked Sold by weight.
        $sale = $this->sell([[$this->chicken, 2.0, ['sold_by_weight' => true]], [$this->comBlade, 1.0], [$this->superBlade, 2.0], [$this->eggs, 3]]);
        $this->assertSame([true, true, true, false], $this->weighedFlags($sale));

        // An older till sends no flag: a weight no piece count could be is still kg; a whole count is pieces.
        $older = $this->sell([[$this->chicken, 1.514], [$this->eggs, 1], [$this->comBlade, 2.0]]);
        $this->assertSame([true, false, true], $this->weighedFlags($older));
    }

    public function test_lines_sold_before_the_update_are_marked_from_what_they_show(): void
    {
        // A weight no count could be, a count of eggs, a product ticked Sold by weight, a scale label's line.
        $sale = $this->sell([[$this->chicken, 1.514], [$this->eggs, 2], [$this->comBlade, 1.0], [$this->chicken, 1.0, ['label_price' => 3.30]]]);

        $migration = require database_path('migrations/2026_12_18_000001_add_sold_by_weight_to_sale_items_table.php');
        $migration->down();
        $migration->up();

        $this->assertSame([true, false, true, true], $this->weighedFlags($sale));
    }

    public function test_sales_history_totals_each_product_on_its_own(): void
    {
        $this->sell([[$this->chicken, 2.0, ['sold_by_weight' => true]], [$this->comBlade, 1.0], [$this->superBlade, 2.0], [$this->eggs, 2]]);
        $this->sell([[$this->comBlade, 0.75]]);

        $json = $this->actingAs($this->admin)->getJson("/api/sales?per_page=50&since_day_end=1&branch_id={$this->branch->id}")->assertOk()->json();
        $products = collect($json['summary']['products'])->keyBy('name');

        $this->assertEquals(1.75, $products['COMMERCIAL BLADE']['kg']);
        $this->assertEquals(0, $products['COMMERCIAL BLADE']['pieces']);
        $this->assertSame(2, $products['COMMERCIAL BLADE']['sales']);
        $this->assertEquals(2, $products['CHICKEN PORTIONS']['kg']);
        $this->assertEquals(2, $products['SUPER BLADE']['kg']);
        $this->assertEquals(2, $products['EGGS - TRAY']['pieces']);
        $this->assertEquals(0, $products['EGGS - TRAY']['kg']);

        // Each line on the list says whether its quantity is kg.
        $lines = collect($json['data']['data'])->flatMap(fn ($s) => $s['items'])->keyBy(fn ($i) => $i['product']['name'].' '.$i['quantity']);
        $this->assertTrue($lines['COMMERCIAL BLADE 1.000']['sold_by_weight']);
        $this->assertFalse($lines['EGGS - TRAY 2.000']['sold_by_weight']);
    }

    public function test_a_reference_search_lists_no_products(): void
    {
        $sale = $this->sell([[$this->comBlade, 1.0]]);

        $json = $this->actingAs($this->admin)->getJson("/api/sales?per_page=50&branch_id={$this->branch->id}&search={$sale['reference']}")->assertOk()->json();
        $this->assertCount(1, $json['data']['data']);
        $this->assertArrayNotHasKey('products', $json['summary']);
    }

    public function test_day_end_lists_the_kg_of_each_product(): void
    {
        $this->sell([[$this->chicken, 2.0, ['sold_by_weight' => true]], [$this->comBlade, 1.0], [$this->superBlade, 2.0], [$this->eggs, 2]]);
        $this->sell([[$this->comBlade, 0.75]]);

        $today = ShopTime::today();
        $items = collect($this->actingAs($this->admin)->getJson("/api/end-of-day/summary?date={$today}&branch_id={$this->branch->id}")
            ->assertOk()->json('data.items'))->keyBy('name');

        $this->assertEquals(1.75, $items['COMMERCIAL BLADE']['kg']);
        $this->assertEquals(2, $items['SUPER BLADE']['kg']);
        $this->assertEquals(2, $items['CHICKEN PORTIONS']['kg']);
        $this->assertEquals(2, $items['EGGS - TRAY']['pieces']);
        $this->assertEquals(0, $items['EGGS - TRAY']['kg']);
    }
}
