<?php

namespace Tests\Feature;

use App\Models\Branch;
use App\Models\Currency;
use App\Models\CurrencyExchange;
use App\Models\EndOfDay;
use App\Models\Product;
use App\Models\Sale;
use App\Models\SalePayment;
use App\Models\ShiftEnd;
use App\Models\Stock;
use App\Models\User;
use App\Models\Warehouse;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\DB;
use Spatie\Permission\Models\Permission;
use Spatie\Permission\Models\Role;
use Spatie\Permission\PermissionRegistrar;
use App\Support\ShopTime;
use Tests\TestCase;

/**
 * Cash kept and counted per currency: sales record the currency they were
 * taken in, a cash-up and a Day End expect and count each currency in its
 * own money, and exchanges move cash between currencies without being sales.
 */
class CashByCurrencyTest extends TestCase
{
    use RefreshDatabase;

    private Branch $branch;
    private Warehouse $warehouse;
    private User $cashier;
    private User $manager;
    private Product $five;    // $5.00
    private Product $ten;     // $10.00
    private Product $four;    // $4.00

    protected function setUp(): void
    {
        parent::setUp();
        $this->withoutDefer();

        $this->branch = Branch::create(['name' => 'Main', 'code' => 'MAIN', 'currency' => 'USD', 'is_active' => true, 'is_main' => true]);
        $this->warehouse = Warehouse::create(['name' => 'Main WH', 'code' => 'WH-MAIN', 'branch_id' => $this->branch->id, 'is_active' => true, 'is_default' => true]);
        Currency::updateOrCreate(['code' => 'USD'], ['name' => 'US Dollar', 'symbol' => '$', 'exchange_rate' => 1, 'is_default' => true, 'is_active' => true]);
        Currency::updateOrCreate(['code' => 'ZAR'], ['name' => 'Rand', 'symbol' => 'R', 'exchange_rate' => 18.5, 'is_default' => false, 'is_active' => true]);
        Currency::updateOrCreate(['code' => 'ZWG'], ['name' => 'ZiG', 'symbol' => 'ZiG', 'exchange_rate' => 26.8, 'is_default' => false, 'is_active' => true]);

        foreach (['create_sales', 'convert_currency', 'approve_cash_ups', 'manage_day_end'] as $name) {
            Permission::firstOrCreate(['name' => $name, 'guard_name' => 'web']);
        }
        Role::firstOrCreate(['name' => 'cashier', 'guard_name' => 'web'])->syncPermissions(['create_sales']);
        Role::firstOrCreate(['name' => 'manager', 'guard_name' => 'web'])->syncPermissions(['create_sales', 'convert_currency', 'approve_cash_ups', 'manage_day_end']);
        app(PermissionRegistrar::class)->forgetCachedPermissions();
        $this->cashier = tap(User::factory()->create(['branch_id' => $this->branch->id, 'name' => 'Tendai']))->assignRole('cashier');
        $this->manager = tap(User::factory()->create(['branch_id' => $this->branch->id, 'name' => 'Rudo']))->assignRole('manager');

        $this->five = $this->product(5);
        $this->ten = $this->product(10);
        $this->four = $this->product(4);
    }

    private function product(float $price): Product
    {
        $product = Product::create(['name' => "Item {$price}", 'slug' => "item-{$price}", 'sku' => "SKU{$price}", 'branch_id' => $this->branch->id,
            'cost_price' => $price / 2, 'selling_price' => $price, 'is_active' => true, 'track_stock' => true]);
        Stock::create(['product_id' => $product->id, 'warehouse_id' => $this->warehouse->id, 'quantity' => 100]);

        return $product;
    }

    /** One item, paid in full by $method, the till showing $currency. */
    private function sell(Product $product, string $method = 'cash', ?string $currency = null, ?float $rate = null): Sale
    {
        $id = $this->actingAs($this->cashier, 'sanctum')->postJson('/api/sales', array_filter([
            'branch_id'     => $this->branch->id,
            'items'         => [['product_id' => $product->id, 'quantity' => 1, 'unit_price' => (float) $product->selling_price]],
            'payments'      => [['method' => $method, 'amount' => (float) $product->selling_price]],
            'currency_code' => $currency,
            'exchange_rate' => $rate,
        ], fn ($v) => $v !== null))->assertCreated()->json('data.id');

        return Sale::findOrFail($id);
    }

