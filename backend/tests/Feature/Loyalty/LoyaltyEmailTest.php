<?php

namespace Tests\Feature\Loyalty;

use App\Mail\LoyaltyEmail;
use App\Models\Customer;
use App\Models\LoyaltyNotification;
use App\Services\Loyalty\LoyaltyEmailContent;
use Illuminate\Support\Facades\Mail;

/** Loyalty emails: when they go, what they say, and that none goes twice. */
class LoyaltyEmailTest extends LoyaltyTestCase
{
    protected function setUp(): void
    {
        parent::setUp();
        Mail::fake();
        $this->settings([
            'company_name' => 'Moyo Butchery',
            'mail_host' => 'smtp.example.test', 'mail_from_address' => 'rewards@moyo.test',
            'loyalty_spend_threshold' => 10, 'loyalty_email_earned' => 'true',
            'loyalty_redemption_enabled' => 'true', 'loyalty_point_value' => '0.10',
        ]);
    }

    public function test_earning_points_emails_the_customer(): void
    {
        $sale = $this->saleFrom($this->sell([[$this->product(30.00)]]));

        Mail::assertSent(LoyaltyEmail::class, function (LoyaltyEmail $mail) use ($sale) {
            $rows = collect($mail->body->rows)->mapWithKeys(fn ($r) => [$r[0] => $r[1]]);
            return $mail->hasTo('tendai@example.com')
                && $mail->body->subject === 'You earned 3 points at Moyo Butchery'
                && $rows['Receipt'] === $sale->reference
                && $rows['Purchase amount'] === '$30.00'
                && $rows['Points earned'] === '+3'
                && $rows['Previous balance'] === '0'
                && $rows['New balance'] === '3 (worth $0.30)';
        });
        $this->assertSame('sent', LoyaltyNotification::sole()->status);
    }

    public function test_the_email_renders_as_html_and_plain_text(): void
    {
        $this->sell([[$this->product(30.00)]])->assertCreated();
        $mail = new LoyaltyEmail(LoyaltyNotification::sole());

        $mail->assertSeeInHtml('You earned 3 points');
        $mail->assertSeeInHtml('Using your points');
        $mail->assertSeeInText('Points earned: +3');
        $mail->assertSeeInText('Every 100 points take $10.00 off a purchase');
    }

    public function test_a_resent_sale_emails_once(): void
    {
        $product = $this->product(30.00);
        $this->sell([[$product]], null, ['client_ref' => 'till-1-0099'])->assertCreated();
        $this->sell([[$product]], null, ['client_ref' => 'till-1-0099'])->assertOk();

        Mail::assertSentCount(1);
        $this->assertSame(1, LoyaltyNotification::count());
    }

    public function test_no_email_address_skips_the_email_and_the_sale_goes_through(): void
    {
        $walkIn = Customer::create(['name' => 'No Email', 'phone' => '0712 000 000', 'branch_id' => $this->branch->id]);

        $this->sell([[$this->product(30.00)]], null, [], null, $walkIn)->assertCreated();

        Mail::assertNothingSent();
        $n = LoyaltyNotification::sole();
        $this->assertSame(['skipped', 'No email address on the customer'], [$n->status, $n->reason]);
        $this->assertSame(3, $this->balance($walkIn));
    }

    public function test_a_customer_who_opted_out_gets_none(): void
    {
        $this->customer->update(['loyalty_emails' => false]);

        $this->sell([[$this->product(30.00)]])->assertCreated();

        Mail::assertNothingSent();
        $this->assertSame('The customer opted out of loyalty emails', LoyaltyNotification::sole()->reason);
    }

    public function test_without_email_set_up_it_is_skipped(): void
    {
        $this->settings(['mail_host' => '']);

        $this->sell([[$this->product(30.00)]])->assertCreated();

        Mail::assertNothingSent();
        $this->assertSame('Email is not set up (Settings > Email)', LoyaltyNotification::sole()->reason);
    }

    public function test_an_event_switched_off_sends_nothing(): void
    {
        $this->settings(['loyalty_email_earned' => 'false']);

        $this->sell([[$this->product(30.00)]])->assertCreated();

        Mail::assertNothingSent();
        $this->assertSame(0, LoyaltyNotification::count());
    }

    public function test_a_failed_email_is_tried_again_and_never_fails_the_sale(): void
    {
        Mail::shouldReceive('purge')->andReturnNull();
        Mail::shouldReceive('mailer')->andThrow(new \RuntimeException('Connection refused'));

        $this->sell([[$this->product(30.00)]])->assertCreated();

        $n = LoyaltyNotification::sole();
        $this->assertSame(['failed', 'Connection refused', 1], [$n->status, $n->reason, $n->attempts]);
        $this->assertSame(3, $this->balance());

        // The mail server is back: the next run of loyalty:send-emails sends it.
        $manager = new \Illuminate\Mail\MailManager($this->app);
        $this->app->instance('mail.manager', $manager);
        Mail::swap(new \Illuminate\Support\Testing\Fakes\MailFake($manager));
        $this->artisan('loyalty:send-emails')->assertSuccessful();
        Mail::assertSentCount(1);
        $this->assertSame(['sent', 2], [$n->fresh()->status, $n->fresh()->attempts]);
    }

    public function test_reaching_a_milestone_says_so_and_takes_nothing(): void
    {
        $this->settings(['loyalty_milestones' => '5,10', 'loyalty_email_milestone' => 'true', 'loyalty_email_earned' => 'false']);

        $this->sell([[$this->product(40.00)]])->assertCreated();  // 0 → 4: none
        $this->sell([[$this->product(70.00)]])->assertCreated();  // 4 → 11: past 5 and 10, one email for 10

        $n = LoyaltyNotification::where('event', 'milestone')->sole();
        $this->assertSame(10, $n->data['milestone']);
        $this->assertSame(11, $this->balance());
        Mail::assertSent(LoyaltyEmail::class, fn ($m) => str_contains($m->body->subject, "You've reached 10 points"));
    }

    public function test_redeeming_without_earning_sends_the_redeemed_email(): void
    {
        $this->settings(['loyalty_email_redeemed' => 'true', 'loyalty_email_earned' => 'false']);
        $this->givePoints(100);

        $this->sell([[$this->product(5.00)]], [['method' => 'loyalty_points', 'points' => 50, 'amount' => 5]])->assertCreated();

        Mail::assertSent(LoyaltyEmail::class, fn ($m) => $m->body->subject === 'You used 50 points at Moyo Butchery');
    }

    public function test_one_email_per_sale_when_points_are_both_used_and_earned(): void
    {
        $this->settings(['loyalty_email_redeemed' => 'true']);
        $this->givePoints(100);

        $this->sell([[$this->product(30.00)]], [['method' => 'loyalty_points', 'points' => 50, 'amount' => 5], ['method' => 'cash', 'amount' => 25]])->assertCreated();

        Mail::assertSentCount(1);
        $mail = new LoyaltyEmail(LoyaltyNotification::sole());
        $this->assertContains(['Points used on this purchase', '−50 ($5.00 off)'], $mail->body->rows);
    }

    public function test_amounts_show_in_the_store_s_default_currency(): void
    {
        \App\Models\Currency::query()->update(['is_default' => false]);
        \App\Models\Currency::create(['code' => 'ZAR', 'name' => 'Rand', 'symbol' => 'R', 'exchange_rate' => 17, 'is_default' => true, 'is_active' => true]);

        $this->assertSame('R170.00', LoyaltyEmailContent::money(10));
    }
}
