<?php

namespace Tests\Feature;

use App\Models\Branch;
use App\Models\Product;
use App\Models\Stock;
use App\Models\StockTransfer;
use App\Models\User;
use App\Models\Warehouse;
use Database\Seeders\DatabaseSeeder;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Tests\TestCase;

/**
 * Stock transfers between branches: what can be sent is what's on the source
 * branch's shelf, whichever branch's catalog the product was made in.
 */
class StockTransferTest extends TestCase
{
    use RefreshDatabase;

    private User $admin;
    private Branch $main;
    private Branch $kitchen;
    private Warehouse $mainStore;
    private Warehouse $kitchenStore;
    private Product $beef;

    protected function setUp(): void
    {
        parent::setUp();
        $this->seed(DatabaseSeeder::class);
        $this->admin = User::where('username', 'admin')->firstOrFail();
        $this->main = Branch::where('code', 'MAIN')->firstOrFail();
        $this->kitchen = Branch::create(['name' => 'Kitchen', 'code' => 'KIT', 'is_active' => true]);
        $this->mainStore = Warehouse::defaultForBranch($this->main->id);
        $this->kitchenStore = Warehouse::create(['name' => 'Kitchen Warehouse', 'code' => 'KITW', 'branch_id' => $this->kitchen->id, 'is_default' => true, 'is_active' => true]);
        $this->beef = $this->product('Beef', $this->main, 'BEEF');
    }

    private function product(string $name, Branch $branch, string $sku): Product
    {
        return Product::create([
            'name' => $name, 'slug' => strtolower($name) . $branch->id, 'sku' => $sku, 'branch_id' => $branch->id,
            'cost_price' => 1, 'selling_price' => 2, 'is_active' => true, 'track_stock' => true,
        ]);
    }

    private function stock(Product $p, Warehouse $w): float
    {
        return (float) Stock::where('product_id', $p->id)->where('warehouse_id', $w->id)->sum('quantity');
    }

    private function send(Branch $from, Branch $to, array $items)
    {
        return $this->actingAs($this->admin)->postJson('/api/stock-transfers', [
            'from_branch_id' => $from->id, 'to_branch_id' => $to->id, 'items' => $items,
        ]);
    }

    private function move(int $id, string $action)
    {
        return $this->actingAs($this->admin)->postJson("/api/stock-transfers/{$id}/{$action}")->assertOk();
    }

    public function test_stock_goes_out_to_a_branch_and_comes_back(): void
    {
        Stock::create(['product_id' => $this->beef->id, 'warehouse_id' => $this->mainStore->id, 'quantity' => 10]);

        $out = $this->send($this->main, $this->kitchen, [['product_id' => $this->beef->id, 'quantity' => 4]])->assertCreated()->json('data.id');
        $this->move($out, 'dispatch');
        $this->move($out, 'receive');

        // The kitchen gets its own Beef, matched back to Main's by SKU on the way home.
        $kitchenBeef = Product::where('branch_id', $this->kitchen->id)->where('sku', 'BEEF')->firstOrFail();
        $this->assertSame(4.0, $this->stock($kitchenBeef, $this->kitchenStore));

        $this->actingAs($this->admin)->getJson('/api/stock-transfers/available?from_branch_id=' . $this->kitchen->id)
            ->assertOk()->assertJsonCount(1, 'data')
            ->assertJsonPath('data.0.product_id', $kitchenBeef->id)->assertJsonPath('data.0.quantity', 4);

        $back = $this->send($this->kitchen, $this->main, [['product_id' => $kitchenBeef->id, 'quantity' => 1.5]])->assertCreated()->json('data.id');
        $this->move($back, 'dispatch');
        $this->move($back, 'receive');

        $this->assertSame(2.5, $this->stock($kitchenBeef, $this->kitchenStore));
        $this->assertSame(7.5, $this->stock($this->beef, $this->mainStore));
        $this->assertSame('received', StockTransfer::find($back)->status);
    }

