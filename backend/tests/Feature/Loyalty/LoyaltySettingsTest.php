<?php

namespace Tests\Feature\Loyalty;

use App\Models\Customer;
use App\Models\Setting;
use Illuminate\Support\Facades\Mail;

/** Settings > Loyalty and Settings > Email, joining at the till, and the dashboard. */
class LoyaltySettingsTest extends LoyaltyTestCase
{
    public function test_loyalty_settings_save_tidied(): void
    {
        $this->actingAs($this->admin, 'sanctum')->postJson('/api/settings', [
            'loyalty_enabled' => true,
            'loyalty_earn_method' => 'percentage',
            'loyalty_percentage_rate' => '7,5',
            'loyalty_milestones' => '500, 100,250 ,100',
            'loyalty_eligible_categories' => "{$this->tobacco->id},{$this->groceries->id}",
        ])->assertOk();

        $this->assertSame('true', Setting::get('loyalty_enabled'));
        $this->assertSame('7.5', Setting::get('loyalty_percentage_rate'));
        $this->assertSame('100,250,500', Setting::get('loyalty_milestones'));
        $this->assertSame(collect([$this->groceries->id, $this->tobacco->id])->sort()->implode(','), Setting::get('loyalty_eligible_categories'));
    }

    public function test_rules_that_cannot_work_are_refused(): void
    {
        $this->actingAs($this->admin, 'sanctum');

        $this->postJson('/api/settings', ['loyalty_spend_threshold' => '0'])->assertStatus(422)
            ->assertJsonValidationErrors('loyalty_spend_threshold');
        $this->postJson('/api/settings', ['loyalty_redemption_enabled' => true, 'loyalty_point_value' => '0'])->assertStatus(422)
            ->assertJsonValidationErrors('loyalty_point_value');
        $this->postJson('/api/settings', ['loyalty_min_redeem_points' => '100', 'loyalty_max_redeem_points' => '50'])->assertStatus(422)
            ->assertJsonValidationErrors('loyalty_max_redeem_points');
        $this->postJson('/api/settings', ['loyalty_milestones' => '100, lots'])->assertStatus(422)
            ->assertJsonValidationErrors('loyalty_milestones');
        $this->postJson('/api/settings', ['loyalty_eligible_brands' => '99999'])->assertStatus(422)
            ->assertJsonValidationErrors('loyalty_eligible_brands');

        $this->assertNull(Setting::get('loyalty_spend_threshold'));
    }

    public function test_a_cashier_reads_the_loyalty_rules_but_not_the_email_login(): void
    {
        $this->settings(['loyalty_point_value' => '0.05', 'mail_username' => 'rewards@moyo.test']);

        $settings = $this->actingAs($this->cashier, 'sanctum')->getJson('/api/settings')->assertOk()->json('data');

        $this->assertSame('0.05', $settings['loyalty_point_value']);
        $this->assertArrayNotHasKey('mail_username', $settings);
    }

    public function test_the_email_password_is_saved_but_never_sent_back(): void
    {
        $this->actingAs($this->admin, 'sanctum')->postJson('/api/settings', ['mail_host' => 'smtp.moyo.test', 'mail_password' => 's3cret'])
            ->assertOk()->assertJsonMissingPath('data.mail_password')->assertJsonPath('data.mail_password_set', 'true');

        $settings = $this->getJson('/api/settings/current')->assertOk()->json('data');
        $this->assertArrayNotHasKey('mail_password', $settings);
        $this->assertSame('true', $settings['mail_password_set']);
        $this->assertSame('s3cret', Setting::get('mail_password'));
    }

    public function test_email_settings_are_checked(): void
    {
        $this->actingAs($this->admin, 'sanctum')->postJson('/api/settings', ['mail_port' => 'abc'])->assertStatus(422)->assertJsonValidationErrors('mail_port');
        $this->postJson('/api/settings', ['mail_from_address' => 'not-an-email'])->assertStatus(422)->assertJsonValidationErrors('mail_from_address');
    }

    public function test_a_test_email_goes_out_with_the_saved_settings(): void
    {
        Mail::fake();
        $this->actingAs($this->admin, 'sanctum')->postJson('/api/settings/test-email', ['to' => 'owner@moyo.test'])->assertStatus(422);

        $this->settings(['mail_host' => 'smtp.moyo.test']);
        $this->postJson('/api/settings/test-email', ['to' => 'owner@moyo.test'])->assertOk()->assertJsonPath('message', 'Test email sent to owner@moyo.test');
    }

