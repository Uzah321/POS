<?php

namespace Tests\Feature;

use App\Models\Branch;
use App\Models\Ingredient;
use App\Models\IngredientStock;
use App\Models\IngredientUsage;
use App\Models\Product;
use App\Models\Setting;
use App\Models\Stock;
use App\Models\StockAdjustment;
use App\Models\StocktakeItem;
use App\Models\User;
use App\Models\Warehouse;
use Database\Seeders\DatabaseSeeder;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Carbon;
use Illuminate\Support\Facades\DB;
use Tests\TestCase;

/**
 * The Cleaning Materials, Kitchen Ingredients and Production reports, and
 * what feeds them: products marked Not for sale, Issue Stock, deliveries,
 * and what sales and stocktakes do to ingredients.
 */
class StockReportsTest extends TestCase
{
    use RefreshDatabase;

    private User $admin;
    private Branch $branch;
    private Warehouse $store;

    protected function setUp(): void
    {
        parent::setUp();
        $this->seed(DatabaseSeeder::class);
        $this->admin = User::where('username', 'admin')->firstOrFail();
        $this->branch = Branch::where('code', 'MAIN')->firstOrFail();
        $this->store = Warehouse::defaultForBranch($this->branch->id);
        // Recording began long before the days these tests trade on.
        Setting::set('ingredient_usage_since', '2027-01-01 00:00:00', 'system');
    }

    private function at(string $utc): void
    {
        $this->travelTo(Carbon::parse($utc, 'UTC'));
    }

    private function api(string $method, string $uri, array $data = [])
    {
        return $this->actingAs($this->admin)->json($method, "/api{$uri}", $data);
    }

    private function product(string $name, array $attrs = [], float $stock = 0): Product
    {
        $product = Product::create([
            'name' => $name, 'slug' => str($name)->slug(), 'sku' => strtoupper(substr(md5($name), 0, 8)), 'branch_id' => $this->branch->id,
            'cost_price' => 1, 'selling_price' => 2, 'is_active' => true, 'track_stock' => true, ...$attrs,
        ]);
        if ($stock) {
            Stock::create(['product_id' => $product->id, 'warehouse_id' => $this->store->id, 'quantity' => $stock]);
        }

        return $product;
    }

    private function ingredient(string $name, float $stock, float $cost = 1): Ingredient
    {
        return Ingredient::findOrFail($this->api('POST', '/ingredients', [
            'name' => $name, 'cost_price' => $cost, 'initial_quantity' => $stock,
        ])->assertCreated()->json('data.id'));
    }

    private function report(string $which, string $from, string $to, string $more = ''): array
    {
        return $this->api('GET', "/reports/{$which}?from={$from}&to={$to}&branch_id={$this->branch->id}{$more}")->assertOk()->json('data');
    }

    private static function ingredientRow(array $report, Ingredient $ingredient): array
    {
        $row = collect($report['rows'])->firstWhere('ingredient_id', $ingredient->id) ?? [];

        return array_intersect_key($row, array_flip(['opening', 'received', 'sales', 'production', 'wastage', 'issued', 'adjusted', 'closing']));
    }

    /** A pizza: 0.25 kg of cheese, made when ordered. */
    private function pizzaOf(Ingredient $cheese): Product
    {
        $pizza = $this->product('Pizza', ['made_to_order' => true]);
        $pizza->ingredients()->create(['ingredient_id' => $cheese->id, 'quantity' => 0.25]);

        return $pizza;
    }

    private function sell(Product $product, float $quantity): array
    {
        return $this->api('POST', '/sales', [
            'branch_id' => $this->branch->id,
            'items' => [['product_id' => $product->id, 'quantity' => $quantity, 'unit_price' => 2]],
            'payments' => [['method' => 'cash', 'amount' => 2 * $quantity]],
        ])->assertCreated()->json('data');
    }

