<?php

namespace App\Http\Controllers\Api;

use App\Models\Customer;
use App\Models\LoyaltyNotification;
use App\Models\Setting;
use App\Services\Loyalty\LoyaltyNotifier;
use App\Services\Loyalty\LoyaltyWhatsApp;
use App\Support\WhatsApp\WhatsAppCloud;
use App\Support\WhatsApp\WhatsAppException;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Carbon;
use Illuminate\Support\Facades\Log;
use Illuminate\Validation\Rule;

use function Illuminate\Support\defer;

/**
 * Settings > WhatsApp (whether it's connected, the loyalty message templates
 * and their approval, a test message, the webhook) and the webhook itself:
 * Meta's reports on each message (delivered, read, failed) and customers'
 * replies — STOP ends their WhatsApp messages, START brings them back.
 */
class WhatsAppController extends BaseApiController
{
    private const STOP_WORDS = ['STOP', 'STOP ALL', 'UNSUBSCRIBE', 'OPT OUT', 'OPTOUT', 'CANCEL', 'QUIT', 'END'];
    private const START_WORDS = ['START', 'UNSTOP', 'SUBSCRIBE', 'OPT IN', 'OPTIN'];

    public function __construct(private readonly WhatsAppCloud $whatsapp) {}

    // ── Settings > WhatsApp ──────────────────────────────────────────────

    /** GET /whatsapp/status — what's set up, and each loyalty template's approval at Meta. */
    public function status(): JsonResponse
    {
        $language = WhatsAppCloud::language();
        $atMeta = [];
        $error = null;
        if (WhatsAppCloud::secret('whatsapp_access_token') !== '' && WhatsAppCloud::businessAccountId() !== '') {
            try {
                foreach ($this->whatsapp->templates() as $t) {
                    $atMeta[($t['name'] ?? '') . '|' . ($t['language'] ?? '')] = $t;
                }
            } catch (WhatsAppException $e) {
                $error = $e->getMessage();
            } catch (\Throwable $e) {
                $error = 'WhatsApp could not be reached: ' . $e->getMessage();
            }
        }

        $templates = [];
        foreach (LoyaltyWhatsApp::templates() as $event => $t) {
            $found = $atMeta["{$t['name']}|{$language}"] ?? null;
            $templates[] = [
                'event' => $event,
                'name' => $t['name'],
                'category' => $found['category'] ?? $t['category'],
                'body' => $t['body'],
                'footer' => LoyaltyWhatsApp::FOOTER,
                'status' => $found['status'] ?? null,
                'rejected_reason' => ($found['rejected_reason'] ?? 'NONE') !== 'NONE' ? $found['rejected_reason'] : null,
            ];
        }

        return $this->success([
            'configured' => WhatsAppCloud::configured(),
            'can_manage_templates' => WhatsAppCloud::secret('whatsapp_access_token') !== '' && WhatsAppCloud::businessAccountId() !== '',
            'webhook_url' => WhatsAppCloud::webhookUrl(),
            'verify_token' => WhatsAppCloud::verifyToken(),
            'app_secret_set' => WhatsAppCloud::secret('whatsapp_app_secret') !== '',
            'language' => $language,
            'country_code' => WhatsAppCloud::countryCode(),
            'templates' => $templates,
            'templates_error' => $error,
        ]);
    }