    /** The day's usual trade: $10 cash in USD, $5 cash in rand (R92.50) and $4 by card in rand. */
    private function trade(): void
    {
        $this->sell($this->ten, 'cash', 'USD', 1);
        $this->sell($this->five, 'cash', 'ZAR', 18.5);
        $this->sell($this->four, 'card', 'ZAR', 18.5);
    }

    private function exchange(array $data, ?User $as = null)
    {
        return $this->actingAs($as ?? $this->manager, 'sanctum')->postJson('/api/currency-exchanges', $data + ['cashier_id' => $this->cashier->id]);
    }

    /** The cashier's cash-up, opened first with the manager's password (the factory's). */
    private function cashUp(array $data)
    {
        $pass = $this->actingAs($this->cashier, 'sanctum')->postJson('/api/shift-end/open', ['password' => 'password'])->assertOk()->json('data.pass');

        return $this->actingAs($this->cashier, 'sanctum')->postJson('/api/shift-end', $data + ['manager_pass' => $pass]);
    }

    private function shift(): array
    {
        return $this->actingAs($this->cashier, 'sanctum')->getJson('/api/shift-end/summary')->assertOk()->json('data');
    }

    private function line(array $lines, string $code): array
    {
        return collect($lines)->firstWhere('code', $code);
    }

    public function test_a_sale_records_the_currency_the_till_took_it_in(): void
    {
        $sale = $this->sell($this->five, 'cash', 'ZAR', 18.5);

        $this->assertSame('ZAR', $sale->currency_code);
        $payment = SalePayment::where('sale_id', $sale->id)->sole();
        $this->assertSame('ZAR', $payment->currency_code);
        $this->assertEqualsWithDelta(18.5, (float) $payment->exchange_rate, 0.000001);
        $this->assertEqualsWithDelta(5, (float) $payment->amount, 0.000001);   // the amount stays in USD

        // A currency the shop doesn't have, or none at all (an older till): not guessed.
        $this->assertNull(SalePayment::where('sale_id', $this->sell($this->five, 'cash', 'XXX', 2)->id)->value('currency_code'));
        $this->assertNull(SalePayment::where('sale_id', $this->sell($this->five)->id)->value('currency_code'));
    }

    public function test_a_cash_up_expects_each_currency_in_its_own_money(): void
    {
        $this->trade();

        $s = $this->shift();

        $this->assertEqualsWithDelta(10, $this->line($s['cash_by_currency'], 'USD')['expected'], 0.001);
        $this->assertEqualsWithDelta(92.5, $this->line($s['cash_by_currency'], 'ZAR')['expected'], 0.001);
        $this->assertEqualsWithDelta(0, $this->line($s['cash_by_currency'], 'ZWG')['expected'], 0.001);   // in use, nothing taken
        $this->assertEqualsWithDelta(15, $s['expected_cash'], 0.0001);
        $card = collect($s['payments_by_currency'])->first(fn ($p) => $p['method'] === 'card' && $p['currency'] === 'ZAR');
        $this->assertEqualsWithDelta(74, $card['amount'], 0.001);
        $this->assertEqualsWithDelta(4, $card['base'], 0.0001);
        $this->assertSame(0, $s['unrecorded_currency_sales']);
    }