    public function test_kitchen_ingredients_puts_each_movement_in_its_column(): void
    {
        $this->at('2027-03-01 08:00');
        $cheese = $this->ingredient('Cheese', 10);
        $pizza = $this->pizzaOf($cheese);
        $this->at('2027-03-02 08:00');
        // Sold 8 (2 kg); 4 more voided; 2 of the 8 refunded (0.5 kg back).
        $sale = $this->sell($pizza, 8);
        $voided = $this->sell($pizza, 4);
        $this->api('PATCH', "/sales/{$voided['id']}/cancel", ['reason' => 'test'])->assertOk();
        $this->api('POST', '/refunds', ['sale_id' => $sale['id'], 'items' => [['sale_item_id' => $sale['items'][0]['id'], 'quantity' => 2]]])->assertCreated();
        // 5 delivered, 1 corrected on, 0.75 thrown away.
        $this->api('POST', "/ingredients/{$cheese->id}/add-stock", ['warehouse_id' => $this->store->id, 'quantity' => 5, 'delivery' => true])->assertOk();
        $this->api('POST', "/ingredients/{$cheese->id}/add-stock", ['warehouse_id' => $this->store->id, 'quantity' => 1, 'delivery' => false])->assertOk();
        $this->api('POST', "/ingredients/{$cheese->id}/subtract-stock", ['warehouse_id' => $this->store->id, 'quantity' => 0.75, 'reason' => 'Spoiled'])->assertOk();
        // 3 used making cheese rolls, 2 issued to the kitchen.
        $roll = $this->product('Cheese Roll');
        $this->api('POST', '/production', ['warehouse_id' => $this->store->id, 'product_id' => $roll->id, 'quantity' => 30,
            'ingredients' => [['ingredient_id' => $cheese->id, 'quantity' => 3]]])->assertCreated();
        $this->api('POST', '/inventory/issue', ['warehouse_id' => $this->store->id, 'issued_to' => 'Kitchen',
            'items' => [['ingredient_id' => $cheese->id, 'quantity' => 2]]])->assertCreated();

        // The next day a count finds 8.5 where 8.75 should be.
        $this->at('2027-03-03 08:00');
        $stocktake = $this->api('POST', '/stocktakes', ['branch_id' => $this->branch->id])->assertSuccessful()->json('data');
        $line = StocktakeItem::where('stocktake_id', $stocktake['id'])->where('ingredient_id', $cheese->id)->firstOrFail();
        $this->assertEquals(8.75, (float) $line->expected_qty);
        $this->api('PUT', "/stocktakes/{$stocktake['id']}", ['items' => [['id' => $line->id, 'counted_qty' => 8.5]]])->assertOk();
        $this->api('POST', "/stocktakes/{$stocktake['id']}/complete")->assertOk();

        $this->assertEquals(['opening' => 0, 'received' => 0, 'sales' => 0, 'production' => 0, 'wastage' => 0, 'issued' => 0, 'adjusted' => 10, 'closing' => 10],
            self::ingredientRow($this->report('ingredient-movement', '2027-03-01', '2027-03-01'), $cheese));
        $day = $this->report('ingredient-movement', '2027-03-02', '2027-03-02');
        $this->assertEquals(['opening' => 10, 'received' => 5, 'sales' => 1.5, 'production' => 3, 'wastage' => 0.75, 'issued' => 2, 'adjusted' => 1, 'closing' => 8.75],
            self::ingredientRow($day, $cheese));
        $this->assertTrue($day['has_issued']);
        $this->assertNull($day['estimated_before']);
        $this->assertEquals(['opening' => 8.75, 'received' => 0, 'sales' => 0, 'production' => 0, 'wastage' => 0, 'issued' => 0, 'adjusted' => -0.25, 'closing' => 8.5],
            self::ingredientRow($this->report('ingredient-movement', '2027-03-03', '2027-03-03'), $cheese));
        $this->assertEquals(8.5, (float) IngredientStock::where('ingredient_id', $cheese->id)->value('quantity'));
        // On its Stock History too.
        $this->assertStringContainsString('Stocktake', $cheese->stockAdjustments()->latest('id')->first()->reason);
        // Another branch's warehouse has none of it.
        $north = Branch::create(['name' => 'North', 'code' => 'NORTH', 'is_active' => true]);
        Warehouse::create(['name' => 'North Store', 'code' => 'NTH', 'branch_id' => $north->id, 'is_active' => true, 'is_default' => true]);
        $this->assertSame([], $this->api('GET', "/reports/ingredient-movement?from=2027-03-01&to=2027-03-31&branch_id={$north->id}")->json('data.rows'));
    }