    /** POST /whatsapp/templates — submits the loyalty templates Meta doesn't have yet, for approval. */
    public function submitTemplates(): JsonResponse
    {
        $language = WhatsAppCloud::language();
        try {
            $have = collect($this->whatsapp->templates())->keyBy(fn ($t) => ($t['name'] ?? '') . '|' . ($t['language'] ?? ''));
        } catch (WhatsAppException $e) {
            return $this->error($e->getMessage(), 422);
        }

        $results = [];
        foreach (array_keys(LoyaltyWhatsApp::templates()) as $event) {
            $definition = LoyaltyWhatsApp::definition($event, $language);
            if ($existing = $have->get("{$definition['name']}|{$language}")) {
                $results[] = ['event' => $event, 'name' => $definition['name'], 'status' => $existing['status'] ?? 'PENDING', 'submitted' => false];
                continue;
            }
            try {
                $answer = $this->whatsapp->createTemplate($definition);
                $results[] = ['event' => $event, 'name' => $definition['name'], 'status' => $answer['status'] ?? 'PENDING', 'submitted' => true];
            } catch (WhatsAppException $e) {
                $results[] = ['event' => $event, 'name' => $definition['name'], 'status' => 'ERROR', 'submitted' => false, 'error' => $e->getMessage()];
            }
        }

        $failed = collect($results)->where('status', 'ERROR')->count();
        $sent = collect($results)->where('submitted', true)->count();

        return $this->success($results, match (true) {
            $failed > 0 => "{$failed} template(s) could not be submitted — see each one's message.",
            $sent > 0   => "{$sent} template(s) sent to Meta for approval — usually minutes, sometimes up to a day.",
            default     => 'Every template is already at Meta.',
        });
    }

    /** POST /whatsapp/test — a message to a number: Meta's hello_world, or one of the loyalty templates with sample words. */
    public function test(Request $request): JsonResponse
    {
        $data = $request->validate([
            'to' => 'required|string|max:30',
            'template' => ['required', Rule::in(['hello_world', ...array_keys(LoyaltyWhatsApp::templates())])],
        ]);
        if (! WhatsAppCloud::configured()) {
            return $this->error('Fill in the phone number ID and access token on Settings > WhatsApp and Save Changes first.', 422);
        }
        $to = WhatsAppCloud::normalizePhone($data['to']);
        if ($to === null) {
            return $this->error('That phone number isn\'t complete.', 422);
        }

        try {
            $data['template'] === 'hello_world'
                ? $this->whatsapp->sendTemplate($to, 'hello_world', 'en_US', [])
                : $this->whatsapp->sendTemplate($to, LoyaltyWhatsApp::templateFor($data['template'])['name'], WhatsAppCloud::language(), LoyaltyWhatsApp::exampleParams($data['template']));
        } catch (WhatsAppException $e) {
            return $this->error($e->getMessage(), 422);
        } catch (\Throwable $e) {
            return $this->error('WhatsApp could not be reached: ' . $e->getMessage(), 422);
        }

        return $this->success(null, "Test message sent to +{$to} — it should arrive on WhatsApp in a few seconds.");
    }

    /** POST /whatsapp/webhook/subscribe — tells Meta to send this account's reports and replies to this site. */
    public function subscribe(): JsonResponse
    {
        try {
            $this->whatsapp->subscribeWebhook();
        } catch (WhatsAppException $e) {
            return $this->error($e->getMessage(), 422);
        }

        return $this->success(['webhook_url' => WhatsAppCloud::webhookUrl()], 'Connected — Meta will send delivery reports and replies to this site.');
    }

    // ── The webhook (Meta calls it; no sign-in) ──────────────────────────

    /** GET /whatsapp/webhook — Meta checking the address: answer its challenge if the token is ours. */
    public function verify(Request $request)
    {
        $mode = $request->query('hub_mode', $request->query('hub.mode'));
        $token = (string) $request->query('hub_verify_token', $request->query('hub.verify_token', ''));
        $challenge = (string) $request->query('hub_challenge', $request->query('hub.challenge', ''));

        if ($mode === 'subscribe' && $token !== '' && hash_equals(WhatsAppCloud::verifyToken(), $token)) {
            return response($challenge, 200)->header('Content-Type', 'text/plain');
        }

        return response('Forbidden', 403);
    }

