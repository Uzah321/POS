<?php

namespace App\Services\Loyalty;

use App\Mail\LoyaltyEmail;
use App\Models\Customer;
use App\Models\LoyaltyNotification;
use App\Support\StoreMailer;
use App\Support\WhatsApp\WhatsAppCloud;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Log;

use function Illuminate\Support\defer;

/**
 * Loyalty messages, by WhatsApp and/or email — whichever Settings > Loyalty
 * turns on for the event. Each is first recorded (inside the transaction that
 * caused it, so it exists exactly when the points change does), under a key
 * naming its event — recording the same key the same way again does nothing,
 * which is what stops a customer getting the same message twice. It's sent
 * once the transaction has committed and the till has had its answer, so a
 * slow or unreachable mail server or WhatsApp never holds up or fails a sale.
 * One that fails is tried again by `loyalty:send-emails` (every few minutes,
 * see routes/console.php).
 *
 * No address or number, the customer opted out, or that way of sending not
 * set up: the message is recorded as skipped, with why, and nothing else happens.
 */
final class LoyaltyNotifier
{
    public const MAX_ATTEMPTS = 3;

    public function __construct(private readonly LoyaltySettings $settings) {}

    /**
     * Records the event's message for each way it's sent (limited to
     * $only, when given) — none for a way it was already recorded.
     *
     * @param string[]|null $only
     * @return LoyaltyNotification[]
     */
    public function record(Customer $customer, string $event, string $key, array $data, ?int $transactionId = null, ?int $saleId = null, ?array $only = null): array
    {
        $made = [];
        foreach ($this->settings->channels($event) as $channel) {
            if (($only !== null && ! in_array($channel, $only, true))
                || LoyaltyNotification::where('unique_key', $key)->where('channel', $channel)->exists()) {
                continue;
            }

            [$to, $status, $reason] = $channel === LoyaltyNotification::CHANNEL_WHATSAPP
                ? $this->whatsappRecipient($customer)
                : $this->emailRecipient($customer);

            $notification = LoyaltyNotification::create([
                'customer_id'            => $customer->id,
                'loyalty_transaction_id' => $transactionId,
                'sale_id'                => $saleId,
                'event'                  => $event,
                'channel'                => $channel,
                'unique_key'             => $key,
                'email'                  => $channel === LoyaltyNotification::CHANNEL_EMAIL ? $to : null,
                'phone'                  => $channel === LoyaltyNotification::CHANNEL_WHATSAPP ? $to : null,
                'status'                 => $status,
                'reason'                 => $reason,
                'data'                   => $data + ['programme' => $this->settings->programmeName()],
            ]);

            if ($status === LoyaltyNotification::STATUS_PENDING) {
                $id = $notification->id;
                DB::afterCommit(fn () => defer(fn () => $this->sendById($id)));
            }
            $made[] = $notification;
        }

        return $made;
    }

    /** @return array{0: ?string, 1: string, 2: ?string} address, status, why it's skipped */
    private function emailRecipient(Customer $customer): array
    {
        $email = trim((string) $customer->email);

        return match (true) {
            $email === '' || ! filter_var($email, FILTER_VALIDATE_EMAIL) => [$email ?: null, LoyaltyNotification::STATUS_SKIPPED, 'No email address on the customer'],
            ! $customer->loyalty_emails                                  => [$email, LoyaltyNotification::STATUS_SKIPPED, 'The customer opted out of loyalty emails'],
            ! StoreMailer::configured()                                  => [$email, LoyaltyNotification::STATUS_SKIPPED, 'Email is not set up (Settings > Email)'],
            default                                                      => [$email, LoyaltyNotification::STATUS_PENDING, null],
        };
    }

