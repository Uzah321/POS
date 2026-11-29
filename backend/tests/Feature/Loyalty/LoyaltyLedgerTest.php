<?php

namespace Tests\Feature\Loyalty;

use App\Models\Customer;
use App\Models\LoyaltyNotification;
use App\Models\LoyaltyTransaction;
use App\Services\Loyalty\LoyaltyLedger;
use Illuminate\Support\Carbon;
use Illuminate\Support\Facades\DB;

/** The points ledger: what's written, who may change it, expiry and bonuses. */
class LoyaltyLedgerTest extends LoyaltyTestCase
{
    public function test_a_ledger_line_is_never_edited_or_deleted(): void
    {
        $this->givePoints(10);
        $line = LoyaltyTransaction::where('source', 'manual')->sole();

        $this->expectException(\LogicException::class);
        $line->update(['points' => 1000]);
    }

    public function test_a_ledger_line_cannot_be_deleted(): void
    {
        $this->givePoints(10);

        $this->expectException(\LogicException::class);
        LoyaltyTransaction::where('source', 'manual')->sole()->delete();
    }

    public function test_the_same_key_is_written_once(): void
    {
        $this->loyalty()->enrol($this->customer);
        $ledger = app(LoyaltyLedger::class);

        DB::transaction(function () use ($ledger) {
            $line = ['type' => 'adjusted', 'source' => 'manual', 'key' => 'manual:once'];
            $ledger->post($ledger->lock($this->customer->id), 5, $line);
            $ledger->post($ledger->lock($this->customer->id), 5, $line);
        });

        $this->assertSame(5, $this->balance());
    }

    public function test_points_move_only_inside_a_transaction(): void
    {
        $this->expectException(\LogicException::class);

        // RefreshDatabase wraps each test in a transaction; outside it there's none to join.
        DB::rollBack();
        try {
            app(LoyaltyLedger::class)->lock($this->customer->id);
        } finally {
            DB::beginTransaction();
        }
    }

    public function test_an_admin_adjusts_points_with_a_reason(): void
    {
        $this->loyalty()->enrol($this->customer);

        $this->actingAs($this->admin, 'sanctum')
            ->postJson("/api/loyalty/customers/{$this->customer->id}/adjust", ['points' => 40, 'reason' => 'Goodwill — late delivery', 'request_key' => 'k-1'])
            ->assertOk()->assertJsonPath('data.points', 40);
        // The same press arriving twice adds them once.
        $this->postJson("/api/loyalty/customers/{$this->customer->id}/adjust", ['points' => 40, 'reason' => 'Goodwill — late delivery', 'request_key' => 'k-1'])->assertOk();

        $this->assertSame(40, $this->balance());
        $line = LoyaltyTransaction::where('source', 'manual')->sole();
        $this->assertSame(['Goodwill — late delivery', $this->admin->id], [$line->note, $line->user_id]);
    }

    public function test_an_adjustment_needs_a_reason_the_permission_and_enough_points(): void
    {
        $this->loyalty()->enrol($this->customer);
        $url = "/api/loyalty/customers/{$this->customer->id}/adjust";

        $this->actingAs($this->cashier, 'sanctum')->postJson($url, ['points' => 10, 'reason' => 'Just because'])->assertForbidden();
        $this->actingAs($this->admin, 'sanctum')->postJson($url, ['points' => 10])->assertStatus(422)->assertJsonValidationErrors('reason');
        $this->postJson($url, ['points' => -5, 'reason' => 'Correction'])->assertStatus(422)
            ->assertJsonPath('message', "Tendai Moyo has 0 points — that's the most that can be taken away.");

        $this->assertSame(0, LoyaltyTransaction::count());
    }

    public function test_points_expire_after_the_configured_months(): void
    {
        $this->settings(['loyalty_expiry_months' => 12, 'loyalty_spend_threshold' => 10]);
        $this->sell([[$this->product(20.00)]])->assertCreated();

        $this->travel(11)->months();
        $this->assertSame(0, $this->loyalty()->expireDue());
        $this->travel(2)->months();
        $this->assertSame(2, $this->loyalty()->expireDue());
        $this->assertSame(0, $this->loyalty()->expireDue(), 'nothing expires twice');

        $this->assertSame(0, $this->balance());
        $line = LoyaltyTransaction::where('source', 'expiry')->sole();
        $this->assertSame([-2, 'expired'], [$line->points, $line->type]);
    }

