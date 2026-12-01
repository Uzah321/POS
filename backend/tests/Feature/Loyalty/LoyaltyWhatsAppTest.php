<?php

namespace Tests\Feature\Loyalty;

use App\Models\Customer;
use App\Models\LoyaltyNotification;
use App\Models\Setting;
use App\Support\WhatsApp\WhatsAppCloud;
use Illuminate\Http\Client\Request;
use Illuminate\Support\Carbon;
use Illuminate\Support\Facades\Http;
use Illuminate\Support\Facades\Mail;

/** Loyalty messages by WhatsApp: when they go, what fills the template, Meta's reports and STOP. */
class LoyaltyWhatsAppTest extends LoyaltyTestCase
{
    /** @var array<int, mixed> Meta's next answers */
    private array $answers = [];

    protected function setUp(): void
    {
        parent::setUp();
        Mail::fake();
        // Meta answers from $this->answers in turn, then takes every message as wamid.TEST1.
        Http::fake(fn () => array_shift($this->answers) ?? Http::response(['messaging_product' => 'whatsapp', 'messages' => [['id' => 'wamid.TEST1']]]));
        $this->settings([
            'company_name' => 'Moyo Butchery',
            'whatsapp_phone_number_id' => '1234567890',
            'whatsapp_business_account_id' => '9876543210',
            'whatsapp_app_secret' => WhatsAppCloud::encrypt('app-secret'),
            'whatsapp_access_token' => WhatsAppCloud::encrypt('EAAtoken'),
            'loyalty_spend_threshold' => 10,
            'loyalty_whatsapp_earned' => 'true',
        ]);
    }

    public function test_earning_points_sends_the_whatsapp_template(): void
    {
        $sale = $this->saleFrom($this->sell([[$this->product(30.00)]]));

        Http::assertSent(function (Request $r) use ($sale) {
            $t = $r['template'] ?? [];
            $params = array_column($t['components'][0]['parameters'] ?? [], 'text');

            return str_ends_with($r->url(), '/1234567890/messages')
                && $r->hasHeader('Authorization', 'Bearer EAAtoken')
                && $r['to'] === '263771234567'
                && $t['name'] === 'loyalty_points_earned_v1'
                && $t['language']['code'] === 'en'
                && $params === ['Tendai', 'Moyo Butchery', $sale->reference, '3', '3'];
        });
        $n = LoyaltyNotification::sole();
        $this->assertSame(['whatsapp', 'sent', 'wamid.TEST1', '263771234567'], [$n->channel, $n->status, $n->provider_message_id, $n->phone]);
    }

    public function test_an_event_on_both_ways_goes_once_each(): void
    {
        $this->settings(['loyalty_email_earned' => 'true', 'mail_host' => 'smtp.example.test']);
        $product = $this->product(30.00);
        $this->sell([[$product]], null, ['client_ref' => 'till-1-0007'])->assertCreated();
        $this->sell([[$product]], null, ['client_ref' => 'till-1-0007'])->assertOk();

        $this->assertEqualsCanonicalizing(['email', 'whatsapp'], LoyaltyNotification::pluck('channel')->all());
        Http::assertSentCount(1);
        Mail::assertSentCount(1);
    }

    public function test_points_spent_go_by_whatsapp_when_only_the_email_tells_of_the_earning(): void
    {
        $this->settings([
            'loyalty_whatsapp_earned' => 'false', 'loyalty_email_earned' => 'true', 'loyalty_whatsapp_redeemed' => 'true', 'loyalty_email_redeemed' => 'true',
            'mail_host' => 'smtp.example.test', 'loyalty_redemption_enabled' => 'true', 'loyalty_point_value' => '0.10',
        ]);
        $this->givePoints(100);
        $this->sell([[$this->product(30.00)]], [['method' => 'loyalty_points', 'points' => 50, 'amount' => 5], ['method' => 'cash', 'amount' => 25]])->assertCreated();

        $this->assertSame(['email'], LoyaltyNotification::where('event', 'earned')->pluck('channel')->all());
        $this->assertSame(['whatsapp'], LoyaltyNotification::where('event', 'redeemed')->pluck('channel')->all());
    }