    public function test_sales_from_before_recording_began_are_estimated_from_the_recipes(): void
    {
        $this->at('2027-03-01 08:00');
        $cheese = $this->ingredient('Cheese', 10);
        $pizza = $this->pizzaOf($cheese);
        $this->at('2027-03-02 08:00');
        $this->sell($pizza, 8);
        $voided = $this->sell($pizza, 4);
        $this->api('PATCH', "/sales/{$voided['id']}/cancel", ['reason' => 'test'])->assertOk();
        // As if this system had only started recording usage on the 3rd.
        IngredientUsage::query()->delete();
        Setting::set('ingredient_usage_since', '2027-03-03 00:00:00', 'system');
        $this->at('2027-03-04 08:00');
        $this->sell($pizza, 2);

        $old = $this->report('ingredient-movement', '2027-03-02', '2027-03-02');
        $this->assertEquals(['opening' => 10, 'received' => 0, 'sales' => 2, 'production' => 0, 'wastage' => 0, 'issued' => 0, 'adjusted' => 0, 'closing' => 8],
            self::ingredientRow($old, $cheese));
        $this->assertSame('2027-03-03', $old['estimated_before']);
        $new = $this->report('ingredient-movement', '2027-03-04', '2027-03-04');
        $this->assertEquals(['opening' => 8, 'received' => 0, 'sales' => 0.5, 'production' => 0, 'wastage' => 0, 'issued' => 0, 'adjusted' => 0, 'closing' => 7.5],
            self::ingredientRow($new, $cheese));
        $this->assertNull($new['estimated_before']);
    }

    public function test_a_not_for_sale_product_never_reaches_a_till(): void
    {
        $id = $this->api('POST', '/products', ['name' => 'Mop', 'branch_id' => $this->branch->id, 'cost_price' => 3, 'selling_price' => 0, 'not_for_sale' => true])
            ->assertCreated()->json('data.id');
        // A product for sale still needs a price.
        $this->api('POST', '/products', ['name' => 'Bucket', 'branch_id' => $this->branch->id, 'cost_price' => 3, 'selling_price' => 0])->assertStatus(422);
        $this->api('PUT', "/products/{$id}", ['name' => 'Floor Mop', 'selling_price' => 0])->assertOk();
        $this->api('PUT', "/products/{$id}", ['not_for_sale' => false, 'selling_price' => 0])->assertStatus(422);
        $this->assertTrue(Product::findOrFail($id)->not_for_sale);

        $names = fn (string $query) => collect($this->api('GET', "/products?{$query}&per_page=500&branch_id={$this->branch->id}")->json('data.data'))->pluck('name');
        $this->assertNotContains('Floor Mop', $names('is_active=1'));
        $this->assertContains('Floor Mop', $names('is_active=1&include_not_for_sale=1'));
        $this->assertContains('Floor Mop', $names('search=mop'));
        $this->assertNotContains('Floor Mop', collect($this->api('GET', "/products/search?q=mop&branch_id={$this->branch->id}")->json('data'))->pluck('name'));

        // Nor the value of the stock there is to sell.
        Stock::create(['product_id' => $id, 'warehouse_id' => $this->store->id, 'quantity' => 4]);
        $this->assertEquals(0, $this->api('GET', "/reports/stock-valuation?branch_id={$this->branch->id}")->json('data.cost_value'));
    }

