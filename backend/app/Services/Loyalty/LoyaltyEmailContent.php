<?php

namespace App\Services\Loyalty;

use App\Models\Currency;
use App\Models\LoyaltyNotification;
use App\Models\Setting;

/**
 * What a loyalty email says, for both its HTML and plain-text versions:
 * a subject, a heading, a few sentences, and the figures in a table. The
 * figures come from what was recorded when the email was decided on, so a
 * retry later says the same thing.
 */
final class LoyaltyEmailContent
{
    public function __construct(
        public readonly string $subject,
        public readonly string $heading,
        /** @var string[] */
        public readonly array $paragraphs,
        /** @var array<int, array{0: string, 1: string}> label, value */
        public readonly array $rows,
        /** @var string[] how redeeming works */
        public readonly array $howToRedeem,
        public readonly string $storeName,
        public readonly string $customerName,
    ) {}

    public static function for(LoyaltyNotification $n): self
    {
        $d = $n->data ?? [];
        $settings = LoyaltySettings::load();
        $calc = new PointsCalculator($settings);
        $store = trim((string) Setting::get('company_name', '')) ?: config('app.name', 'Our store');
        $where = trim(($d['branch'] ?? '') !== '' && ($d['branch'] ?? '') !== $store ? "{$store} — {$d['branch']}" : $store);
        $name = trim((string) ($n->customer?->name ?? '')) ?: 'there';
        $programme = $d['programme'] ?? $settings->programmeName();
        $pts = fn ($p) => number_format((int) $p) . ' ' . ((int) $p === 1 ? 'point' : 'points');
        $balance = (int) ($d['balance_after'] ?? $n->customer?->loyalty_points ?? 0);
        $worth = $settings->redemptionEnabled() && $balance > 0 ? ' (worth ' . self::money($calc->value($balance)) . ')' : '';

        $rows = [];
        $paragraphs = [];
        switch ($n->event) {
            case LoyaltyNotification::EVENT_EARNED:
                $subject = "You earned {$pts($d['points'] ?? 0)} at {$store}";
                $heading = "You earned {$pts($d['points'] ?? 0)}";
                $paragraphs[] = "Thank you for shopping at {$where}. Here's what your purchase added to your {$programme} balance.";
                $rows = [
                    ['Receipt', (string) ($d['reference'] ?? '')],
                    ['Purchase amount', self::money((float) ($d['purchase_amount'] ?? 0))],
                    ['Points earned', '+' . number_format((int) ($d['points'] ?? 0))],
                ];
                if (! empty($d['redeemed_points'])) {
                    $rows[] = ['Points used on this purchase', '−' . number_format((int) $d['redeemed_points']) . ' (' . self::money((float) ($d['redeemed_value'] ?? 0)) . ' off)'];
                }
                $rows[] = ['Previous balance', number_format((int) ($d['balance_before'] ?? 0))];
                $rows[] = ['New balance', number_format($balance) . $worth];
                break;

            case LoyaltyNotification::EVENT_REDEEMED:
                $subject = "You used {$pts($d['points'] ?? 0)} at {$store}";
                $heading = 'Points redeemed';
                $paragraphs[] = "You used {$pts($d['points'] ?? 0)} from your {$programme} balance at {$where}, taking " . self::money((float) ($d['value'] ?? 0)) . ' off your purchase.';
                $rows = [
                    ['Receipt', (string) ($d['reference'] ?? '')],
                    ['Points used', '−' . number_format((int) ($d['points'] ?? 0))],
                    ['Value', self::money((float) ($d['value'] ?? 0))],
                    ['Previous balance', number_format((int) ($d['balance_before'] ?? 0))],
                    ['Remaining balance', number_format($balance) . $worth],
                ];
                break;

            case LoyaltyNotification::EVENT_MILESTONE:
                $subject = "You've reached {$pts($d['milestone'] ?? 0)} — your rewards are ready";
                $heading = "You've reached {$pts($d['milestone'] ?? 0)}";
                $paragraphs[] = "Your {$programme} balance is now " . number_format($balance) . " points{$worth}. "
                    . ($settings->redemptionEnabled() ? 'You can use them on your next purchase at any of our tills.' : 'Keep collecting — we\'ll let you know how to use them.');
                $paragraphs[] = 'Nothing has been taken from your balance — your points stay yours until you choose to use them.';
                $rows = [['Points balance', number_format($balance) . $worth]];
                break;

            case LoyaltyNotification::EVENT_EXPIRY:
                $date = isset($d['expires_on']) ? date('j F Y', strtotime($d['expires_on'])) : 'soon';
                $subject = "{$pts($d['points'] ?? 0)} expire on {$date}";
                $heading = 'Your points are expiring';
                $paragraphs[] = "{$pts($d['points'] ?? 0)} of your {$programme} balance expire on {$date}. Use them on a purchase before then so you don't lose them.";
                $rows = [
                    ['Expiring', number_format((int) ($d['points'] ?? 0)) . ' on ' . $date],
                    ['Points balance', number_format($balance) . $worth],
                ];
                break;

            case LoyaltyNotification::EVENT_WELCOME:
                $subject = "Welcome to {$programme}";
                $heading = "Welcome to {$programme}";
                $paragraphs[] = "You're now a member of {$programme} at {$store}. You'll earn points every time you shop with us.";
                if (! empty($d['points'])) {
                    $paragraphs[] = "To get you started, we've added a welcome bonus of {$pts($d['points'])}.";
                }
                $rows = [['Points balance', number_format($balance) . $worth]];
                break;

            case LoyaltyNotification::EVENT_BIRTHDAY:
            default:
                $subject = "Happy birthday from {$store}";
                $heading = 'Happy birthday!';
                $paragraphs[] = "Everyone at {$store} wishes you a wonderful day.";
                if (! empty($d['points'])) {
                    $paragraphs[] = "To celebrate, we've added {$pts($d['points'])} to your {$programme} balance.";
                }
                $rows = [['Points balance', number_format($balance) . $worth]];
                break;
        }

        return new self($subject, $heading, $paragraphs, $rows, self::howToRedeem($settings, $calc), $store, $name);
    }