    public function test_points_are_spent_soonest_to_expire_first(): void
    {
        $this->settings(['loyalty_expiry_months' => 12, 'loyalty_redemption_enabled' => 'true', 'loyalty_point_value' => '0.01']);
        $this->givePoints(10);                 // expires in 12 months
        $this->travel(6)->months();
        $this->givePoints(10);                 // expires in 18 months
        $this->sell([[$this->product(1.00)]], [['method' => 'loyalty_points', 'points' => 15, 'amount' => 0.15], ['method' => 'cash', 'amount' => 0.85]])->assertCreated();
        $this->assertSame(5, $this->balance());

        $this->travel(7)->months();            // the first 10 are past their date, but all were spent
        $this->assertSame(0, $this->loyalty()->expireDue());
        $this->assertSame(5, $this->balance());

        $this->travel(6)->months();            // the second 10's last 5
        $this->assertSame(5, $this->loyalty()->expireDue());
        $this->assertSame(0, $this->balance());
    }

    public function test_changing_the_expiry_applies_to_points_earned_from_then_on(): void
    {
        $this->givePoints(10);
        $this->settings(['loyalty_expiry_months' => 1]);

        $this->travel(3)->months();

        $this->assertSame(0, $this->loyalty()->expireDue());
        $this->assertSame(10, $this->balance());
    }

    public function test_members_are_warned_once_before_points_expire(): void
    {
        $this->settings(['loyalty_expiry_months' => 1, 'loyalty_expiry_warning_days' => 14, 'loyalty_email_expiry' => 'true']);
        $this->givePoints(30);

        $this->assertSame(0, $this->loyalty()->sendExpiryWarnings(), 'a month off is outside the 14 days');
        $this->travel(20)->days();
        $this->assertSame(1, $this->loyalty()->sendExpiryWarnings());
        $this->assertSame(0, $this->loyalty()->sendExpiryWarnings());

        $warning = LoyaltyNotification::where('event', 'expiry_warning')->sole();
        $this->assertSame(30, $warning->data['points']);
    }

    public function test_the_birthday_bonus_is_awarded_once_a_year(): void
    {
        $this->settings(['loyalty_birthday_points' => 25]);
        $this->loyalty()->enrol($this->customer);
        $this->customer->update(['date_of_birth' => now()->subYears(30)->toDateString()]);
        $other = Customer::create(['name' => 'Not today', 'branch_id' => $this->branch->id, 'date_of_birth' => now()->subYears(30)->addDay()->toDateString()]);
        $this->loyalty()->enrol($other);

        $this->assertSame(1, $this->loyalty()->awardBirthdays());
        $this->assertSame(0, $this->loyalty()->awardBirthdays());

        $this->assertSame(25, $this->balance());
        $this->assertSame(0, $this->balance($other));
    }

    public function test_a_29_february_birthday_counts_on_28_february_in_other_years(): void
    {
        $this->settings(['loyalty_birthday_points' => 25]);
        $this->loyalty()->enrol($this->customer);
        $this->customer->update(['date_of_birth' => '2004-02-29']);

        $this->assertSame(1, $this->loyalty()->awardBirthdays(Carbon::parse('2027-02-28')));
        $this->assertSame(25, $this->balance());
    }

    public function test_the_profile_adds_up_the_ledger(): void
    {
        $this->settings(['loyalty_spend_threshold' => 10, 'loyalty_redemption_enabled' => 'true', 'loyalty_point_value' => '0.10']);
        $this->givePoints(100);
        $this->sell([[$this->product(30.00)]], [['method' => 'loyalty_points', 'points' => 50, 'amount' => 5], ['method' => 'cash', 'amount' => 25]])->assertCreated();

        $this->actingAs($this->admin, 'sanctum')->getJson("/api/loyalty/customers/{$this->customer->id}")
            ->assertOk()
            ->assertJsonPath('data.totals.balance', 52)
            ->assertJsonPath('data.totals.lifetime_earned', 2)
            ->assertJsonPath('data.totals.lifetime_redeemed', 50)
            ->assertJsonPath('data.totals.manual_adjustments', 100)
            ->assertJsonPath('data.ledger.total', 3);
    }

    public function test_a_customer_of_another_branch_is_out_of_reach(): void
    {
        $other = \App\Models\Branch::create(['name' => 'Town', 'code' => 'TOWN', 'currency' => 'USD', 'is_active' => true]);
        $theirs = Customer::create(['name' => 'Elsewhere', 'branch_id' => $other->id]);

        $this->actingAs($this->cashier, 'sanctum')->getJson("/api/loyalty/customers/{$theirs->id}/checkout?total=10")->assertForbidden();
    }
}
