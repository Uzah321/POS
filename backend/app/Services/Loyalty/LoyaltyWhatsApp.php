<?php

namespace App\Services\Loyalty;

use App\Models\Branch;
use App\Models\LoyaltyNotification;
use App\Models\Setting;

/**
 * The WhatsApp message templates loyalty messages are sent with, and what
 * fills each one's blanks. A business has to have a template approved by Meta
 * before it can message a customer, so these are submitted to Meta from
 * Settings > WhatsApp (in the store's template language) and sent by name.
 *
 * Meta's rules for a template: blanks are {{1}}, {{2}}… in order, never at the
 * very start or end, never two side by side; a blank's value has no new lines.
 * Change a template's words and it has to be submitted (and approved) again
 * under a new name — so the names carry a version.
 */
final class LoyaltyWhatsApp
{
    public const FOOTER = 'Reply STOP to stop these messages';

    /**
     * Each event's template: name, Meta category, body, and example values
     * (Meta's reviewers see these).
     *
     * @return array<string, array{name: string, category: string, body: string, example: string[]}>
     */
    public static function templates(): array
    {
        return [
            LoyaltyNotification::EVENT_WELCOME => [
                'name' => 'loyalty_welcome_v1',
                'category' => 'UTILITY',
                'body' => "Hi {{1}}, welcome to {{2}} at {{3}}! You now earn points every time you shop with us, and your balance is {{4}} points. Show your loyalty card at the till each time you shop.",
                'example' => ['Rudo', 'Rewards', 'Empire Meats', '50'],
            ],
            LoyaltyNotification::EVENT_EARNED => [
                'name' => 'loyalty_points_earned_v1',
                'category' => 'UTILITY',
                'body' => "Hi {{1}}, thank you for shopping at {{2}}. Receipt {{3}} earned you {{4}} points, and your balance is now {{5}} points.",
                'example' => ['Rudo', 'Empire Meats', 'INV-20261130-0042', '12', '262'],
            ],
            LoyaltyNotification::EVENT_REDEEMED => [
                'name' => 'loyalty_points_redeemed_v1',
                'category' => 'UTILITY',
                'body' => "Hi {{1}}, you used {{2}} points at {{3}}, taking {{4}} off receipt {{5}}. Your balance is now {{6}} points.",
                'example' => ['Rudo', '200', 'Empire Meats', '$2.00', 'INV-20261130-0042', '62'],
            ],
            LoyaltyNotification::EVENT_MILESTONE => [
                'name' => 'loyalty_milestone_v1',
                'category' => 'UTILITY',
                'body' => "Hi {{1}}, your points balance at {{2}} has reached {{3}} points. {{4}} Thank you for shopping with us.",
                'example' => ['Rudo', 'Empire Meats', '500', 'You can use them on your next purchase.'],
            ],
            LoyaltyNotification::EVENT_EXPIRY => [
                'name' => 'loyalty_points_expiring_v1',
                'category' => 'UTILITY',
                'body' => "Hi {{1}}, {{2}} of your points at {{3}} expire on {{4}}. Use them on a purchase before then so you don't lose them. Your balance is {{5}} points.",
                'example' => ['Rudo', '120', 'Empire Meats', '14 December 2026', '262'],
            ],
            LoyaltyNotification::EVENT_BIRTHDAY => [
                'name' => 'loyalty_birthday_v1',
                'category' => 'MARKETING',
                'body' => "Happy birthday, {{1}}! Everyone at {{2}} wishes you a wonderful day. {{3}} Thank you for being one of our valued customers.",
                'example' => ['Rudo', 'Empire Meats', "To celebrate, we've added 50 points to your balance."],
            ],
        ];
    }

    /** @return array{name: string, category: string, body: string, example: string[]} */
    public static function templateFor(string $event): array
    {
        return self::templates()[$event] ?? self::templates()[LoyaltyNotification::EVENT_BIRTHDAY];
    }

    /** A template as Meta's "create template" call takes it. */
    public static function definition(string $event, string $language): array
    {
        $t = self::templateFor($event);

        return [
            'name' => $t['name'],
            'language' => $language,
            'category' => $t['category'],
            'components' => [
                ['type' => 'BODY', 'text' => $t['body'], 'example' => ['body_text' => [$t['example']]]],
                ['type' => 'FOOTER', 'text' => self::FOOTER],
            ],
        ];
    }

    /** The words that fill this message's blanks, in order — from what was recorded when it was decided on. */
    public static function params(LoyaltyNotification $n): array
    {
        $d = $n->data ?? [];
        $settings = LoyaltySettings::load();
        $calc = new PointsCalculator($settings);
        $store = trim((string) Setting::get('company_name', '')) ?: config('app.name', 'our store');
        // The branch only when there's more than one to tell apart.
        $where = ($d['branch'] ?? '') !== '' && $d['branch'] !== $store && Branch::where('is_active', true)->count() > 1
            ? "{$store}, {$d['branch']}" : $store;
        $first = self::firstName((string) ($n->customer?->name ?? ''));
        $programme = $d['programme'] ?? $settings->programmeName();
        $num = fn ($v) => number_format((int) $v);
        $balance = $num($d['balance_after'] ?? $n->customer?->loyalty_points ?? 0);

        return match ($n->event) {
            LoyaltyNotification::EVENT_WELCOME   => [$first, $programme, $store, $balance],
            LoyaltyNotification::EVENT_EARNED    => [$first, $where, (string) ($d['reference'] ?? '-'), $num($d['points'] ?? 0), $balance],
            LoyaltyNotification::EVENT_REDEEMED  => [$first, $num($d['points'] ?? 0), $where, LoyaltyEmailContent::money((float) ($d['value'] ?? 0)), (string) ($d['reference'] ?? '-'), $balance],
            LoyaltyNotification::EVENT_MILESTONE => [$first, $store, $num($d['milestone'] ?? 0),
                $settings->redemptionEnabled()
                    ? 'You can use them on your next purchase — worth ' . LoyaltyEmailContent::money($calc->value((int) ($d['balance_after'] ?? 0))) . '.'
                    : "Keep collecting — we'll let you know how to use them."],
            LoyaltyNotification::EVENT_EXPIRY    => [$first, $num($d['points'] ?? 0), $store,
                isset($d['expires_on']) ? date('j F Y', strtotime($d['expires_on'])) : 'soon', $balance],
            default                              => [$first, $store,
                ! empty($d['points'])
                    ? "To celebrate, we've added " . $num($d['points']) . ' points to your balance.'
                    : 'We look forward to seeing you soon.'],
        };
    }

    /** Sample values, for a test message from Settings. */
    public static function exampleParams(string $event): array
    {
        $params = self::templateFor($event)['example'];
        $store = trim((string) Setting::get('company_name', ''));
        if ($store !== '') {
            $params = array_map(fn ($p) => $p === 'Empire Meats' ? $store : $p, $params);
        }

        return $params;
    }

    private static function firstName(string $name): string
    {
        $first = trim(strtok(trim($name), ' ') ?: '');

        return $first !== '' ? $first : 'there';
    }
}
