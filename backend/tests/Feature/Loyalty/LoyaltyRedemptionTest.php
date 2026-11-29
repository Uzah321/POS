<?php

namespace Tests\Feature\Loyalty;

use App\Models\LoyaltyTransaction;
use App\Models\Sale;
use App\Models\SalePayment;
use App\Models\User;

/** Paying with points at the till, and points going back when a sale is voided or refunded. */
class LoyaltyRedemptionTest extends LoyaltyTestCase
{
    protected function setUp(): void
    {
        parent::setUp();
        // 1 point earned per 10.00; 1 point is worth 0.10 off.
        $this->settings(['loyalty_spend_threshold' => 10, 'loyalty_redemption_enabled' => 'true', 'loyalty_point_value' => '0.10']);
        $this->givePoints(100);
    }

    private function payWithPoints(int $points, float $cash, ?User $as = null, float $price = 25.00, float $claimed = 999)
    {
        return $this->sell([[$this->product($price)]], [
            ['method' => 'loyalty_points', 'points' => $points, 'amount' => $claimed],
            ['method' => 'cash', 'amount' => $cash],
        ], [], $as);
    }

    public function test_points_pay_part_of_a_sale_at_the_server_s_price(): void
    {
        // 50 points × 0.10 = 5.00 off a 25.00 sale, whatever the till claimed; 20.00 in cash.
        $sale = $this->saleFrom($this->payWithPoints(50, 20.00));

        $payment = SalePayment::where('sale_id', $sale->id)->where('method', 'loyalty_points')->sole();
        $this->assertEqualsWithDelta(5.00, (float) $payment->amount, 0.000001);
        $this->assertSame('50 points', $payment->reference);
        $this->assertEqualsWithDelta(25.00, (float) $sale->amount_paid, 0.000001);
        // 100 − 50 redeemed + 2 earned on the 20.00 paid in cash.
        $this->assertSame(52, $this->balance());
        $redeemed = LoyaltyTransaction::where('sale_id', $sale->id)->where('source', 'redemption')->sole();
        $this->assertSame([-50, 100, 50], [$redeemed->points, $redeemed->balance_before, $redeemed->balance_after]);
    }

    public function test_points_paid_with_can_earn_too_when_configured(): void
    {
        $this->settings(['loyalty_earn_on_points_paid' => 'true']);

        $this->payWithPoints(50, 20.00)->assertCreated();

        $this->assertSame(52, $this->balance()); // 100 − 50 + 2 (25.00 earns 2 either way)
        $this->sell([[$this->product(40.00)]], [['method' => 'loyalty_points', 'points' => 52, 'amount' => 5.2], ['method' => 'cash', 'amount' => 34.8]])->assertCreated();
        $this->assertSame(4, $this->balance()); // all of the 40.00 earns: 4
    }

    public function test_more_points_than_the_balance_are_refused_and_nothing_is_saved(): void
    {
        $this->payWithPoints(150, 10.00)
            ->assertStatus(422)
            ->assertJsonPath('message', 'Tendai Moyo has 100 points — not enough to redeem 150.');

        $this->assertSame(0, Sale::count());
        $this->assertSame(100, $this->balance());
    }

    public function test_the_minimum_and_the_per_sale_limits_hold(): void
    {
        $this->settings(['loyalty_min_redeem_points' => 30, 'loyalty_max_redeem_points' => 60]);

        $this->payWithPoints(20, 23.00)->assertStatus(422)->assertJsonPath('message', 'At least 30 points must be redeemed at a time.');
        $this->payWithPoints(70, 18.00)->assertStatus(422)->assertJsonPath('message', 'At most 60 points can be redeemed on one sale.');
        $this->payWithPoints(60, 19.00)->assertCreated();
    }

    public function test_points_can_pay_only_the_configured_share_of_a_sale(): void
    {
        // 20% of 25.00 is 5.00, which is 50 points at 0.10.
        $this->settings(['loyalty_max_redeem_percent' => 20]);

        $this->payWithPoints(60, 19.00)->assertStatus(422)->assertJsonPath('message', 'At most 50 points can be redeemed on this sale.');
        $this->payWithPoints(50, 20.00)->assertCreated();
    }

    public function test_redeeming_needs_the_permission(): void
    {
        $waiter = User::factory()->create(['branch_id' => $this->branch->id]);

        $this->payWithPoints(50, 20.00, $waiter)->assertStatus(422)
            ->assertJsonPath('message', 'You aren\'t allowed to take loyalty points as payment (Users & Roles: redeem_loyalty).');
        $this->payWithPoints(50, 20.00, $this->cashier)->assertCreated();
    }

    public function test_redeeming_is_refused_while_switched_off(): void
    {
        $this->settings(['loyalty_redemption_enabled' => 'false']);

        $this->payWithPoints(50, 20.00)->assertStatus(422);
        $this->assertSame(100, $this->balance());
    }

