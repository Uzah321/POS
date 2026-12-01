<?php

namespace App\Support\WhatsApp;

use App\Models\Setting;
use Illuminate\Http\Client\Response;
use Illuminate\Support\Facades\Crypt;
use Illuminate\Support\Facades\Http;
use Illuminate\Support\Str;

/**
 * The store's WhatsApp Business number, through Meta's WhatsApp Cloud API —
 * set on Settings > WhatsApp: the phone number ID and business account ID
 * from WhatsApp Manager, a permanent access token, and the app secret Meta
 * signs its webhook calls with. The token and secret are kept encrypted and
 * never sent back to a browser.
 *
 * A business can only start a conversation with a message template Meta has
 * approved, so every loyalty message is one (see LoyaltyWhatsApp). Free text
 * goes only as a reply to a customer who wrote in the last 24 hours.
 */
final class WhatsAppCloud
{
    public const KEYS = [
        'whatsapp_phone_number_id', 'whatsapp_business_account_id', 'whatsapp_access_token', 'whatsapp_app_secret',
        'whatsapp_country_code', 'whatsapp_template_language',
    ];
    /** Saved encrypted, never sent back — only whether there is one (`<key>_set`). */
    public const WRITE_ONLY = ['whatsapp_access_token', 'whatsapp_app_secret'];

    public const DEFAULT_COUNTRY_CODE = '263';
    public const DEFAULT_LANGUAGE = 'en';
    public const VERIFY_TOKEN_KEY = 'whatsapp_verify_token';

    // ── What's saved ─────────────────────────────────────────────────────

    /** Whether messages can be sent: a phone number ID and an access token. */
    public static function configured(): bool
    {
        return self::phoneNumberId() !== '' && self::secret('whatsapp_access_token') !== '';
    }

    public static function phoneNumberId(): string { return trim((string) Setting::get('whatsapp_phone_number_id', '')); }
    public static function businessAccountId(): string { return trim((string) Setting::get('whatsapp_business_account_id', '')); }
    public static function countryCode(): string { return preg_replace('/\D+/', '', (string) Setting::get('whatsapp_country_code', '')) ?: self::DEFAULT_COUNTRY_CODE; }
    public static function language(): string { return trim((string) Setting::get('whatsapp_template_language', '')) ?: self::DEFAULT_LANGUAGE; }

    /** A token or secret as saved (decrypted), or '' when there's none or it can't be read. */
    public static function secret(string $key): string
    {
        $stored = (string) Setting::get($key, '');
        if ($stored === '') {
            return '';
        }
        try {
            return Crypt::decryptString($stored);
        } catch (\Throwable) {
            return '';
        }
    }

    /** How a token or secret is saved. */
    public static function encrypt(string $value): string
    {
        return trim($value) === '' ? '' : Crypt::encryptString(trim($value));
    }

    /** The token Meta sends back when it checks the webhook address — made once, the first time it's asked for. */
    public static function verifyToken(): string
    {
        $token = (string) Setting::get(self::VERIFY_TOKEN_KEY, '');
        if ($token === '') {
            $token = Str::random(40);
            Setting::set(self::VERIFY_TOKEN_KEY, $token, 'whatsapp');
        }

        return $token;
    }

    /** Where Meta sends delivery reports and customers' replies. */
    public static function webhookUrl(): string
    {
        return url('/api/whatsapp/webhook');
    }