    public function test_issuing_stock_and_the_cleaning_materials_report(): void
    {
        $this->at('2027-03-01 08:00');
        $bleach = $this->product('Bleach', ['not_for_sale' => true, 'selling_price' => 0], 20);
        $mop = $this->product('Mop', ['not_for_sale' => true, 'selling_price' => 0], 5);
        $soap = $this->product('Soap', [], 50);
        $flour = $this->ingredient('Flour', 4);

        // Asking for more than there is takes nothing at all.
        $this->at('2027-03-02 08:00');
        $this->api('POST', '/inventory/issue', ['warehouse_id' => $this->store->id, 'issued_to' => 'Cleaner', 'items' => [
            ['product_id' => $mop->id, 'quantity' => 1], ['product_id' => $bleach->id, 'quantity' => 21],
        ]])->assertStatus(422)->assertJsonFragment(['message' => 'Not enough at ' . $this->store->name . ': Bleach (20 in stock, 21 asked for).']);
        $this->assertEquals(5, (float) Stock::where('product_id', $mop->id)->value('quantity'));
        $this->assertSame(0, StockAdjustment::count());

        $reference = $this->api('POST', '/inventory/issue', ['warehouse_id' => $this->store->id, 'issued_to' => ' Cleaner ', 'reason' => 'Weekly clean', 'items' => [
            ['product_id' => $bleach->id, 'quantity' => 3.5], ['product_id' => $mop->id, 'quantity' => 1],
            ['product_id' => $soap->id, 'quantity' => 2], ['ingredient_id' => $flour->id, 'quantity' => 1],
        ]])->assertCreated()->json('data.reference');
        $this->assertStringStartsWith('ISS-', $reference);

        $row = fn (array $report, string $name) => collect($report['rows'])->firstWhere('description', $name);
        $internal = $this->report('stock-movement', '2027-03-02', '2027-03-02', '&items=internal');
        $this->assertEqualsCanonicalizing(['Bleach', 'Mop'], array_column($internal['rows'], 'description'));
        $this->assertEquals([20, 3.5, 16.5], [$row($internal, 'Bleach')['opening'], $row($internal, 'Bleach')['issued'], $row($internal, 'Bleach')['closing']]);
        // The whole stock's report shows them too, with the soap.
        $this->assertEquals(2, $row($this->report('stock-movement', '2027-03-02', '2027-03-02'), 'Soap')['issued']);

        $took = fn (string $items) => array_column($this->report('stock-issues', '2027-03-01', '2027-03-07', "&items={$items}")['rows'], 'description');
        $this->assertEqualsCanonicalizing(['Bleach', 'Mop'], $took('internal'));
        $this->assertEqualsCanonicalizing(['Bleach', 'Mop', 'Soap'], $took('products'));
        $this->assertSame(['Flour'], $took('ingredients'));
        $line = collect($this->report('stock-issues', '2027-03-01', '2027-03-07')['rows'])->firstWhere('description', 'Bleach');
        $this->assertEquals([$reference, 3.5, 'Cleaner', 'Weekly clean', $this->admin->name, '2027-03-02', '10:00'],
            [$line['reference'], $line['quantity'], $line['issued_to'], $line['reason'], $line['issued_by'], $line['date'], $line['time']]);

        // "Cleaner" is offered the next time.
        $this->assertContains('Cleaner', $this->api('GET', '/inventory/issue-options')->assertOk()->json('data.issued_to'));
    }

    public function test_only_someone_who_manages_stock_can_issue_it(): void
    {
        $mop = $this->product('Mop', ['not_for_sale' => true], 5);
        $issue = ['warehouse_id' => $this->store->id, 'issued_to' => 'Me', 'items' => [['product_id' => $mop->id, 'quantity' => 1]]];
        $cashier = tap(User::factory()->create(['branch_id' => $this->branch->id]))->assignRole('cashier');
        $this->actingAs($cashier)->postJson('/api/inventory/issue', $issue)->assertStatus(403);

        // A storekeeper can, but only from their own branch's store.
        $keeper = tap(User::factory()->create(['branch_id' => $this->branch->id]))->assignRole('storekeeper');
        $this->actingAs($keeper)->postJson('/api/inventory/issue', $issue)->assertCreated();
        $north = Branch::create(['name' => 'North', 'code' => 'NORTH', 'is_active' => true]);
        $keeper->update(['branch_id' => $north->id]);
        $this->actingAs($keeper->fresh())->postJson('/api/inventory/issue', $issue)->assertStatus(403);
    }

