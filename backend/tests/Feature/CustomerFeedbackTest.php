<?php

namespace Tests\Feature;

use App\Models\Branch;
use App\Models\CustomerFeedback;
use App\Models\Product;
use App\Models\Stock;
use App\Models\User;
use App\Models\Warehouse;
use App\Support\Feedback;
use Database\Seeders\DatabaseSeeder;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Tests\TestCase;

/**
 * "Scan to rate us": the QR code on a receipt opens the shop's rating page.
 * It's off until switched on in Settings; a receipt's link rates that sale
 * once; the page shows the products picked in Settings or the best sellers
 * with a picture; Reports > Customer Feedback sums it up.
 */
class CustomerFeedbackTest extends TestCase
{
    use RefreshDatabase;

    private const PICTURE = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

    private User $admin;
    private Branch $branch;
    private Product $beef;
    private Product $wors;
    private Product $bones;

    protected function setUp(): void
    {
        parent::setUp();
        $this->seed(DatabaseSeeder::class);
        $this->admin = User::where('username', 'admin')->firstOrFail();
        $this->branch = Branch::where('code', 'MAIN')->firstOrFail();
        $warehouse = Warehouse::where('branch_id', $this->branch->id)->firstOrFail();

        $make = function (string $name, ?string $image, float $price) use ($warehouse) {
            $product = Product::create([
                'name' => $name, 'slug' => str($name)->slug(), 'sku' => strtoupper(str($name)->slug('')), 'branch_id' => $this->branch->id,
                'cost_price' => 1, 'selling_price' => $price, 'is_active' => true, 'is_taxable' => false, 'track_stock' => true,
                'image' => $image,
            ]);
            Stock::create(['product_id' => $product->id, 'warehouse_id' => $warehouse->id, 'quantity' => 100]);
            return $product;
        };
        $this->beef = $make('Rump Steak', self::PICTURE, 9.5);
        $this->wors = $make('Boerewors', self::PICTURE, 6);
        $this->bones = $make('Soup Bones', null, 2);
    }

    private function enable(array $more = []): void
    {
        $this->actingAs($this->admin)->postJson('/api/settings', ['feedback_enabled' => true, 'company_name' => 'Fat Bone Butchery', ...$more])->assertOk();
    }

    private function sell(Product $product): array
    {
        return $this->actingAs($this->admin)->postJson('/api/sales', [
            'branch_id' => $this->branch->id,
            'items' => [['product_id' => $product->id, 'quantity' => 1, 'unit_price' => (float) $product->selling_price]],
            'payments' => [['method' => 'cash', 'amount' => (float) $product->selling_price]],
        ])->assertCreated()->json('data');
    }

    public function test_closed_until_switched_on_in_settings(): void
    {
        $this->getJson('/api/feedback/page')->assertNotFound();
        $this->postJson('/api/feedback', ['rating' => 5])->assertNotFound();

        $this->enable();
        $this->getJson('/api/feedback/page')->assertOk()
            ->assertJsonPath('data.business.name', 'Fat Bone Butchery')
            ->assertJsonPath('data.heading', Feedback::DEFAULT_HEADING)
            ->assertJsonPath('data.receipt', null);
    }

    public function test_a_receipts_link_rates_that_sale_once(): void
    {
        $this->enable();
        $sale = $this->sell($this->beef);
        $this->assertSame(Feedback::token($sale['reference']), $sale['feedback_token']);
        $link = "ref={$sale['reference']}&t={$sale['feedback_token']}";

        $this->getJson("/api/feedback/page?{$link}")->assertOk()->assertJsonPath('data.receipt.rated', false);

        $this->postJson('/api/feedback', [
            'ref' => $sale['reference'], 't' => $sale['feedback_token'],
            'rating' => 5, 'tags' => ['Quality', 'Friendly staff'],
            'comment' => '  Best steak in town  ', 'name' => 'Thandi', 'phone' => '',
            'products' => [['id' => $this->beef->id, 'rating' => 5]],
        ])->assertCreated();

        $feedback = CustomerFeedback::sole();
        $this->assertSame($sale['id'], $feedback->sale_id);
        $this->assertSame($this->branch->id, $feedback->branch_id);
        $this->assertSame('Best steak in town', $feedback->comment);
        $this->assertNull($feedback->phone);
        $this->assertSame([['product_id' => $this->beef->id, 'name' => 'Rump Steak', 'rating' => 5]], $feedback->product_ratings);

        $this->postJson('/api/feedback', ['ref' => $sale['reference'], 't' => $sale['feedback_token'], 'rating' => 1])->assertStatus(409);
        $this->getJson("/api/feedback/page?{$link}")->assertJsonPath('data.receipt.rated', true);
        $this->assertSame(1, CustomerFeedback::count());
    }