    /** What's wrong with these Settings > WhatsApp values, keyed by setting. */
    public static function validate(array $changes): array
    {
        $errors = [];
        foreach (['whatsapp_phone_number_id' => 'Phone number ID', 'whatsapp_business_account_id' => 'WhatsApp Business Account ID'] as $key => $label) {
            if (array_key_exists($key, $changes) && trim((string) $changes[$key]) !== '' && ! preg_match('/^\d{5,25}$/', trim((string) $changes[$key]))) {
                $errors[$key] = "{$label} is the long number WhatsApp Manager shows — digits only.";
            }
        }
        if (array_key_exists('whatsapp_country_code', $changes) && trim((string) $changes['whatsapp_country_code']) !== ''
            && ! preg_match('/^\+?\d{1,3}$/', trim((string) $changes['whatsapp_country_code']))) {
            $errors['whatsapp_country_code'] = 'The country code is 1 to 3 digits, like 263 for Zimbabwe or 27 for South Africa.';
        }
        if (array_key_exists('whatsapp_template_language', $changes) && trim((string) $changes['whatsapp_template_language']) !== ''
            && ! preg_match('/^[a-z]{2,3}(_[A-Z]{2})?$/', trim((string) $changes['whatsapp_template_language']))) {
            $errors['whatsapp_template_language'] = 'The language is a code like en, en_US or en_GB.';
        }

        return $errors;
    }

    // ── Phone numbers ────────────────────────────────────────────────────

    /**
     * A customer's number as WhatsApp wants it: country code and number,
     * digits only (263771234567). A local number (077 123 4567) takes the
     * store's country code. Null when it can't be a phone number.
     */
    public static function normalizePhone(?string $phone, ?string $countryCode = null): ?string
    {
        $raw = trim((string) $phone);
        $digits = preg_replace('/\D+/', '', $raw) ?? '';
        $cc = $countryCode ?? self::countryCode();

        $number = match (true) {
            $digits === ''                => '',
            str_starts_with($raw, '+')    => $digits,
            str_starts_with($digits, '00') => substr($digits, 2),
            str_starts_with($digits, '0') => $cc . substr($digits, 1),
            strlen($digits) <= 9          => $cc . $digits,
            default                       => $digits,
        };

        // Country code and number: 10 digits at the least (Zimbabwe's are 12), 15 at the most.
        return strlen($number) >= 10 && strlen($number) <= 15 ? $number : null;
    }

    // ── Meta's API ───────────────────────────────────────────────────────

    /** Sends an approved template; returns the id Meta gave the message. */
    public function sendTemplate(string $to, string $name, string $language, array $bodyParams): string
    {
        $template = ['name' => $name, 'language' => ['code' => $language]];
        if ($bodyParams) {
            $template['components'] = [[
                'type' => 'body',
                'parameters' => array_map(fn ($p) => ['type' => 'text', 'text' => self::paramText($p)], array_values($bodyParams)),
            ]];
        }

        return $this->message($to, ['type' => 'template', 'template' => $template]);
    }

    /** Free text — only allowed as a reply within 24 hours of the customer writing to the store. */
    public function sendText(string $to, string $text): string
    {
        return $this->message($to, ['type' => 'text', 'text' => ['preview_url' => false, 'body' => $text]]);
    }

    /** The account's templates: name, language, status, category and (when rejected) why. */
    public function templates(): array
    {
        $waba = $this->needBusinessAccount();
        $out = [];
        $url = $this->url("{$waba}/message_templates");
        $query = ['fields' => 'name,language,status,category,rejected_reason', 'limit' => 200];
        for ($page = 0; $url && $page < 10; $page++) {
            $json = $this->check($this->http()->get($url, $query));
            array_push($out, ...($json['data'] ?? []));
            $url = $json['paging']['next'] ?? null;
            $query = [];
        }

        return $out;
    }

    /** Submits a template for Meta's review; returns Meta's answer (id, status, category). */
    public function createTemplate(array $template): array
    {
        $waba = $this->needBusinessAccount();

        return $this->check($this->http()->post($this->url("{$waba}/message_templates"), $template));
    }

    /**
     * Subscribes the app to the business account, with this site as where its
     * webhook calls go — so each store's own site hears about its own messages,
     * even when one Meta app serves several stores.
     */
    public function subscribeWebhook(): void
    {
        $waba = $this->needBusinessAccount();
        $this->check($this->http()->post($this->url("{$waba}/subscribed_apps"), [
            'override_callback_uri' => self::webhookUrl(),
            'verify_token' => self::verifyToken(),
        ]));
    }