    public function test_nothing_goes_without_a_number_consent_or_set_up(): void
    {
        $this->customer->update(['phone' => null]);
        $this->sell([[$this->product(30.00)]])->assertCreated();
        $this->assertSame('No phone number on the customer', LoyaltyNotification::latest('id')->first()->reason);

        $this->customer->update(['phone' => '0771234567', 'loyalty_whatsapp' => false]);
        $this->sell([[$this->product(30.00)]])->assertCreated();
        $this->assertSame('The customer opted out of WhatsApp messages', LoyaltyNotification::latest('id')->first()->reason);

        $this->customer->update(['loyalty_whatsapp' => true]);
        Setting::set('whatsapp_access_token', '');
        $this->sell([[$this->product(30.00)]])->assertCreated();
        $this->assertSame('WhatsApp is not set up (Settings > WhatsApp)', LoyaltyNotification::latest('id')->first()->reason);

        Http::assertNothingSent();
        $this->assertSame(3, LoyaltyNotification::where('status', 'skipped')->count());
    }

    public function test_a_failed_send_says_why_and_is_tried_again(): void
    {
        $this->answers = [
            Http::response(['error' => ['message' => 'Template name does not exist in the translation', 'code' => 132001]], 404),
            Http::response(['messages' => [['id' => 'wamid.TEST2']]]),
        ];
        $this->sell([[$this->product(30.00)]])->assertCreated();

        $n = LoyaltyNotification::sole();
        $this->assertSame('failed', $n->status);
        $this->assertStringContainsString('not approved yet', $n->reason);
        $this->assertStringContainsString('code 132001', $n->reason);

        $this->travel(2)->minutes();
        $this->assertSame(1, $this->loyalty()->notifier()->sendWaiting());
        $this->assertSame(['sent', 'wamid.TEST2'], [$n->fresh()->status, $n->fresh()->provider_message_id]);
    }

    public function test_birthday_wishes_go_without_a_bonus_once_a_year(): void
    {
        $this->settings(['loyalty_whatsapp_birthday' => 'true', 'loyalty_birthday_points' => 0]);
        $this->loyalty()->enrol($this->customer);
        $this->customer->update(['date_of_birth' => now()->subYears(40)->toDateString()]);

        $this->assertSame(1, $this->loyalty()->awardBirthdays());
        $this->assertSame(0, $this->loyalty()->awardBirthdays());

        Http::assertSent(fn (Request $r) => ($r['template']['name'] ?? '') === 'loyalty_birthday_v1'
            && array_column($r['template']['components'][0]['parameters'], 'text') === ['Tendai', 'Moyo Butchery', 'We look forward to seeing you soon.']);
        $this->assertSame(0, $this->balance());
        $this->assertSame(1, LoyaltyNotification::where('event', 'birthday')->count());
    }

    public function test_the_birthday_bonus_is_in_the_wishes(): void
    {
        $this->settings(['loyalty_whatsapp_birthday' => 'true', 'loyalty_birthday_points' => 50]);
        $this->loyalty()->enrol($this->customer);
        $this->customer->update(['date_of_birth' => now()->subYears(40)->toDateString()]);

        $this->assertSame(1, $this->loyalty()->awardBirthdays());
        Http::assertSent(fn (Request $r) => in_array("To celebrate, we've added 50 points to your balance.", array_column($r['template']['components'][0]['parameters'] ?? [], 'text'), true));
        $this->assertSame(50, $this->balance());
    }

    public function test_local_numbers_take_the_country_code(): void
    {
        $this->assertSame('263771234567', WhatsAppCloud::normalizePhone('077 123 4567'));
        $this->assertSame('263771234567', WhatsAppCloud::normalizePhone('+263 77 123 4567'));
        $this->assertSame('263771234567', WhatsAppCloud::normalizePhone('00263771234567'));
        $this->assertSame('263771234567', WhatsAppCloud::normalizePhone('771234567'));
        $this->assertSame('27821234567', WhatsAppCloud::normalizePhone('082 123 4567', '27'));
        $this->assertNull(WhatsAppCloud::normalizePhone('12345'));
        $this->assertNull(WhatsAppCloud::normalizePhone(''));
    }

    // ── Meta's webhook ───────────────────────────────────────────────────

