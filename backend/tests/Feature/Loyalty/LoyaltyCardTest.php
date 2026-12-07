<?php

namespace Tests\Feature\Loyalty;

use App\Models\Customer;

/** Loyalty cards: signing up with one, finding a member by it, and needing it to redeem. */
class LoyaltyCardTest extends LoyaltyTestCase
{
    public function test_signing_up_needs_a_phone_number_and_date_of_birth(): void
    {
        $this->actingAs($this->cashier, 'sanctum')->postJson('/api/loyalty/customers', ['name' => 'Rudo Banda', 'phone' => '0784 555 111'])
            ->assertUnprocessable()->assertJsonValidationErrors('date_of_birth');
        $this->postJson('/api/loyalty/customers', ['name' => 'Rudo Banda', 'email' => 'rudo@example.com', 'date_of_birth' => '1990-05-04'])
            ->assertUnprocessable()->assertJsonValidationErrors('phone');
        $this->postJson('/api/loyalty/customers', ['name' => 'Rudo Banda', 'phone' => '0784', 'date_of_birth' => '1990-05-04'])
            ->assertUnprocessable()->assertJsonValidationErrors('phone');

        $this->assertSame(1, Customer::count());
    }

    public function test_a_scanned_card_is_linked_to_the_new_member(): void
    {
        $this->actingAs($this->cashier, 'sanctum')->postJson('/api/loyalty/customers', [
            'name' => 'Rudo Banda', 'phone' => '0784 555 111', 'date_of_birth' => '1990-05-04', 'loyalty_card_number' => ' 6001-2345 ', 'loyalty_whatsapp' => true,
        ])->assertCreated()->assertJsonPath('data.loyalty_card_number', '60012345');

        $this->getJson('/api/loyalty/cards/6001 2345')->assertOk()->assertJsonPath('data.name', 'Rudo Banda');
        $this->getJson('/api/loyalty/cards/99999999')->assertNotFound();

        // No one else gets the same card.
        $this->postJson('/api/loyalty/customers', ['name' => 'Farai', 'phone' => '0712 000 111', 'date_of_birth' => '1985-01-02', 'loyalty_card_number' => '60012345'])
            ->assertUnprocessable()->assertJsonPath('message', 'Loyalty card 60012345 already belongs to Rudo Banda.');
        $this->actingAs($this->admin, 'sanctum')->putJson("/api/customers/{$this->customer->id}", ['loyalty_card_number' => '6001-2345'])
            ->assertUnprocessable();
    }

    public function test_scanning_a_card_at_the_till_shows_its_member_and_their_points(): void
    {
        $this->settings(['loyalty_programme_name' => 'Mazinyane Rewards', 'loyalty_redemption_enabled' => 'true', 'loyalty_point_value' => '0.05']);
        $this->customer->update(['loyalty_card_number' => '10011003', 'date_of_birth' => \App\Support\ShopTime::now()->subYears(30)->toDateString()]);
        $this->sell([[$this->product(55), 1]]);   // joins on this purchase and earns 5 points ($10 → 1)
        $this->givePoints(20);

        $card = $this->actingAs($this->cashier, 'sanctum')->getJson('/api/loyalty/cards/10011003')->assertOk()->json('data');

        $this->assertSame('Tendai Moyo', $card['name']);
        $this->assertSame('077 123 4567', $card['phone']);
        $this->assertSame('10011003', $card['loyalty_card_number']);
        $this->assertTrue($card['member']);
        $this->assertSame('Mazinyane Rewards', $card['programme_name']);
        $this->assertSame(25, (int) $card['loyalty_points']);
        $this->assertEqualsWithDelta(1.25, $card['balance_value'], 0.001);
        $this->assertSame(5, $card['lifetime_earned']);
        $this->assertSame(1, $card['visits']);
        $this->assertNotNull($card['last_visit']);
        $this->assertTrue($card['birthday_today']);
        $this->assertSame(100, $card['next_milestone']);
        $this->assertSame([['manual', 20], ['sale', 5]], array_map(fn ($t) => [$t['source'], (int) $t['points']], $card['recent']));
    }

