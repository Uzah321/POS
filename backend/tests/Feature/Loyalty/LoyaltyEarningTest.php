<?php

namespace Tests\Feature\Loyalty;

use App\Models\Branch;
use App\Models\LoyaltyTransaction;
use App\Services\Loyalty\LoyaltySettings;
use App\Services\Loyalty\PointsCalculator;

/** What a sale earns, under each way of earning. */
class LoyaltyEarningTest extends LoyaltyTestCase
{
    public function test_spend_based_earns_per_full_amount_spent(): void
    {
        $this->settings(['loyalty_earn_method' => 'spend', 'loyalty_spend_threshold' => 10, 'loyalty_spend_points' => 1]);

        $sale = $this->saleFrom($this->sell([[$this->product(25.00)]]));

        $this->assertSame(2, $this->balance());
        $line = LoyaltyTransaction::where('sale_id', $sale->id)->sole();
        $this->assertSame([2, 0, 2, 'sale', "sale:{$sale->id}:earn", $sale->reference],
            [$line->points, $line->balance_before, $line->balance_after, $line->source, $line->idempotency_key, $line->reference]);
        $this->assertSame($this->admin->id, $line->user_id);
        $this->assertSame($this->branch->id, $line->branch_id);
    }

    public function test_spend_based_awards_the_configured_points_per_block(): void
    {
        $this->settings(['loyalty_spend_threshold' => 5, 'loyalty_spend_points' => 3]);

        $this->sell([[$this->product(14.99)]])->assertCreated();

        $this->assertSame(6, $this->balance()); // two full 5.00s, 3 points each
    }

    public function test_less_than_one_threshold_earns_nothing(): void
    {
        $this->settings(['loyalty_spend_threshold' => 10]);

        $this->sell([[$this->product(9.99)]])->assertCreated();

        $this->assertSame(0, $this->balance());
        $this->assertSame(0, LoyaltyTransaction::where('source', 'sale')->count());
    }

    public function test_percentage_based_turns_a_share_of_the_spend_into_points(): void
    {
        // 10% of 25.00 is 2.50 of reward value; at 100 points per 1.00 that's 250 points.
        $this->settings(['loyalty_earn_method' => 'percentage', 'loyalty_percentage_rate' => 10, 'loyalty_points_per_currency' => 100]);

        $this->sell([[$this->product(25.00)]])->assertCreated();

        $this->assertSame(250, $this->balance());
    }

    public function test_percentage_rounding_is_down_nearest_or_up_as_configured(): void
    {
        $calc = fn (string $rounding) => (new PointsCalculator(LoyaltySettings::fromArray([
            'loyalty_earn_method' => 'percentage', 'loyalty_percentage_rate' => '10', 'loyalty_points_per_currency' => '1', 'loyalty_rounding' => $rounding,
        ])))->pointsFor(25.00); // 2.5 points

        $this->assertSame([2, 3, 3], [$calc('down'), $calc('nearest'), $calc('up')]);
    }

    public function test_cents_round_half_up_without_float_noise(): void
    {
        $this->assertSame(101, PointsCalculator::cents(1.005));
        $this->assertSame(2850, PointsCalculator::cents(28.500007));
        $calc = new PointsCalculator(LoyaltySettings::fromArray(['loyalty_spend_threshold' => '0.1', 'loyalty_spend_points' => '1']));
        $this->assertSame(3, $calc->pointsFor(0.3)); // 0.1 + 0.2 isn't 0.3 in floats, but 30 cents is 3 × 10
    }

    public function test_below_the_minimum_qualifying_purchase_earns_nothing(): void
    {
        $this->settings(['loyalty_spend_threshold' => 1, 'loyalty_min_purchase' => 20]);

        $this->sell([[$this->product(19.99)]])->assertCreated();
        $this->assertSame(0, $this->balance());

        $this->sell([[$this->product(20.00)]])->assertCreated();
        $this->assertSame(20, $this->balance());
    }

    public function test_points_are_earned_on_the_total_after_discounts(): void
    {
        $this->settings(['loyalty_spend_threshold' => 10]);

        // 30.00 less a 5.00 discount on the sale is 25.00: 2 points, not 3.
        $this->sell([[$this->product(30.00)]], null, ['discount_type' => 'fixed', 'discount_value' => 5])->assertCreated();

        $this->assertSame(2, $this->balance());
    }

    public function test_tax_is_left_out_when_configured(): void
    {
        $this->settings(['tax_enabled' => 'true', 'tax_rate' => 25, 'loyalty_spend_threshold' => 10]);
        $product = $this->product(11.00); // 8.80 + 2.20 VAT inside

        $this->sell([[$product]])->assertCreated();
        $this->assertSame(1, $this->balance(), 'VAT included: 11.00 earns 1');

        $this->settings(['loyalty_exclude_tax' => 'true']);
        $this->sell([[$product]])->assertCreated();
        $this->assertSame(1, $this->balance(), 'VAT left out: 8.80 earns nothing');
    }

    public function test_only_eligible_categories_earn(): void
    {
        $this->settings(['loyalty_spend_threshold' => 10, 'loyalty_eligible_categories' => (string) $this->groceries->id]);

        $this->sell([[$this->product(20.00, $this->groceries)], [$this->product(20.00, $this->tobacco)]])->assertCreated();

        $this->assertSame(2, $this->balance());
    }

