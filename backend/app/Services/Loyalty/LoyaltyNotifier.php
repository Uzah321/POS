<?php

namespace App\Services\Loyalty;

use App\Mail\LoyaltyEmail;
use App\Models\Customer;
use App\Models\LoyaltyNotification;
use App\Support\StoreMailer;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Log;

use function Illuminate\Support\defer;

/**
 * Loyalty emails. Each one is first recorded (inside the transaction that
 * caused it, so it exists exactly when the points change does), under a key
 * naming its event — recording the same key again does nothing, which is what
 * stops a customer getting the same email twice. It's sent once the
 * transaction has committed and the till has had its answer, so a slow or
 * unreachable mail server never holds up or fails a sale. One that fails is
 * tried again by `loyalty:send-emails` (every few minutes, see routes/console.php).
 *
 * No email address, the customer opted out, or email not set up: the email
 * is recorded as skipped, with why, and nothing else happens.
 */
final class LoyaltyNotifier
{
    public const MAX_ATTEMPTS = 3;

    public function __construct(private readonly LoyaltySettings $settings) {}

    public function record(Customer $customer, string $event, string $key, array $data, ?int $transactionId = null, ?int $saleId = null): ?LoyaltyNotification
    {
        if (! $this->settings->emails($event) || LoyaltyNotification::where('unique_key', $key)->exists()) {
            return null;
        }

        $email = trim((string) $customer->email);
        [$status, $reason] = match (true) {
            $email === '' || ! filter_var($email, FILTER_VALIDATE_EMAIL) => [LoyaltyNotification::STATUS_SKIPPED, 'No email address on the customer'],
            ! $customer->loyalty_emails                                  => [LoyaltyNotification::STATUS_SKIPPED, 'The customer opted out of loyalty emails'],
            ! StoreMailer::configured()                                  => [LoyaltyNotification::STATUS_SKIPPED, 'Email is not set up (Settings > Email)'],
            default                                                      => [LoyaltyNotification::STATUS_PENDING, null],
        };

        $notification = LoyaltyNotification::create([
            'customer_id'            => $customer->id,
            'loyalty_transaction_id' => $transactionId,
            'sale_id'                => $saleId,
            'event'                  => $event,
            'unique_key'             => $key,
            'email'                  => $email !== '' ? $email : null,
            'status'                 => $status,
            'reason'                 => $reason,
            'data'                   => $data + ['programme' => $this->settings->programmeName()],
        ]);

        if ($status === LoyaltyNotification::STATUS_PENDING) {
            $id = $notification->id;
            DB::afterCommit(fn () => defer(fn () => $this->sendById($id)));
        }

        return $notification;
    }

    public function sendById(int $id): void
    {
        $notification = LoyaltyNotification::with('customer')->find($id);
        if ($notification) {
            $this->send($notification);
        }
    }

    /** Sends one email now; on failure it's left to try again, up to MAX_ATTEMPTS. */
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

        try {
            [$address, $name] = StoreMailer::from();
            StoreMailer::mailer()->to($notification->email, $notification->customer?->name)
                ->send(new LoyaltyEmail($notification, $address, $name));
            $notification->forceFill(['status' => LoyaltyNotification::STATUS_SENT, 'reason' => null, 'sent_at' => now(), 'attempts' => $notification->attempts + 1])->save();

            return true;
        } catch (\Throwable $e) {
            Log::warning('Loyalty email failed', ['notification_id' => $notification->id, 'error' => $e->getMessage()]);
            $notification->forceFill([
                'status'   => LoyaltyNotification::STATUS_FAILED,
                'reason'   => mb_substr($e->getMessage(), 0, 500),
                'attempts' => $notification->attempts + 1,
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