    public function test_a_card_number_can_be_issued(): void
    {
        $number = $this->actingAs($this->cashier, 'sanctum')->postJson('/api/loyalty/customers', [
            'name' => 'Rudo Banda', 'phone' => '0784 555 111', 'date_of_birth' => '1990-05-04', 'issue_card' => true,
        ])->assertCreated()->json('data.loyalty_card_number');

        $this->assertMatchesRegularExpression('/^[1-9]\d{9}$/', $number);
        $this->assertMatchesRegularExpression('/^[1-9]\d{9}$/', $this->getJson('/api/loyalty/cards/new')->assertOk()->json('data.number'));
    }

    public function test_a_deleted_customers_card_can_be_given_out_again(): void
    {
        $this->customer->update(['loyalty_card_number' => '60012345']);
        $this->customer->delete();

        Customer::create(['name' => 'New holder', 'branch_id' => $this->branch->id, 'loyalty_card_number' => '60012345']);
        $this->assertSame('New holder', Customer::where('loyalty_card_number', '60012345')->value('name'));
    }

    public function test_joining_asks_for_what_is_missing_and_saves_it(): void
    {
        $this->actingAs($this->cashier, 'sanctum')->postJson("/api/loyalty/customers/{$this->customer->id}/enrol")
            ->assertUnprocessable()->assertJsonValidationErrors('date_of_birth');
        $this->assertNull($this->customer->fresh()->loyalty_enrolled_at);

        $this->postJson("/api/loyalty/customers/{$this->customer->id}/enrol", ['date_of_birth' => '1988-07-15', 'loyalty_card_number' => '7001'])
            ->assertOk();
        $fresh = $this->customer->fresh();
        $this->assertNotNull($fresh->loyalty_enrolled_at);
        $this->assertSame(['1988-07-15', '7001'], [$fresh->date_of_birth->toDateString(), $fresh->loyalty_card_number]);
    }

    public function test_customers_are_found_by_their_card(): void
    {
        $this->customer->update(['loyalty_card_number' => '60012345']);
        Customer::create(['name' => 'Other', 'branch_id' => $this->branch->id]);

        $this->actingAs($this->admin, 'sanctum')->getJson('/api/customers?search=6001-2345')->assertOk()
            ->assertJsonPath('data.data.0.name', 'Tendai Moyo')->assertJsonCount(1, 'data.data');
    }

    public function test_redeeming_can_need_the_members_card(): void
    {
        $this->settings(['loyalty_redemption_enabled' => 'true', 'loyalty_point_value' => '0.10', 'loyalty_card_required' => 'true']);
        $this->givePoints(100);
        $product = $this->product(30.00);
        $pay = fn (?string $card) => [['method' => 'loyalty_points', 'points' => 50, 'amount' => 5] + ($card ? ['card' => $card] : []), ['method' => 'cash', 'amount' => 25]];

        $this->sell([[$product]], $pay('60012345'))->assertUnprocessable()->assertJsonPath('message', fn ($m) => str_contains($m, 'has no loyalty card yet'));

        $this->customer->update(['loyalty_card_number' => '60012345']);
        $this->sell([[$product]], $pay(null))->assertUnprocessable()->assertJsonPath('message', "Scan Tendai Moyo's loyalty card to pay with points.");
        $this->sell([[$product]], $pay('11112222'))->assertUnprocessable();
        $this->assertSame(100, $this->balance());

        $this->getJson("/api/loyalty/customers/{$this->customer->id}/checkout?total=30&card=6001-2345")->assertOk()
            ->assertJsonPath('data.card_required', true)->assertJsonPath('data.card_ok', true)->assertJsonPath('data.has_card', true);
        $this->sell([[$product]], $pay('6001 2345'))->assertCreated();
        $this->assertSame(100 - 50 + 2, $this->balance());  // 2 earned on the 25.00 paid in cash
    }
}