    public function test_stock_added_as_a_delivery_is_grv_and_any_other_is_adjusted(): void
    {
        $this->at('2027-03-01 08:00');
        $soap = $this->product('Soap', [], 10);
        $this->at('2027-03-02 08:00');
        $add = fn (array $more) => $this->api('POST', '/inventory/adjust', ['warehouse_id' => $this->store->id, 'type' => 'in',
            'items' => [['product_id' => $soap->id, 'quantity' => 5]], ...$more])->assertCreated();
        $add(['delivery' => true]);
        $add(['delivery' => false]);
        $add([]);
        $this->api('POST', '/inventory/import', ['warehouse_id' => $this->store->id, 'mode' => 'add',
            'rows' => [['name' => 'Soap', 'sku' => $soap->sku, 'quantity' => 7]]])->assertOk();

        $row = collect($this->report('stock-movement', '2027-03-02', '2027-03-02')['rows'])->firstWhere('description', 'Soap');
        $this->assertEquals([10, 12, 10, 32], [$row['opening'], $row['grv'], $row['adjusted'], $row['closing']]);
    }

    public function test_the_production_report_puts_a_run_back_together(): void
    {
        $this->at('2027-03-02 08:15');
        $flour = $this->ingredient('Flour', 10, 1.2);
        $bag = $this->product('Paper Bag', ['cost_price' => 0.005, 'not_for_sale' => true], 500);
        $roll = $this->product('Bread Roll');
        $case = $this->product('Case of Coke', ['cost_price' => 12], 4);
        $coke = $this->product('Coke');
        $run = fn (array $data) => $this->api('POST', '/production', ['warehouse_id' => $this->store->id, 'ingredients' => [], ...$data])->assertCreated()->json('data');
        $baked = $run(['product_id' => $roll->id, 'quantity' => 60, 'ingredients' => [['ingredient_id' => $flour->id, 'quantity' => 4]],
            'products' => [['product_id' => $bag->id, 'quantity' => 60]], 'notes' => 'Morning batch']);
        // 23:30 UTC is already the 3rd in Harare.
        $this->at('2027-03-02 23:30');
        $run(['product_id' => $coke->id, 'quantity' => 24, 'products' => [['product_id' => $case->id, 'quantity' => 1]], 'notes' => 'Case break — 1 case(s) of Case of Coke']);

        $day = $this->report('production', '2027-03-02', '2027-03-02')['rows'];
        $this->assertCount(1, $day);
        $row = $day[0];
        $this->assertEquals([$baked['reference'], '2027-03-02', '10:15', 'Bread Roll', 60, false, $this->admin->name, 'Morning batch'],
            [$row['reference'], $row['date'], $row['time'], $row['product'], $row['quantity'], $row['case_break'], $row['made_by'], $row['notes']]);
        $this->assertEquals([['Flour', 4], ['Paper Bag', 60]], array_map(fn ($u) => [$u['name'], $u['quantity']], $row['used']));
        // 4 kg at $1.20 and 60 bags at $0.005: $5.10, or 8.5c a roll (kept as 0.09 before).
        $this->assertEqualsWithDelta(5.10, $row['total_cost'], 0.001);
        $this->assertEqualsWithDelta(0.085, $row['unit_cost'], 0.00001);

        $week = $this->report('production', '2027-03-01', '2027-03-07')['rows'];
        $this->assertSame(['Coke', 'Bread Roll'], array_column($week, 'product'));
        $this->assertTrue($week[0]['case_break']);
        $this->assertSame('2027-03-03', $week[0]['date']);
    }

    public function test_the_migration_restores_the_exact_cost_of_earlier_runs(): void
    {
        $flour = $this->ingredient('Flour', 10, 1);
        $roll = $this->product('Bread Roll');
        $this->api('POST', '/production', ['warehouse_id' => $this->store->id, 'product_id' => $roll->id, 'quantity' => 48,
            'ingredients' => [['ingredient_id' => $flour->id, 'quantity' => 4]]])->assertCreated();
        DB::table('stock_adjustment_items')->update(['cost_price' => 0.08]);

        $migration = require database_path('migrations/2026_12_11_000001_record_ingredient_use_and_stock_issues.php');
        (fn () => $this->restoreProductionCosts())->call($migration);
        $this->assertEqualsWithDelta(0.083333, (float) DB::table('stock_adjustment_items')->value('cost_price'), 0.000001);
    }
}