    public function test_meta_checks_the_webhook_with_the_verify_token(): void
    {
        $token = WhatsAppCloud::verifyToken();
        $this->get('/api/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=' . $token . '&hub.challenge=12345')
            ->assertOk()->assertSee('12345');
        $this->get('/api/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=12345')->assertForbidden();
    }

    public function test_delivery_reports_are_kept(): void
    {
        $this->sell([[$this->product(30.00)]])->assertCreated();
        $at = Carbon::parse('2026-11-30 10:00:00');

        $this->webhook(['statuses' => [['id' => 'wamid.TEST1', 'status' => 'delivered', 'timestamp' => (string) $at->timestamp]]])->assertOk();
        $this->webhook(['statuses' => [['id' => 'wamid.TEST1', 'status' => 'read', 'timestamp' => (string) $at->copy()->addMinute()->timestamp]]])->assertOk();

        $n = LoyaltyNotification::sole();
        $this->assertTrue($n->delivered_at->equalTo($at));
        $this->assertTrue($n->read_at->equalTo($at->copy()->addMinute()));
        $this->assertSame('sent', $n->status);
    }

    public function test_an_undelivered_message_fails_and_is_not_tried_again_on_its_own(): void
    {
        $this->sell([[$this->product(30.00)]])->assertCreated();
        $this->webhook(['statuses' => [['id' => 'wamid.TEST1', 'status' => 'failed', 'timestamp' => (string) now()->timestamp,
            'errors' => [['code' => 131026, 'title' => 'Message undeliverable', 'message' => 'Message undeliverable']]]]])->assertOk();

        $n = LoyaltyNotification::sole();
        $this->assertSame('failed', $n->status);
        $this->assertSame('Not delivered: Message undeliverable (code 131026)', $n->reason);
        $this->travel(5)->minutes();
        $this->assertSame(0, $this->loyalty()->notifier()->sendWaiting());
    }

    public function test_an_unsigned_call_is_refused(): void
    {
        $this->call('POST', '/api/whatsapp/webhook', [], [], [], ['CONTENT_TYPE' => 'application/json'], json_encode(['entry' => []]))->assertForbidden();
        $this->call('POST', '/api/whatsapp/webhook', [], [], [], ['CONTENT_TYPE' => 'application/json', 'HTTP_X_HUB_SIGNATURE_256' => 'sha256=bad'], json_encode(['entry' => []]))->assertForbidden();
    }

    public function test_stop_ends_whatsapp_messages_and_start_brings_them_back(): void
    {
        $other = Customer::create(['name' => 'Someone else', 'phone' => '078 999 0000', 'branch_id' => $this->branch->id]);

        $this->webhook(['messages' => [['from' => '263771234567', 'id' => 'wamid.IN1', 'type' => 'text', 'text' => ['body' => ' stop ']]]])->assertOk();
        $this->assertFalse($this->customer->fresh()->loyalty_whatsapp);
        $this->assertTrue((bool) $other->fresh()->loyalty_whatsapp);
        Http::assertSent(fn (Request $r) => ($r['type'] ?? '') === 'text' && $r['to'] === '263771234567' && str_contains($r['text']['body'], 'Reply START'));

        $this->sell([[$this->product(30.00)]])->assertCreated();
        $this->assertSame('skipped', LoyaltyNotification::sole()->status);

        $this->webhook(['messages' => [['from' => '263771234567', 'id' => 'wamid.IN2', 'type' => 'text', 'text' => ['body' => 'START']]]])->assertOk();
        $this->assertTrue($this->customer->fresh()->loyalty_whatsapp);
    }

    // ── Settings > WhatsApp ──────────────────────────────────────────────