    public function test_a_link_with_the_wrong_code_counts_without_the_receipt(): void
    {
        $this->enable();
        $sale = $this->sell($this->beef);

        $this->getJson("/api/feedback/page?ref={$sale['reference']}&t=0000000000")->assertOk()->assertJsonPath('data.receipt', null);
        $this->postJson('/api/feedback', ['ref' => $sale['reference'], 't' => '0000000000', 'rating' => 4])->assertCreated();
        $this->assertNull(CustomerFeedback::sole()->sale_id);
    }

    public function test_the_page_shows_the_products_picked_or_else_the_best_sellers_pictured_first(): void
    {
        $this->enable();
        foreach ([$this->wors, $this->wors, $this->bones, $this->bones, $this->bones, $this->beef] as $product) {
            $this->sell($product);
        }

        // Soup Bones sell most, but have no picture: after those that do, with the
        // other best sellers (the demo data's, none with a picture).
        $products = $this->getJson('/api/feedback/page')->json('data.products');
        $this->assertSame(['Boerewors', 'Rump Steak'], array_column(array_slice($products, 0, 2), 'name'));
        $this->assertStringContainsString("/api/products/{$this->wors->id}/image", $products[0]['image']);
        $this->assertSame(6.0, (float) $products[0]['price']);
        $this->assertGreaterThan(2, count($products));
        $this->assertLessThanOrEqual(Feedback::MAX_PRODUCTS, count($products));
        $this->assertSame([null], array_values(array_unique(array_column(array_slice($products, 2), 'image'))));

        $this->enable(['feedback_products' => json_encode([$this->bones->id, $this->beef->id])]);
        $products = $this->getJson('/api/feedback/page')->json('data.products');
        $this->assertSame(['Soup Bones', 'Rump Steak'], array_column($products, 'name'));
        $this->assertNull($products[0]['image']);
    }

    public function test_the_shops_photos_show_on_the_page_in_their_order(): void
    {
        $this->enable();
        $add = fn () => $this->actingAs($this->admin)->postJson('/api/feedback/photos', ['image' => self::PICTURE])->assertCreated()->json('data.id');
        $first = $add();
        $second = $add();

        $photos = $this->getJson('/api/feedback/page')->json('data.photos');
        $this->assertCount(2, $photos);
        $this->assertStringContainsString("/api/feedback/photos/{$first}/image", $photos[0]);
        $this->get("/api/feedback/photos/{$first}/image")->assertOk()->assertHeader('Content-Type', 'image/png');

        $this->actingAs($this->admin)->postJson('/api/feedback/photos/order', ['ids' => [$second, $first]])->assertOk();
        $this->assertStringContainsString("/api/feedback/photos/{$second}/image", $this->getJson('/api/feedback/page')->json('data.photos.0'));

        $this->actingAs($this->admin)->deleteJson("/api/feedback/photos/{$second}")->assertOk();
        $this->assertCount(1, $this->getJson('/api/feedback/page')->json('data.photos'));

        // Only pictures, at most six, and only for managers.
        $this->actingAs($this->admin)->postJson('/api/feedback/photos', ['image' => 'data:text/html;base64,PHNjcmlwdD4='])->assertStatus(422);
        foreach (range(1, 5) as $_) {
            $add();
        }
        $this->actingAs($this->admin)->postJson('/api/feedback/photos', ['image' => self::PICTURE])->assertStatus(422);
        $cashier = User::create(['name' => 'Till', 'username' => 'till' . uniqid(), 'password' => bcrypt('secret1'), 'is_active' => true]);
        $this->actingAs($cashier)->postJson('/api/feedback/photos', ['image' => self::PICTURE])->assertForbidden();
    }