    public function test_an_eligible_product_earns_even_outside_the_eligible_categories(): void
    {
        $cigars = $this->product(20.00, $this->tobacco);
        $this->settings(['loyalty_spend_threshold' => 10, 'loyalty_eligible_categories' => (string) $this->groceries->id, 'loyalty_eligible_products' => (string) $cigars->id]);

        $this->sell([[$cigars]])->assertCreated();

        $this->assertSame(2, $this->balance());
    }

    public function test_a_branch_outside_the_programme_earns_nothing(): void
    {
        $other = Branch::create(['name' => 'Town', 'code' => 'TOWN', 'currency' => 'USD', 'is_active' => true]);
        $this->settings(['loyalty_spend_threshold' => 10, 'loyalty_eligible_branches' => (string) $other->id]);

        $this->sell([[$this->product(50.00)]])->assertCreated();

        $this->assertSame(0, $this->balance());
    }

    public function test_nothing_is_earned_with_the_programme_off(): void
    {
        $this->settings(['loyalty_enabled' => 'false']);

        $this->sell([[$this->product(50.00)]])->assertCreated();

        $this->assertSame(0, $this->balance());
        $this->assertNull($this->customer->fresh()->loyalty_enrolled_at);
    }

    public function test_the_first_purchase_enrols_the_customer_with_the_welcome_bonus(): void
    {
        $this->settings(['loyalty_spend_threshold' => 10, 'loyalty_welcome_points' => 50]);

        $this->sell([[$this->product(20.00)]])->assertCreated();
        $this->sell([[$this->product(20.00)]])->assertCreated();

        $this->assertNotNull($this->customer->fresh()->loyalty_enrolled_at);
        $this->assertSame(54, $this->balance());
        $this->assertSame(1, LoyaltyTransaction::where('source', 'welcome')->count());
    }

    public function test_without_auto_enrolment_only_members_earn(): void
    {
        $this->settings(['loyalty_spend_threshold' => 10, 'loyalty_auto_enrol' => 'false']);

        $this->sell([[$this->product(20.00)]])->assertCreated();
        $this->assertSame(0, $this->balance());

        $this->loyalty()->enrol($this->customer, $this->admin);
        $this->sell([[$this->product(20.00)]])->assertCreated();
        $this->assertSame(2, $this->balance());
    }

    public function test_a_resent_sale_earns_once(): void
    {
        $this->settings(['loyalty_spend_threshold' => 10]);
        $product = $this->product(20.00);

        $this->sell([[$product]], null, ['client_ref' => 'till-1-0001'])->assertCreated();
        $this->sell([[$product]], null, ['client_ref' => 'till-1-0001'])->assertOk();

        $this->assertSame(2, $this->balance());
        $this->assertSame(1, LoyaltyTransaction::where('source', 'sale')->count());
    }

    public function test_processing_the_same_sale_again_changes_nothing(): void
    {
        $this->settings(['loyalty_spend_threshold' => 10]);
        $sale = $this->saleFrom($this->sell([[$this->product(20.00)]]));

        \DB::transaction(fn () => $this->loyalty()->processSale($sale, 0, $this->admin));

        $this->assertSame(2, $this->balance());
        $this->assertSame(1, LoyaltyTransaction::where('sale_id', $sale->id)->count());
    }

    public function test_a_sale_without_a_customer_earns_nothing_and_still_goes_through(): void
    {
        $this->actingAs($this->admin, 'sanctum')->postJson('/api/sales', [
            'branch_id' => $this->branch->id,
            'items' => [['product_id' => $this->product(20.00)->id, 'quantity' => 1, 'unit_price' => 20.00]],
            'payments' => [['method' => 'cash', 'amount' => 20.00]],
        ])->assertCreated()->assertJsonPath('data.loyalty', null);

        $this->assertSame(0, LoyaltyTransaction::count());
    }

    public function test_the_sale_reply_carries_its_loyalty_for_the_receipt(): void
    {
        $this->settings(['loyalty_spend_threshold' => 10, 'loyalty_programme_name' => 'Moyo Rewards']);

        $this->sell([[$this->product(30.00)]])
            ->assertCreated()
            ->assertJsonPath('data.loyalty.earned', 3)
            ->assertJsonPath('data.loyalty.balance', 3)
            ->assertJsonPath('data.loyalty.programme_name', 'Moyo Rewards');
    }

    public function test_an_open_tab_earns_when_it_is_closed(): void
    {
        $this->settings(['loyalty_spend_threshold' => 10]);
        $product = $this->product(20.00);
        $tab = $this->actingAs($this->admin, 'sanctum')->postJson('/api/sales', [
            'branch_id' => $this->branch->id, 'customer_id' => $this->customer->id, 'status' => 'open', 'order_type' => 'takeaway',
            'items' => [['product_id' => $product->id, 'quantity' => 1, 'unit_price' => 20.00]],
        ])->assertCreated()->json('data.id');
        $this->assertSame(0, $this->balance());

        $this->postJson("/api/sales/{$tab}/close-tab", ['payments' => [['method' => 'cash', 'amount' => 20]]])->assertOk();
        $this->postJson("/api/sales/{$tab}/close-tab", ['payments' => [['method' => 'cash', 'amount' => 20]]])->assertStatus(422);

        $this->assertSame(2, $this->balance());
    }
}