    /** @return array{0: ?string, 1: string, 2: ?string} number, status, why it's skipped */
    private function whatsappRecipient(Customer $customer): array
    {
        $raw = trim((string) $customer->phone);
        $phone = WhatsAppCloud::normalizePhone($raw);

        return match (true) {
            $raw === ''                       => [null, LoyaltyNotification::STATUS_SKIPPED, 'No phone number on the customer'],
            $phone === null                   => [mb_substr($raw, 0, 20), LoyaltyNotification::STATUS_SKIPPED, 'The phone number on the customer is not a whole number'],
            $customer->loyalty_whatsapp === false => [$phone, LoyaltyNotification::STATUS_SKIPPED, 'The customer opted out of WhatsApp messages'],
            ! WhatsAppCloud::configured()     => [$phone, LoyaltyNotification::STATUS_SKIPPED, 'WhatsApp is not set up (Settings > WhatsApp)'],
            default                           => [$phone, LoyaltyNotification::STATUS_PENDING, null],
        };
    }

    public function sendById(int $id): void
    {
        $notification = LoyaltyNotification::with('customer')->find($id);
        if ($notification) {
            $this->send($notification);
        }
    }

    /** Sends one message now; on failure it's left to try again, up to MAX_ATTEMPTS. */
    public function send(LoyaltyNotification $notification): bool
    {
        if (! in_array($notification->status, [LoyaltyNotification::STATUS_PENDING, LoyaltyNotification::STATUS_FAILED], true)) {
            return false;
        }

        // Claimed before sending, so two runs at once (the sale's own send and
        // the retry job) can't both send it.
        $claimed = LoyaltyNotification::whereKey($notification->id)
            ->where('status', $notification->status)
            ->where('attempts', $notification->attempts)
            ->update(['attempts' => $notification->attempts + 1, 'updated_at' => now()]);
        if (! $claimed) {
            return false;
        }
        $attempts = $notification->attempts + 1;

        try {
            $providerId = null;
            if ($notification->channel === LoyaltyNotification::CHANNEL_WHATSAPP) {
                // They may have replied STOP since it was decided on.
                if ($notification->customer?->loyalty_whatsapp === false) {
                    $notification->forceFill(['status' => LoyaltyNotification::STATUS_SKIPPED, 'reason' => 'The customer opted out of WhatsApp messages', 'attempts' => $attempts])->save();

                    return false;
                }
                $template = LoyaltyWhatsApp::templateFor($notification->event);
                $providerId = app(WhatsAppCloud::class)->sendTemplate(
                    (string) $notification->phone, $template['name'], WhatsAppCloud::language(), LoyaltyWhatsApp::params($notification),
                );
            } else {
                [$address, $name] = StoreMailer::from();
                StoreMailer::mailer()->to($notification->email, $notification->customer?->name)
                    ->send(new LoyaltyEmail($notification, $address, $name));
            }
            $notification->forceFill([
                'status' => LoyaltyNotification::STATUS_SENT, 'reason' => null, 'sent_at' => now(), 'attempts' => $attempts,
                'provider_message_id' => $providerId,
            ])->save();

            return true;
        } catch (\Throwable $e) {
            Log::warning('Loyalty message failed', ['notification_id' => $notification->id, 'channel' => $notification->channel, 'error' => $e->getMessage()]);
            $notification->forceFill([
                'status'   => LoyaltyNotification::STATUS_FAILED,
                'reason'   => mb_substr($e->getMessage(), 0, 500),
                'attempts' => $attempts,
            ])->save();

            return false;
        }
    }

    /** Sends what's waiting and tries failed ones again (up to MAX_ATTEMPTS, for two days). */
    public function sendWaiting(): int
    {
        $sent = 0;
        LoyaltyNotification::with('customer')
            ->whereIn('status', [LoyaltyNotification::STATUS_PENDING, LoyaltyNotification::STATUS_FAILED])
            ->where('attempts', '<', self::MAX_ATTEMPTS)
            ->where('created_at', '>=', now()->subDays(2))
            // A pending one younger than a minute is still being sent by its sale.
            ->where(fn ($q) => $q->where('status', LoyaltyNotification::STATUS_FAILED)->orWhere('created_at', '<', now()->subMinute()))
            ->orderBy('id')
            ->limit(100)
            ->get()
            ->each(function (LoyaltyNotification $n) use (&$sent) {
                $sent += $this->send($n) ? 1 : 0;
            });

        return $sent;
    }
}