    public function test_what_cant_be_saved_is_refused(): void
    {
        $this->enable();
        $this->postJson('/api/feedback', ['rating' => 6])->assertStatus(422);
        $this->postJson('/api/feedback', ['rating' => 5, 'tags' => ['Free beer']])->assertStatus(422);
        $this->postJson('/api/feedback', ['rating' => 5, 'comment' => str_repeat('a', 1001)])->assertStatus(422);

        $this->actingAs($this->admin)->postJson('/api/settings', ['feedback_accent' => 'red'])->assertStatus(422);
        $this->actingAs($this->admin)->postJson('/api/settings', ['feedback_products' => json_encode(range(1, 9))])->assertStatus(422);
        $this->actingAs($this->admin)->postJson('/api/settings', ['feedback_accent' => '#B91C1C'])->assertOk()
            ->assertJsonPath('data.feedback_accent', '#b91c1c');
    }

    public function test_a_cashiers_till_gets_what_the_receipt_prints(): void
    {
        $this->enable(['feedback_heading' => 'How did we do?', 'feedback_cta' => 'Scan me']);
        $cashier = User::create(['name' => 'Till', 'username' => 'till' . uniqid(), 'password' => bcrypt('secret1'), 'is_active' => true]);

        $settings = $this->actingAs($cashier)->getJson('/api/settings')->assertOk()->json('data');
        $this->assertSame('true', $settings['feedback_enabled']);
        $this->assertSame('How did we do?', $settings['feedback_heading']);
        $this->assertSame('Scan me', $settings['feedback_cta']);
    }

    public function test_the_report_sums_up_what_customers_said(): void
    {
        $this->enable();
        $send = fn (array $body) => $this->postJson('/api/feedback', $body)->assertCreated();
        $send(['rating' => 5, 'tags' => ['Quality'], 'products' => [['id' => $this->beef->id, 'rating' => 5]]]);
        $send(['rating' => 4, 'tags' => ['Quality', 'Quick service'], 'comment' => 'Good', 'products' => [['id' => $this->beef->id, 'rating' => 3]]]);
        $send(['rating' => 2, 'tags' => ['Quick service'], 'comment' => 'Long queue']);

        $data = $this->actingAs($this->admin)->getJson('/api/feedback?days=30')->assertOk()->json('data');
        $this->assertSame(3, $data['summary']['count']);
        $this->assertEqualsWithDelta(3.67, $data['summary']['average'], 0.001);
        $this->assertSame([1, 1, 0, 1, 0], array_column($data['summary']['stars'], 'count'));
        $tags = collect($data['summary']['tags'])->keyBy('tag');
        $this->assertSame(['liked' => 2, 'improve' => 0], ['liked' => $tags['Quality']['liked'], 'improve' => $tags['Quality']['improve']]);
        $this->assertSame(['liked' => 1, 'improve' => 1], ['liked' => $tags['Quick service']['liked'], 'improve' => $tags['Quick service']['improve']]);
        $this->assertSame([['product_id' => $this->beef->id, 'name' => 'Rump Steak', 'average' => 4, 'count' => 2]], $data['summary']['products']);
        $this->assertSame(['Long queue', 'Good', null], array_column($data['items'], 'comment'));
        $this->assertArrayNotHasKey('ip_hash', $data['items'][0]);

        $this->assertSame(['Long queue'], array_column(
            $this->actingAs($this->admin)->getJson('/api/feedback?rating=2')->json('data.items'), 'comment'));

        $nobody = User::create(['name' => 'Nobody', 'username' => 'nobody' . uniqid(), 'password' => bcrypt('secret1'), 'is_active' => true]);
        $this->actingAs($nobody)->getJson('/api/feedback')->assertForbidden();
    }
}
