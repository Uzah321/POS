<?php

namespace Tests\Feature;

use App\Models\Branch;
use App\Models\Ingredient;
use App\Models\IngredientStock;
use App\Models\IngredientStockAdjustment;
use App\Models\Product;
use App\Models\Setting;
use App\Models\Stock;
use App\Models\StockAdjustment;
use App\Models\User;
use App\Models\Warehouse;
use Database\Seeders\DatabaseSeeder;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Tests\TestCase;

/**
 * Production runs: a batch of a finished product made from ingredients (and
 * raw materials kept as products) — checked, taken off stock and added as
 * finished goods in one go, under one reference.
 */
class ProductionRunTest extends TestCase
{
    use RefreshDatabase;

    private User $admin;
    private Branch $branch;
    private Warehouse $warehouse;
    private Ingredient $flour;
    private Ingredient $yeast;
    private Product $bread;

    protected function setUp(): void
    {
        parent::setUp();
        $this->seed(DatabaseSeeder::class);
        $this->admin = User::where('username', 'admin')->firstOrFail();
        $this->branch = Branch::where('code', 'MAIN')->firstOrFail();
        $this->warehouse = Warehouse::defaultForBranch($this->branch->id);

        // 10 kg flour at $1.20/kg, 0.5 kg yeast at $8/kg.
        $this->flour = $this->ingredient('Flour', 1.2, 10);
        $this->yeast = $this->ingredient('Yeast', 8, 0.5);

        // A loaf: 0.5 kg flour and 0.01 kg yeast; kept in stock, not Made on Order.
        $id = $this->actingAs($this->admin)->postJson('/api/products', [
            'name' => 'White Bread', 'sku' => 'BREAD-1', 'branch_id' => $this->branch->id,
            'cost_price' => 0, 'selling_price' => 2, 'track_stock' => true,
        ])->assertCreated()->json('data.id');
        $this->actingAs($this->admin)->putJson("/api/products/{$id}/ingredients", ['ingredients' => [
            ['ingredient_id' => $this->flour->id, 'quantity' => 0.5],
            ['ingredient_id' => $this->yeast->id, 'quantity' => 0.01],
        ]])->assertOk();
        $this->bread = Product::findOrFail($id);
    }

    private function ingredient(string $name, float $cost, float $opening): Ingredient
    {
        $id = $this->actingAs($this->admin)->postJson('/api/ingredients', [
            'name' => $name, 'cost_price' => $cost, 'is_active' => true, 'initial_quantity' => $opening,
        ])->assertCreated()->json('data.id');

        return Ingredient::findOrFail($id);
    }

    private function ingredientStock(Ingredient $ingredient): float
    {
        return (float) IngredientStock::where('ingredient_id', $ingredient->id)->where('warehouse_id', $this->warehouse->id)->value('quantity');
    }

    private function productStock(Product $product): float
    {
        return (float) Stock::where('product_id', $product->id)->where('warehouse_id', $this->warehouse->id)->value('quantity');
    }

    private function produce(array $data, ?User $as = null)
    {
        return $this->actingAs($as ?? $this->admin)->postJson('/api/production', $data + [
            'warehouse_id' => $this->warehouse->id, 'product_id' => $this->bread->id,
        ]);
    }

    public function test_the_plan_is_the_recipe_times_the_batch_against_stock(): void
    {
        $plan = $this->actingAs($this->admin)->getJson("/api/production/plan?product_id={$this->bread->id}&quantity=20&warehouse_id={$this->warehouse->id}")
            ->assertOk()->json('data');

        $this->assertFalse($plan['made_to_order']);
        $lines = collect($plan['lines'])->keyBy('name');
        $this->assertEqualsWithDelta(10, $lines['Flour']['needed'], 0.0001);
        $this->assertEqualsWithDelta(10, $lines['Flour']['in_stock'], 0.0001);
        $this->assertEqualsWithDelta(0.2, $lines['Yeast']['needed'], 0.0001);
        $this->assertEqualsWithDelta(0, $plan['in_stock'], 0.0001);
    }