    public function test_stock_kept_under_another_branchs_product_can_be_sent(): void
    {
        // Added to the kitchen's warehouse under Main's own product, as a shop can.
        Stock::create(['product_id' => $this->beef->id, 'warehouse_id' => $this->kitchenStore->id, 'quantity' => 5]);

        $this->actingAs($this->admin)->getJson('/api/stock-transfers/available?from_branch_id=' . $this->kitchen->id)
            ->assertOk()->assertJsonPath('data.0.product_id', $this->beef->id)->assertJsonPath('data.0.name', 'Beef');

        $id = $this->send($this->kitchen, $this->main, [['product_id' => $this->beef->id, 'quantity' => 5]])->assertCreated()->json('data.id');
        $this->move($id, 'dispatch');
        $this->move($id, 'receive');

        $this->assertSame(0.0, $this->stock($this->beef, $this->kitchenStore));
        $this->assertSame(5.0, $this->stock($this->beef, $this->mainStore));
    }

    public function test_it_says_what_is_wrong(): void
    {
        Stock::create(['product_id' => $this->beef->id, 'warehouse_id' => $this->mainStore->id, 'quantity' => 3]);
        $rice = $this->product('Rice', $this->main, 'RICE');

        $this->send($this->kitchen, $this->main, [['product_id' => $this->beef->id, 'quantity' => 1]])
            ->assertStatus(422)->assertJsonPath('message', 'Beef has no stock at Kitchen.');
        $this->send($this->main, $this->kitchen, [['product_id' => $rice->id, 'quantity' => 1]])
            ->assertStatus(422)->assertJsonPath('message', 'Rice has no stock at Main Branch.');
        // Two lines of the same product count together.
        $this->send($this->main, $this->kitchen, [['product_id' => $this->beef->id, 'quantity' => 2], ['product_id' => $this->beef->id, 'quantity' => 2]])
            ->assertStatus(422)->assertJsonPath('message', 'Only 3 of Beef at Main Branch, not 4.');
        $this->send($this->main, $this->main, [['product_id' => $this->beef->id, 'quantity' => 1]])->assertStatus(422);

        $this->assertSame(0, StockTransfer::count());
        $this->assertSame(3.0, $this->stock($this->beef, $this->mainStore));
    }

    public function test_each_branchs_copy_of_a_product_says_whose_it_is(): void
    {
        // The kitchen's own Beef, as a transfer there makes it: same name and code.
        $kitchenBeef = $this->product('Beef', $this->kitchen, 'BEEF');
        Stock::create(['product_id' => $kitchenBeef->id, 'warehouse_id' => $this->kitchenStore->id, 'quantity' => 2]);

        $products = collect($this->actingAs($this->admin)->getJson('/api/products?search=Beef&per_page=50')->assertOk()->json('data.data'));
        $this->assertEqualsCanonicalizing(['Main Branch', 'Kitchen'], $products->where('sku', 'BEEF')->pluck('branch.name')->all());

        $levels = collect($this->actingAs($this->admin)->getJson('/api/inventory/stock-levels?search=Beef&per_page=50')->assertOk()->json('data.data'));
        $this->assertEqualsCanonicalizing(['Main Branch', 'Kitchen'], $levels->where('sku', 'BEEF')->pluck('branch.name')->all());
    }

    public function test_cancelling_after_dispatch_puts_the_stock_back(): void
    {
        Stock::create(['product_id' => $this->beef->id, 'warehouse_id' => $this->mainStore->id, 'quantity' => 6]);
        $id = $this->send($this->main, $this->kitchen, [['product_id' => $this->beef->id, 'quantity' => 6]])->assertCreated()->json('data.id');
        $this->move($id, 'dispatch');
        $this->assertSame(0.0, $this->stock($this->beef, $this->mainStore));

        $listed = $this->actingAs($this->admin)->getJson('/api/stock-transfers/available?from_branch_id=' . $this->main->id)
            ->assertOk()->json('data.*.product_id');
        $this->assertNotContains($this->beef->id, $listed);

        $this->move($id, 'cancel');
        $this->assertSame(6.0, $this->stock($this->beef, $this->mainStore));
    }
}