    public function test_the_preview_works_out_a_sample_purchase_with_unsaved_rules(): void
    {
        $this->settings(['loyalty_redemption_enabled' => 'true', 'loyalty_point_value' => '0.01']);

        $this->actingAs($this->admin, 'sanctum')->postJson('/api/loyalty/preview', [
            'amount' => 50,
            'settings' => ['loyalty_earn_method' => 'percentage', 'loyalty_percentage_rate' => '10', 'loyalty_points_per_currency' => '100'],
        ])->assertOk()
            ->assertJsonPath('data.points', 500)   // 10% of 50.00 = 5.00 of value, 100 points per 1.00
            ->assertJsonPath('data.value', 5)      // 500 × 0.01
            ->assertJsonPath('data.reward_percent', 10)
            ->assertJsonPath('data.errors', []);
    }

    public function test_loyalty_is_off_until_switched_on_in_settings(): void
    {
        Setting::whereIn('key', ['loyalty_enabled', 'loyalty_auto_enrol'])->delete();
        $this->sell([[$this->product(30.00)]])->assertCreated();

        $this->assertNull($this->customer->fresh()->loyalty_enrolled_at);
        $this->assertSame(0, $this->balance());
        $this->actingAs($this->cashier, 'sanctum')->postJson("/api/loyalty/customers/{$this->customer->id}/enrol", ['date_of_birth' => '1990-01-01'])
            ->assertUnprocessable()->assertJsonPath('message', 'The loyalty programme is switched off (Settings > Loyalty).');
    }

    public function test_customers_join_only_when_signed_up_by_default(): void
    {
        Setting::where('key', 'loyalty_auto_enrol')->delete();
        $this->settings(['loyalty_spend_threshold' => 10]);
        $this->sell([[$this->product(30.00)]])->assertCreated();

        $this->assertNull($this->customer->fresh()->loyalty_enrolled_at);
        $this->assertSame(0, $this->balance());
    }

    public function test_joining_at_the_till_never_makes_a_second_customer(): void
    {
        $this->actingAs($this->cashier, 'sanctum')->postJson('/api/loyalty/customers', ['name' => 'Tendai M', 'phone' => '+263 77 123 4567'])
            ->assertStatus(409)->assertJsonPath('data.id', $this->customer->id);
        $this->postJson('/api/loyalty/customers', ['name' => 'Tendai', 'email' => 'TENDAI@example.com'])
            ->assertStatus(409);

        $this->postJson('/api/loyalty/customers', ['name' => 'Rudo Banda', 'phone' => '0784 555 111', 'date_of_birth' => '1990-05-04'])
            ->assertCreated()->assertJsonPath('data.name', 'Rudo Banda');

        $this->assertSame(2, Customer::count());
        $this->assertNotNull(Customer::where('name', 'Rudo Banda')->value('loyalty_enrolled_at'));
    }

    public function test_the_dashboard_adds_up_the_programme(): void
    {
        $this->settings(['loyalty_spend_threshold' => 10, 'loyalty_redemption_enabled' => 'true', 'loyalty_point_value' => '0.10', 'loyalty_milestones' => '100']);
        $this->givePoints(70);
        $this->sell([[$this->product(30.00)]], [['method' => 'loyalty_points', 'points' => 20, 'amount' => 2], ['method' => 'cash', 'amount' => 28]])->assertCreated();
        // 70 − 20 + 2 (earned on 28.00) = 52: 48 short of 100, more than a fifth of it away.
        $near = Customer::create(['name' => 'Close one', 'branch_id' => $this->branch->id]);
        $this->givePoints(85, $near);

        $this->actingAs($this->admin, 'sanctum')->getJson('/api/loyalty/dashboard')
            ->assertOk()
            ->assertJsonPath('data.summary.members', 2)
            ->assertJsonPath('data.summary.points_issued', 70 + 2 + 85)
            ->assertJsonPath('data.summary.points_redeemed', 20)
            ->assertJsonPath('data.summary.outstanding_points', 52 + 85)
            ->assertJsonPath('data.summary.liability_value', 13.7)
            ->assertJsonPath('data.approaching_milestones.0.name', 'Close one')
            ->assertJsonPath('data.approaching_milestones.0.points_needed', 15)
            ->assertJsonCount(1, 'data.approaching_milestones')
            ->assertJsonPath('data.top_customers.0.points_earned', 2);

        $this->getJson('/api/loyalty/activity?per_page=100')->assertOk()->assertJsonPath('data.total', 4);
    }

    public function test_the_dashboard_needs_view_loyalty(): void
    {
        $this->actingAs($this->cashier, 'sanctum')->getJson('/api/loyalty/dashboard')->assertForbidden();
    }
}