    public function test_a_batch_takes_the_ingredients_and_adds_the_bread(): void
    {
        $res = $this->produce(['quantity' => 20, 'notes' => 'Morning batch', 'ingredients' => [
            ['ingredient_id' => $this->flour->id, 'quantity' => 10],
            ['ingredient_id' => $this->yeast->id, 'quantity' => 0.2],
        ]])->assertCreated();

        $this->assertEqualsWithDelta(0, $this->ingredientStock($this->flour), 0.0001);
        $this->assertEqualsWithDelta(0.3, $this->ingredientStock($this->yeast), 0.0001);
        $this->assertEqualsWithDelta(20, $this->productStock($this->bread), 0.0001);

        // $12 flour + $1.60 yeast = $13.60 for 20 loaves.
        $this->assertEqualsWithDelta(13.6, $res->json('data.total_cost'), 0.0001);
        $this->assertEqualsWithDelta(0.68, $res->json('data.unit_cost'), 0.0001);
        $reference = $res->json('data.reference');
        $this->assertMatchesRegularExpression('/^PRD-[A-Z0-9]{8}$/', $reference);
        $this->assertSame('Produced 20 × White Bread', $res->json('message'));

        // On each ingredient's Stock History, and the stock adjustments, under the run's reference.
        $history = IngredientStockAdjustment::orderBy('id')->where('reference', 'like', "{$reference}-I%")->get();
        $this->assertSame(["{$reference}-I1", "{$reference}-I2"], $history->pluck('reference')->all());
        $this->assertSame('out', $history[0]->type);
        $this->assertEqualsWithDelta(-10, (float) $history[0]->quantity_adjusted, 0.0001);
        $this->assertStringContainsString('20 × White Bread — Morning batch', $history[0]->reason);

        $in = StockAdjustment::with('items')->where('reference', $reference)->firstOrFail();
        $this->assertSame('in', $in->type);
        $this->assertEqualsWithDelta(20, (float) $in->items[0]->quantity_adjusted, 0.0001);
        $this->assertEqualsWithDelta(0.68, (float) $in->items[0]->cost_price, 0.0001);

        $this->actingAs($this->admin)->getJson("/api/ingredients/{$this->flour->id}/stock-history")
            ->assertOk()->assertJsonPath('data.data.0.reference', "{$reference}-I1");
    }

    public function test_not_enough_of_an_ingredient_changes_nothing(): void
    {
        $this->produce(['quantity' => 30, 'ingredients' => [
            ['ingredient_id' => $this->flour->id, 'quantity' => 15],
            ['ingredient_id' => $this->yeast->id, 'quantity' => 0.3],
        ]])->assertUnprocessable()
            ->assertJsonValidationErrors('ingredients')
            ->assertJsonFragment(['Not enough at Main Warehouse to make 30 × White Bread: Flour (10 in stock, 15 needed).']);

        $this->assertEqualsWithDelta(10, $this->ingredientStock($this->flour), 0.0001);
        $this->assertEqualsWithDelta(0.5, $this->ingredientStock($this->yeast), 0.0001);
        $this->assertEqualsWithDelta(0, $this->productStock($this->bread), 0.0001);
        $this->assertSame(0, StockAdjustment::where('reference', 'like', 'PRD-%')->count());
    }

    public function test_a_made_on_order_item_and_an_empty_batch_are_refused(): void
    {
        $this->bread->update(['made_to_order' => true]);
        $this->produce(['quantity' => 5, 'ingredients' => [['ingredient_id' => $this->flour->id, 'quantity' => 2.5]]])
            ->assertUnprocessable()->assertJsonValidationErrors('product_id');

        $this->bread->update(['made_to_order' => false]);
        $this->produce(['quantity' => 5, 'ingredients' => []])->assertUnprocessable()->assertJsonValidationErrors('ingredients');
        $this->assertEqualsWithDelta(10, $this->ingredientStock($this->flour), 0.0001);
    }