    public function test_a_loyalty_payment_must_say_how_many_points(): void
    {
        $this->sell([[$this->product(25.00)]], [['method' => 'loyalty_points', 'amount' => 25.00]])
            ->assertStatus(422)->assertJsonPath('message', 'Say how many loyalty points pay for this sale.');
    }

    public function test_a_resent_sale_takes_its_points_once(): void
    {
        $payments = [['method' => 'loyalty_points', 'points' => 50, 'amount' => 5], ['method' => 'cash', 'amount' => 20]];
        $product = $this->product(25.00);

        $this->sell([[$product]], $payments, ['client_ref' => 'till-1-0007'])->assertCreated();
        $this->sell([[$product]], $payments, ['client_ref' => 'till-1-0007'])->assertOk();

        $this->assertSame(52, $this->balance());
        $this->assertSame(1, LoyaltyTransaction::where('source', 'redemption')->count());
    }

    public function test_the_till_quote_shows_points_and_what_can_be_redeemed(): void
    {
        $this->settings(['loyalty_max_redeem_percent' => 50]);

        $this->actingAs($this->cashier, 'sanctum')
            ->getJson("/api/loyalty/customers/{$this->customer->id}/checkout?total=12&branch_id={$this->branch->id}")
            ->assertOk()
            ->assertJsonPath('data.balance', 100)
            ->assertJsonPath('data.balance_value', 10)
            ->assertJsonPath('data.can_redeem', true)
            ->assertJsonPath('data.max_redeem_points', 60) // half of 12.00 is 6.00 = 60 points
            ->assertJsonPath('data.max_redeem_value', 6);
    }

    public function test_voiding_a_sale_returns_its_points_and_takes_back_what_it_earned(): void
    {
        $sale = $this->saleFrom($this->payWithPoints(50, 20.00));
        $this->assertSame(52, $this->balance());

        $this->actingAs($this->admin, 'sanctum')->patchJson("/api/sales/{$sale->id}/cancel", ['reason' => 'Rang up wrong'])
            ->assertOk()
            ->assertJsonPath('data.loyalty.points_returned', 50)
            ->assertJsonPath('data.loyalty.points_taken_back', 2);

        $this->assertSame(100, $this->balance());
        $this->assertSame(1, LoyaltyTransaction::where('sale_id', $sale->id)->where('source', 'redemption_return')->count());
    }

    public function test_a_partial_refund_takes_back_its_share_and_a_full_refund_the_rest(): void
    {
        $a = $this->product(10.00);
        $b = $this->product(10.00);
        $sale = $this->saleFrom($this->sell([[$a], [$b]]));
        $this->assertSame(102, $this->balance()); // 20.00 earned 2
        $items = $sale->items()->get();

        $this->actingAs($this->admin, 'sanctum')->postJson('/api/refunds', [
            'sale_id' => $sale->id, 'items' => [['sale_item_id' => $items[0]->id, 'quantity' => 1]],
        ])->assertCreated()->assertJsonPath('data.loyalty.points_taken_back', 1);
        $this->assertSame(101, $this->balance());

        $this->postJson('/api/refunds', [
            'sale_id' => $sale->id, 'items' => [['sale_item_id' => $items[1]->id, 'quantity' => 1]],
        ])->assertCreated()->assertJsonPath('data.loyalty.points_taken_back', 1);
        $this->assertSame(100, $this->balance());
    }

    public function test_refunding_a_sale_paid_with_points_returns_them(): void
    {
        $sale = $this->saleFrom($this->payWithPoints(50, 20.00));
        $item = $sale->items()->first();

        $this->actingAs($this->admin, 'sanctum')->postJson('/api/refunds', [
            'sale_id' => $sale->id, 'items' => [['sale_item_id' => $item->id, 'quantity' => 1]],
        ])->assertCreated()
            ->assertJsonPath('data.loyalty.points_returned', 50)
            ->assertJsonPath('data.loyalty.value_returned', 5)
            ->assertJsonPath('data.loyalty.points_taken_back', 2);

        $this->assertSame(100, $this->balance());
    }

    public function test_points_already_spent_are_not_taken_below_zero(): void
    {
        $this->loyalty()->adjust($this->customer->fresh(), -100, 'Clear for the test', $this->admin);
        $sale = $this->saleFrom($this->sell([[$this->product(30.00)]])); // earns 3
        $this->sell([[$this->product(10.00)]], [['method' => 'loyalty_points', 'points' => 3, 'amount' => 0.3], ['method' => 'cash', 'amount' => 9.7]])->assertCreated();
        $this->assertSame(0, $this->balance());

        $this->actingAs($this->admin, 'sanctum')->patchJson("/api/sales/{$sale->id}/cancel")
            ->assertOk()
            ->assertJsonPath('data.loyalty.points_taken_back', 0)
            ->assertJsonPath('data.loyalty.points_not_taken_back', 3);

        $this->assertSame(0, $this->balance());
    }
}