    public function test_a_sale_split_across_currencies_records_each_part_in_its_own(): void
    {
        // $14: $10 cash in USD, the other $4 as R74 cash, the till showing USD.
        $id = $this->actingAs($this->cashier, 'sanctum')->postJson('/api/sales', [
            'branch_id'     => $this->branch->id,
            'items'         => [['product_id' => $this->ten->id, 'quantity' => 1, 'unit_price' => 10], ['product_id' => $this->four->id, 'quantity' => 1, 'unit_price' => 4]],
            'payments'      => [
                ['method' => 'cash', 'amount' => 10, 'currency_code' => 'USD', 'exchange_rate' => 1],
                ['method' => 'cash', 'amount' => 4, 'currency_code' => 'ZAR', 'exchange_rate' => 18.5],
            ],
            'currency_code' => 'USD',
            'exchange_rate' => 1,
        ])->assertCreated()->json('data.id');

        $sale = Sale::findOrFail($id);
        $this->assertSame('USD', $sale->currency_code);
        $this->assertEqualsWithDelta(14, (float) $sale->amount_paid, 0.000001);
        $this->assertEqualsWithDelta(0, (float) $sale->change_due, 0.000001);
        $this->assertEquals(['USD', 'ZAR'], SalePayment::where('sale_id', $id)->orderBy('id')->pluck('currency_code')->all());

        // A card part in ZiG on the same till; a part naming no currency takes the sale's.
        $this->actingAs($this->cashier, 'sanctum')->postJson('/api/sales', [
            'branch_id'     => $this->branch->id,
            'items'         => [['product_id' => $this->five->id, 'quantity' => 1, 'unit_price' => 5]],
            'payments'      => [['method' => 'card', 'amount' => 3, 'currency_code' => 'ZWG', 'exchange_rate' => 26.8], ['method' => 'cash', 'amount' => 2]],
            'currency_code' => 'USD',
        ])->assertCreated();

        $s = $this->shift();
        $this->assertEqualsWithDelta(12, $this->line($s['cash_by_currency'], 'USD')['expected'], 0.001);
        $this->assertEqualsWithDelta(74, $this->line($s['cash_by_currency'], 'ZAR')['expected'], 0.001);
        $this->assertEqualsWithDelta(0, $this->line($s['cash_by_currency'], 'ZWG')['expected'], 0.001);
        $card = collect($s['payments_by_currency'])->first(fn ($p) => $p['method'] === 'card' && $p['currency'] === 'ZWG');
        $this->assertEqualsWithDelta(80.4, $card['amount'], 0.001);
        $this->assertSame(0, $s['unrecorded_currency_sales']);
    }

    public function test_a_tab_closed_with_a_split_across_currencies_records_each_part_in_its_own(): void
    {
        // A restaurant tab of $14, paid $10 in USD cash and the other $4 by card in rand.
        $tab = $this->actingAs($this->cashier, 'sanctum')->postJson('/api/sales', [
            'branch_id' => $this->branch->id,
            'status'    => 'open',
            'items'     => [['product_id' => $this->ten->id, 'quantity' => 1, 'unit_price' => 10], ['product_id' => $this->four->id, 'quantity' => 1, 'unit_price' => 4]],
        ])->assertCreated()->json('data.id');

        $this->postJson("/api/sales/{$tab}/close-tab", [
            'payments'      => [
                ['method' => 'cash', 'amount' => 10, 'currency_code' => 'USD', 'exchange_rate' => 1],
                ['method' => 'card', 'amount' => 4, 'currency_code' => 'ZAR', 'exchange_rate' => 18.5],
            ],
            'currency_code' => 'USD',
            'exchange_rate' => 1,
        ])->assertOk();

        $sale = Sale::findOrFail($tab);
        $this->assertSame('completed', $sale->status);
        $this->assertEqualsWithDelta(0, (float) $sale->change_due, 0.000001);
        $this->assertEquals(['USD', 'ZAR'], SalePayment::where('sale_id', $tab)->orderBy('id')->pluck('currency_code')->all());

        $s = $this->shift();
        $this->assertEqualsWithDelta(10, $this->line($s['cash_by_currency'], 'USD')['expected'], 0.001);
        $card = collect($s['payments_by_currency'])->first(fn ($p) => $p['method'] === 'card' && $p['currency'] === 'ZAR');
        $this->assertEqualsWithDelta(74, $card['amount'], 0.001);
    }

    public function test_each_currency_is_counted_against_its_own_expected_cash(): void
    {
        $this->trade();

        $this->cashUp(['counts' => ['USD' => 10, 'ZAR' => 90]])->assertCreated();

        $cashUp = ShiftEnd::sole();
        $zar = $this->line($cashUp->currency_counts, 'ZAR');
        $this->assertEqualsWithDelta(-2.5, $zar['variance'], 0.001);
        $this->assertEqualsWithDelta(0, $this->line($cashUp->currency_counts, 'USD')['variance'], 0.001);
        $this->assertEqualsWithDelta(10 + 90 / 18.5, (float) $cashUp->declared_cash, 0.0001);
        $this->assertEqualsWithDelta(-2.5 / 18.5, (float) $cashUp->variance, 0.0001);
    }