    public function test_the_token_is_saved_encrypted_and_never_sent_back(): void
    {
        $this->actingAs($this->admin, 'sanctum')->postJson('/api/settings', ['whatsapp_access_token' => 'EAAnewtoken', 'whatsapp_country_code' => '+27'])
            ->assertOk()->assertJsonPath('data.whatsapp_access_token_set', 'true')->assertJsonMissingPath('data.whatsapp_access_token');

        $this->assertNotSame('EAAnewtoken', Setting::get('whatsapp_access_token'));
        $this->assertSame('EAAnewtoken', WhatsAppCloud::secret('whatsapp_access_token'));
        $this->assertSame('27', Setting::get('whatsapp_country_code'));

        // An empty box keeps the saved token.
        $this->postJson('/api/settings', ['whatsapp_access_token' => ''])->assertOk();
        $this->assertSame('EAAnewtoken', WhatsAppCloud::secret('whatsapp_access_token'));

        $this->getJson('/api/settings/current')->assertOk()
            ->assertJsonPath('data.whatsapp_access_token_set', 'true')
            ->assertJsonPath('data.whatsapp_app_secret_set', 'true')
            ->assertJsonMissingPath('data.whatsapp_access_token')
            ->assertJsonMissingPath('data.whatsapp_app_secret');

        $this->postJson('/api/settings', ['whatsapp_phone_number_id' => 'abc'])->assertUnprocessable()->assertJsonValidationErrors('whatsapp_phone_number_id');
    }

    public function test_the_templates_meta_lacks_are_submitted_for_approval(): void
    {
        $this->answers = [
            Http::response(['data' => [['name' => 'loyalty_welcome_v1', 'language' => 'en', 'status' => 'APPROVED', 'category' => 'UTILITY']]]),
            ...array_fill(0, 5, Http::response(['id' => '111', 'status' => 'PENDING'])),
        ];

        $this->actingAs($this->admin, 'sanctum')->postJson('/api/whatsapp/templates')->assertOk()
            ->assertJsonPath('data.0.event', 'welcome')->assertJsonPath('data.0.submitted', false)->assertJsonPath('data.0.status', 'APPROVED');

        $recorded = collect(Http::recorded())->map(fn ($pair) => $pair[0]);
        $this->assertStringEndsWith('/9876543210/message_templates?fields=name%2Clanguage%2Cstatus%2Ccategory%2Crejected_reason&limit=200', $recorded->first()->url());
        $posted = $recorded->filter(fn (Request $r) => $r->method() === 'POST');
        $this->assertCount(5, $posted);
        $posted->each(fn (Request $r) => $this->assertStringEndsWith('/9876543210/message_templates', $r->url()));
        $birthday = $posted->first(fn (Request $r) => $r['name'] === 'loyalty_birthday_v1');
        $this->assertSame('MARKETING', $birthday['category']);
        $this->assertSame('en', $birthday['language']);
        $this->assertSame('BODY', $birthday['components'][0]['type']);
        $this->assertCount(3, $birthday['components'][0]['example']['body_text'][0]);
        $this->assertSame('Reply STOP to stop these messages', $birthday['components'][1]['text']);

        // Every template keeps Meta's rules: blanks in order, none at the start or end.
        foreach (\App\Services\Loyalty\LoyaltyWhatsApp::templates() as $t) {
            preg_match_all('/\{\{(\d+)\}\}/', $t['body'], $m);
            $this->assertSame(range(1, count($t['example'])), array_map('intval', $m[1]), $t['name']);
            $this->assertDoesNotMatchRegularExpression('/^\s*\{\{|\}\}\s*[.!]?\s*$/', $t['body'], $t['name']);
        }
    }

    public function test_a_test_message_goes_to_the_number_given(): void
    {
        $this->actingAs($this->admin, 'sanctum')->postJson('/api/whatsapp/test', ['to' => '0771234567', 'template' => 'hello_world'])
            ->assertOk();
        Http::assertSent(fn (Request $r) => $r['to'] === '263771234567' && $r['template']['name'] === 'hello_world' && $r['template']['language']['code'] === 'en_US');

        $this->actingAs($this->cashier, 'sanctum')->postJson('/api/whatsapp/test', ['to' => '0771234567', 'template' => 'hello_world'])->assertForbidden();
    }

    private function webhook(array $value): \Illuminate\Testing\TestResponse
    {
        $body = json_encode(['object' => 'whatsapp_business_account', 'entry' => [['id' => '9876543210', 'changes' => [['field' => 'messages', 'value' => $value]]]]]);

        return $this->call('POST', '/api/whatsapp/webhook', [], [], [], [
            'CONTENT_TYPE' => 'application/json',
            'HTTP_X_HUB_SIGNATURE_256' => 'sha256=' . hash_hmac('sha256', $body, 'app-secret'),
        ], $body);
    }
}