    public function test_raw_materials_kept_as_products_are_used_too(): void
    {
        $bags = Product::create(['name' => 'Bread Bag', 'slug' => 'bread-bag', 'sku' => 'BAG-1', 'branch_id' => $this->branch->id,
            'cost_price' => 0.05, 'selling_price' => 0.1, 'track_stock' => true, 'is_active' => true]);
        Stock::create(['product_id' => $bags->id, 'warehouse_id' => $this->warehouse->id, 'quantity' => 100]);

        $this->produce(['quantity' => 10, 'ingredients' => [['ingredient_id' => $this->flour->id, 'quantity' => 5]],
            'products' => [['product_id' => $bags->id, 'quantity' => 10]]])->assertCreated();
        $this->assertEqualsWithDelta(90, $this->productStock($bags), 0.0001);
        $this->assertEqualsWithDelta(10, $this->productStock($this->bread), 0.0001);

        // More bags than there are: refused while "block negative stock" is on (the default)...
        $this->produce(['quantity' => 10, 'ingredients' => [], 'products' => [['product_id' => $bags->id, 'quantity' => 500]]])
            ->assertUnprocessable()->assertJsonValidationErrors('ingredients');
        // ...allowed when it's off, as a sale would be.
        Setting::set('block_negative_stock', 'false', 'inventory');
        $this->produce(['quantity' => 10, 'ingredients' => [], 'products' => [['product_id' => $bags->id, 'quantity' => 500]]])->assertCreated();
        $this->assertEqualsWithDelta(-410, $this->productStock($bags), 0.0001);
    }

    public function test_breaking_cases_unpacks_only_cases_that_are_there(): void
    {
        $case = Product::create(['name' => 'Coke 24-pack', 'slug' => 'coke-24', 'sku' => 'COKE-24', 'branch_id' => $this->branch->id,
            'cost_price' => 12, 'selling_price' => 20, 'track_stock' => true, 'is_active' => true]);
        $can = Product::create(['name' => 'Coke can', 'slug' => 'coke-can', 'sku' => 'COKE-1', 'branch_id' => $this->branch->id,
            'cost_price' => 0, 'selling_price' => 1, 'track_stock' => true, 'is_active' => true]);
        Stock::create(['product_id' => $case->id, 'warehouse_id' => $this->warehouse->id, 'quantity' => 2]);

        // As the Break Bulk tab sends it: 1 case off, 24 cans on, at $0.50 a can.
        $res = $this->actingAs($this->admin)->postJson('/api/production', [
            'warehouse_id' => $this->warehouse->id, 'product_id' => $can->id, 'quantity' => 24,
            'ingredients' => [], 'products' => [['product_id' => $case->id, 'quantity' => 1]], 'notes' => 'Case break — 1 case(s) of Coke 24-pack',
        ])->assertCreated();
        $this->assertEqualsWithDelta(1, $this->productStock($case), 0.0001);
        $this->assertEqualsWithDelta(24, $this->productStock($can), 0.0001);
        $this->assertEqualsWithDelta(0.5, $res->json('data.unit_cost'), 0.0001);

        // 5 cases with 1 left: refused, nothing made from nothing.
        $this->actingAs($this->admin)->postJson('/api/production', [
            'warehouse_id' => $this->warehouse->id, 'product_id' => $can->id, 'quantity' => 120,
            'ingredients' => [], 'products' => [['product_id' => $case->id, 'quantity' => 5]],
        ])->assertUnprocessable()->assertJsonFragment(['Not enough at Main Warehouse to make 120 × Coke can: Coke 24-pack (1 in stock, 5 needed).']);
        $this->assertEqualsWithDelta(1, $this->productStock($case), 0.0001);
        $this->assertEqualsWithDelta(24, $this->productStock($can), 0.0001);
    }

    public function test_only_someone_who_manages_stock_records_production(): void
    {
        $cashier = User::where('username', 'cashier1')->firstOrFail();
        $this->produce(['quantity' => 1, 'ingredients' => [['ingredient_id' => $this->flour->id, 'quantity' => 0.5]]], $cashier)->assertForbidden();
        $this->assertEqualsWithDelta(10, $this->ingredientStock($this->flour), 0.0001);
    }
}