    /** POST /whatsapp/webhook — message reports and customers' replies, signed with the app secret. */
    public function receive(Request $request)
    {
        $body = $request->getContent();
        if (! WhatsAppCloud::signatureValid($body, $request->header('X-Hub-Signature-256'))) {
            return response('Bad signature', 403);
        }

        $payload = json_decode($body, true) ?: [];
        foreach ($payload['entry'] ?? [] as $entry) {
            foreach ($entry['changes'] ?? [] as $change) {
                if (($change['field'] ?? '') !== 'messages') {
                    continue;
                }
                foreach ($change['value']['statuses'] ?? [] as $status) {
                    $this->report($status);
                }
                foreach ($change['value']['messages'] ?? [] as $message) {
                    $this->reply($message);
                }
            }
        }

        return response('OK', 200);
    }

    /** A message's progress: delivered, read, or failed after all (with why). */
    private function report(array $status): void
    {
        $notification = isset($status['id']) ? LoyaltyNotification::where('provider_message_id', $status['id'])->first() : null;
        if (! $notification) {
            return;
        }
        $at = isset($status['timestamp']) && is_numeric($status['timestamp']) ? Carbon::createFromTimestamp((int) $status['timestamp']) : now();

        switch ($status['status'] ?? '') {
            case 'delivered':
                $notification->delivered_at ??= $at;
                break;
            case 'read':
                $notification->delivered_at ??= $at;
                $notification->read_at ??= $at;
                break;
            case 'failed':
                $error = $status['errors'][0] ?? [];
                $why = trim(($error['error_data']['details'] ?? '') ?: ($error['message'] ?? '') ?: ($error['title'] ?? '')) ?: 'WhatsApp could not deliver it';
                $notification->status = LoyaltyNotification::STATUS_FAILED;
                $notification->reason = mb_substr("Not delivered: {$why}" . (isset($error['code']) ? " (code {$error['code']})" : ''), 0, 500);
                // Meta has already tried; don't send it again on its own.
                $notification->attempts = max((int) $notification->attempts, LoyaltyNotifier::MAX_ATTEMPTS);
                break;
            default:
                return;
        }
        $notification->save();
    }

    /** STOP / START from a customer: their WhatsApp messages end or come back, and they're told so. */
    private function reply(array $message): void
    {
        $text = strtoupper(trim(preg_replace('/\s+/', ' ', (string) ($message['text']['body'] ?? $message['button']['text'] ?? '')) ?? ''));
        $text = rtrim($text, '.!');
        $stop = in_array($text, self::STOP_WORDS, true);
        $start = in_array($text, self::START_WORDS, true);
        $from = preg_replace('/\D+/', '', (string) ($message['from'] ?? ''));
        if ((! $stop && ! $start) || strlen($from) < 8) {
            return;
        }

        $customers = Customer::whereNotNull('phone')->where('phone', 'like', '%' . substr($from, -2))->get()
            ->filter(fn (Customer $c) => ($n = WhatsAppCloud::normalizePhone($c->phone)) !== null && substr($n, -9) === substr($from, -9));
        if ($customers->isEmpty()) {
            return;
        }
        Customer::whereKey($customers->pluck('id'))->update(['loyalty_whatsapp' => $start]);
        // Anything waiting to go to them now won't.
        if ($stop) {
            LoyaltyNotification::whereIn('customer_id', $customers->pluck('id'))->where('channel', LoyaltyNotification::CHANNEL_WHATSAPP)
                ->whereIn('status', [LoyaltyNotification::STATUS_PENDING, LoyaltyNotification::STATUS_FAILED])
                ->update(['status' => LoyaltyNotification::STATUS_SKIPPED, 'reason' => 'The customer opted out of WhatsApp messages']);
        }

        $store = trim((string) Setting::get('company_name', '')) ?: 'us';
        $answer = $stop
            ? "You won't get any more messages from {$store} on WhatsApp. Reply START if you change your mind."
            : "You'll get messages from {$store} on WhatsApp again. Reply STOP to stop them.";
        defer(function () use ($from, $answer) {
            try {
                $this->whatsapp->sendText($from, $answer);
            } catch (\Throwable $e) {
                Log::info('WhatsApp opt-out reply not sent', ['error' => $e->getMessage()]);
            }
        });
    }
}