    /** How points are spent: what one is worth and the conditions, or empty when redeeming is off. */
    public static function howToRedeem(LoyaltySettings $s, PointsCalculator $calc): array
    {
        if (! $s->redemptionEnabled()) {
            return [];
        }

        $hundred = self::money($calc->value(100));
        $lines = ["Every 100 points take {$hundred} off a purchase — just ask the cashier to use your points."];
        if ($s->minRedeemPoints() > 0) {
            $lines[] = 'You can start using points once you have ' . number_format($s->minRedeemPoints()) . '.';
        }
        if ($s->maxRedeemPoints() > 0) {
            $lines[] = 'Up to ' . number_format($s->maxRedeemPoints()) . ' points can be used on one purchase.';
        }
        if ($s->maxRedeemPercent() < 100) {
            $lines[] = 'Points can pay up to ' . rtrim(rtrim(number_format($s->maxRedeemPercent(), 2), '0'), '.') . '% of a purchase.';
        }
        if ($s->expiryMonths() > 0) {
            $lines[] = 'Points expire ' . $s->expiryMonths() . ' ' . ($s->expiryMonths() === 1 ? 'month' : 'months') . ' after they are earned.';
        }

        return $lines;
    }

    /** An amount (stored in USD) in the store's default currency. */
    public static function money(float $usd): string
    {
        $currency = Currency::where('is_default', true)->first();
        $rate = (float) ($currency->exchange_rate ?? 1) ?: 1;
        $symbol = $currency->symbol ?? (Setting::get('currency_symbol') ?: '$');

        return $symbol . number_format($usd * $rate, 2);
    }
}