    /** Whether a webhook call really came from Meta: signed with the app secret. */
    public static function signatureValid(string $body, ?string $header): bool
    {
        $secret = self::secret('whatsapp_app_secret');
        if ($secret === '' || ! $header || ! str_starts_with($header, 'sha256=')) {
            return false;
        }

        return hash_equals('sha256=' . hash_hmac('sha256', $body, $secret), $header);
    }

    // ── Helpers ──────────────────────────────────────────────────────────

    private function message(string $to, array $content): string
    {
        if (! self::configured()) {
            throw new WhatsAppException('WhatsApp is not set up (Settings > WhatsApp).');
        }
        $json = $this->check($this->http()->post($this->url(self::phoneNumberId() . '/messages'), [
            'messaging_product' => 'whatsapp',
            'recipient_type' => 'individual',
            'to' => $to,
        ] + $content));

        $id = $json['messages'][0]['id'] ?? null;
        if (! $id) {
            throw new WhatsAppException('WhatsApp did not say it took the message.');
        }

        return $id;
    }

    private function http(): \Illuminate\Http\Client\PendingRequest
    {
        return Http::withToken(self::secret('whatsapp_access_token'))->acceptJson()->asJson()->timeout(15)->connectTimeout(10);
    }

    private function url(string $path): string
    {
        return rtrim((string) config('services.whatsapp.url', 'https://graph.facebook.com'), '/') . '/'
            . trim((string) config('services.whatsapp.version', 'v23.0'), '/') . '/' . $path;
    }

    private function needBusinessAccount(): string
    {
        if (self::secret('whatsapp_access_token') === '') {
            throw new WhatsAppException('Save the access token on Settings > WhatsApp first.');
        }
        if (($waba = self::businessAccountId()) === '') {
            throw new WhatsAppException('Save the WhatsApp Business Account ID on Settings > WhatsApp first.');
        }

        return $waba;
    }

    /** Meta's answer, or a WhatsAppException saying in plain words what went wrong. */
    private function check(Response $response): array
    {
        $json = $response->json() ?? [];
        if ($response->successful() && ! isset($json['error'])) {
            return $json;
        }

        $error = $json['error'] ?? [];
        $code = (int) ($error['code'] ?? 0);
        $meta = trim(($error['error_user_msg'] ?? '') ?: ($error['error_data']['details'] ?? '') ?: ($error['message'] ?? '')) ?: "HTTP {$response->status()}";
        $plain = match ($code) {
            190                => 'The access token has expired or is wrong — paste a permanent (System User) token on Settings > WhatsApp.',
            131030             => 'While you use Meta\'s test number, messages only go to numbers added under API Setup > "To".',
            131026             => 'The message could not be delivered — the number may not be on WhatsApp.',
            131047             => 'More than 24 hours have passed since the customer last wrote, so only a template can be sent.',
            131049             => 'Meta held this marketing message back, to keep customers from getting too many.',
            131050             => 'The customer has stopped marketing messages from this business on WhatsApp.',
            131042             => 'Meta refused it for a billing problem — add a payment method to the WhatsApp account in Meta Business Settings.',
            132000, 132001     => 'The message template is missing or not approved yet in this language — check Settings > WhatsApp > Templates.',
            132015, 132016     => 'Meta paused or disabled the message template — check it in WhatsApp Manager.',
            133010             => 'The business phone number is not registered with the WhatsApp Cloud API yet.',
            default            => null,
        };

        throw new WhatsAppException(($plain ? "{$plain} " : '') . "(WhatsApp: {$meta}" . ($code ? ", code {$code}" : '') . ')', $code);
    }

    /** A template parameter can't hold new lines, tabs or long runs of spaces, nor be empty. */
    private static function paramText(mixed $value): string
    {
        $text = trim(preg_replace('/\s+/u', ' ', (string) $value) ?? '');

        return $text === '' ? '-' : mb_substr($text, 0, 1000);
    }
}