    public function test_an_exchange_moves_cash_between_currencies_and_is_not_a_sale(): void
    {
        $this->trade();
        $before = $this->shift();

        $this->exchange(['from_currency' => 'ZAR', 'from_amount' => 92.5, 'to_currency' => 'USD', 'rate' => 18.5])
            ->assertCreated()->assertJsonPath('data.to_amount', '5.00');

        $after = $this->shift();
        $this->assertEqualsWithDelta(0, $this->line($after['cash_by_currency'], 'ZAR')['expected'], 0.001);
        $this->assertEqualsWithDelta(15, $this->line($after['cash_by_currency'], 'USD')['expected'], 0.001);
        $this->assertEqualsWithDelta($before['total_sales'], $after['total_sales'], 0.0001);
        $this->assertSame($before['total_transactions'], $after['total_transactions']);
        $this->assertSame(3, Sale::count());

        $exchange = CurrencyExchange::sole();
        $this->assertSame($this->manager->id, $exchange->user_id);
        $this->assertSame($this->cashier->id, $exchange->cashier_id);
        $this->assertEqualsWithDelta(18.5, (float) $exchange->system_rate, 0.000001);
    }

    public function test_usd_can_be_broken_into_another_currency(): void
    {
        $this->exchange(['from_currency' => 'USD', 'from_amount' => 10, 'to_currency' => 'ZAR', 'rate' => 18.4])
            ->assertCreated()->assertJsonPath('data.to_amount', '184.00');
    }

    public function test_an_exchange_needs_the_permission_and_usd_on_one_side(): void
    {
        $this->exchange(['from_currency' => 'ZAR', 'from_amount' => 10, 'to_currency' => 'USD', 'rate' => 18.5], $this->cashier)->assertForbidden();
        $this->exchange(['from_currency' => 'ZAR', 'from_amount' => 10, 'to_currency' => 'ZWG', 'rate' => 1.4])->assertUnprocessable()->assertJsonValidationErrors('to_currency');
        $this->exchange(['from_currency' => 'ZAR', 'from_amount' => 10, 'to_currency' => 'ZAR', 'rate' => 1])->assertUnprocessable()->assertJsonValidationErrors('to_currency');
        $this->exchange(['from_currency' => 'ZAR', 'from_amount' => 0, 'to_currency' => 'USD', 'rate' => 18.5])->assertUnprocessable()->assertJsonValidationErrors('from_amount');
        $this->assertSame(0, CurrencyExchange::count());
    }

    public function test_a_voided_exchange_stops_counting_but_stays_on_record(): void
    {
        $this->trade();
        $id = $this->exchange(['from_currency' => 'ZAR', 'from_amount' => 92.5, 'to_currency' => 'USD', 'rate' => 18.5])->json('data.id');

        $this->actingAs($this->manager, 'sanctum')->postJson("/api/currency-exchanges/{$id}/void")->assertUnprocessable()->assertJsonValidationErrors('reason');
        $this->actingAs($this->manager, 'sanctum')->postJson("/api/currency-exchanges/{$id}/void", ['reason' => 'Wrong amount'])->assertOk();
        $this->actingAs($this->manager, 'sanctum')->postJson("/api/currency-exchanges/{$id}/void", ['reason' => 'Again'])->assertUnprocessable();

        $this->assertEqualsWithDelta(92.5, $this->line($this->shift()['cash_by_currency'], 'ZAR')['expected'], 0.001);
        $listed = $this->actingAs($this->manager, 'sanctum')->getJson('/api/currency-exchanges')->assertOk()->json('data');
        $this->assertSame('Wrong amount', $listed['exchanges']['data'][0]['void_reason']);
        $this->assertSame([], $listed['totals']);

        $this->expectException(\LogicException::class);
        CurrencyExchange::find($id)->update(['from_amount' => 1]);
    }

    public function test_an_exchange_in_a_submitted_cash_up_cannot_be_voided(): void
    {
        $this->trade();
        $id = $this->exchange(['from_currency' => 'ZAR', 'from_amount' => 92.5, 'to_currency' => 'USD', 'rate' => 18.5])->json('data.id');
        $this->travel(1)->minutes();
        $this->cashUp(['counts' => ['USD' => 15]])->assertCreated();

        $this->actingAs($this->manager, 'sanctum')->postJson("/api/currency-exchanges/{$id}/void", ['reason' => 'Late'])->assertUnprocessable();
    }

    public function test_a_refund_goes_back_in_the_currency_the_sale_was_paid_in(): void
    {
        $sale = $this->sell($this->five, 'cash', 'ZAR', 18.5);
        DB::table('refunds')->insert(['reference' => 'R1', 'sale_id' => $sale->id, 'user_id' => $this->cashier->id, 'amount' => 5,
            'status' => 'completed', 'completed_at' => now(), 'created_at' => now(), 'updated_at' => now()]);

        $zar = $this->line($this->shift()['cash_by_currency'], 'ZAR');

        $this->assertEqualsWithDelta(92.5, $zar['refunds_out'], 0.001);
        $this->assertEqualsWithDelta(0, $zar['expected'], 0.001);
    }

    public function test_a_rate_change_during_the_day_is_not_a_shortage(): void
    {
        $this->sell($this->five, 'cash', 'ZAR', 18.5);
        Currency::where('code', 'ZAR')->update(['exchange_rate' => 20]);

        $this->cashUp(['counts' => ['ZAR' => 92.5]])->assertCreated();

        $cashUp = ShiftEnd::sole();
        $this->assertEqualsWithDelta(0, (float) $cashUp->variance, 0.000001);
        $this->assertEqualsWithDelta(20, $this->line($cashUp->currency_counts, 'ZAR')['rate'], 0.000001);
    }

    public function test_day_end_counts_each_currency(): void
    {
        $this->trade();
        $this->exchange(['from_currency' => 'ZAR', 'from_amount' => 50, 'to_currency' => 'USD', 'rate' => 18.5]);   // $2.70

        $this->actingAs($this->manager, 'sanctum')->postJson('/api/end-of-day', [
            'report_date' => ShopTime::today(), 'opening_cash' => 0, 'counts' => ['USD' => 12.70, 'ZAR' => 42.5],
        ])->assertCreated();

        $eod = EndOfDay::sole();
        $this->assertEqualsWithDelta(12.70, $this->line($eod->currency_counts, 'USD')['expected'], 0.001);
        $this->assertEqualsWithDelta(42.5, $this->line($eod->currency_counts, 'ZAR')['expected'], 0.001);
        $this->assertEqualsWithDelta(0, (float) $eod->difference, 0.000001);
        $this->assertEqualsWithDelta(12.70 + 42.5 / 18.5, (float) $eod->actual_cash, 0.0001);
        $this->assertEqualsWithDelta(19, (float) $eod->total_sales, 0.0001);   // the exchange isn't sales

        $closed = $this->actingAs($this->manager, 'sanctum')->getJson('/api/end-of-day/report?date=' . ShopTime::today())->assertOk()->json('data');
        $this->assertEqualsWithDelta(42.5, $this->line($closed['cash_by_currency'], 'ZAR')['counted'], 0.001);
        $this->assertCount(1, $closed['exchanges']);
    }

    public function test_a_cash_up_is_approved_and_reopened_only_with_permission(): void
    {
        $this->trade();
        $id = $this->cashUp(['counts' => ['USD' => 10, 'ZAR' => 90]])->json('data.id');

        $this->actingAs($this->cashier, 'sanctum')->patchJson("/api/shift-end/{$id}/approve")->assertForbidden();
        $this->actingAs($this->manager, 'sanctum')->patchJson("/api/shift-end/{$id}/approve")->assertOk();
        $this->assertNotNull(ShiftEnd::find($id)->approved_at);

        // Approved: closed to changes until reopened, by an approver, with a reason.
        $this->actingAs($this->cashier, 'sanctum')->putJson("/api/shift-end/{$id}", ['counts' => ['USD' => 10, 'ZAR' => 92.5]])->assertUnprocessable();
        $this->actingAs($this->cashier, 'sanctum')->patchJson("/api/shift-end/{$id}/reopen", ['reason' => 'Recount'])->assertForbidden();
        $this->actingAs($this->manager, 'sanctum')->patchJson("/api/shift-end/{$id}/reopen")->assertUnprocessable()->assertJsonValidationErrors('reason');
        $this->actingAs($this->manager, 'sanctum')->patchJson("/api/shift-end/{$id}/reopen", ['reason' => 'R2.50 found in the safe'])->assertOk();

        $reopened = ShiftEnd::find($id);
        $this->assertSame('pending', $reopened->status);
        $this->assertSame($this->manager->id, $reopened->reopened_by);
        $this->assertSame('R2.50 found in the safe', $reopened->reopen_reason);

        $this->actingAs($this->cashier, 'sanctum')->putJson("/api/shift-end/{$id}", ['counts' => ['USD' => 10, 'ZAR' => 92.5]])->assertOk();
        $this->assertEqualsWithDelta(0, (float) ShiftEnd::find($id)->variance, 0.000001);
    }
}
