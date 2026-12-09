<?php

namespace App\Services\Loyalty;

use App\Models\Branch;
use App\Models\Brand;
use App\Models\Category;
use App\Models\Product;
use App\Models\Setting;

/**
 * The loyalty programme's rules, as an administrator set them on Settings >
 * Loyalty. Each is a `loyalty_*` row in the settings table; one left unset
 * takes the default below. Money is in the base currency (USD), like every
 * price and sale amount in the POS.
 */
final class LoyaltySettings
{
    public const DEFAULTS = [
        'loyalty_enabled'                => 'false',
        'loyalty_programme_name'         => 'Rewards',
        // Earning
        'loyalty_earn_method'            => 'spend',       // spend | percentage
        'loyalty_spend_threshold'        => '10',          // every 10.00 spent …
        'loyalty_spend_points'           => '1',           // … earns 1 point
        'loyalty_percentage_rate'        => '10',          // 10% of the spend becomes reward value …
        'loyalty_points_per_currency'    => '1',           // … at 1 point per 1.00 of that value
        'loyalty_rounding'               => 'down',        // down | nearest | up
        'loyalty_min_purchase'           => '0',
        'loyalty_exclude_tax'            => 'false',
        'loyalty_earn_on_points_paid'    => 'false',
        // Off: a customer joins only when signed up (phone, date of birth, card) — never just by buying.
        'loyalty_auto_enrol'             => 'false',
        // Where and on what
        'loyalty_eligible_branches'      => '',            // ids; empty = every branch
        'loyalty_eligible_categories'    => '',            // ids; all three empty = every product
        'loyalty_eligible_brands'        => '',
        'loyalty_eligible_products'      => '',
        // Redeeming
        'loyalty_redemption_enabled'     => 'false',
        'loyalty_point_value'            => '0.01',        // 1 point = 0.01 off
        'loyalty_min_redeem_points'      => '0',
        'loyalty_max_redeem_points'      => '0',           // per sale; 0 = no limit
        'loyalty_max_redeem_percent'     => '100',         // of the sale's total
        'loyalty_card_required'          => 'false',       // points are redeemed only with the member's card scanned
        // Bonuses and expiry
        'loyalty_expiry_months'          => '0',           // 0 = points never expire
        'loyalty_expiry_warning_days'    => '14',
        'loyalty_welcome_points'         => '0',
        'loyalty_birthday_points'        => '0',
        'loyalty_milestones'             => '100,250,500,1000',
        // Which events email the customer
        'loyalty_email_earned'           => 'false',
        'loyalty_email_milestone'        => 'false',
        'loyalty_email_redeemed'         => 'false',
        'loyalty_email_expiry'           => 'false',
        'loyalty_email_welcome'          => 'false',
        'loyalty_email_birthday'         => 'false',
        // Which events WhatsApp the customer (Settings > WhatsApp connects the number)
        'loyalty_whatsapp_earned'        => 'false',
        'loyalty_whatsapp_milestone'     => 'false',
        'loyalty_whatsapp_redeemed'      => 'false',
        'loyalty_whatsapp_expiry'        => 'false',
        'loyalty_whatsapp_welcome'       => 'false',
        'loyalty_whatsapp_birthday'      => 'false',
    ];

    private const BOOLEANS = [
        'loyalty_enabled', 'loyalty_exclude_tax', 'loyalty_earn_on_points_paid', 'loyalty_auto_enrol',
        'loyalty_redemption_enabled', 'loyalty_email_earned', 'loyalty_email_milestone', 'loyalty_email_redeemed',
        'loyalty_email_expiry', 'loyalty_email_welcome', 'loyalty_email_birthday', 'loyalty_card_required',
        'loyalty_whatsapp_earned', 'loyalty_whatsapp_milestone', 'loyalty_whatsapp_redeemed',
        'loyalty_whatsapp_expiry', 'loyalty_whatsapp_welcome', 'loyalty_whatsapp_birthday',
    ];

    private const ID_LISTS = [
        'loyalty_eligible_branches'   => Branch::class,
        'loyalty_eligible_categories' => Category::class,
        'loyalty_eligible_brands'     => Brand::class,
        'loyalty_eligible_products'   => Product::class,
    ];

    private const NUMBERS = [
        'loyalty_spend_threshold', 'loyalty_spend_points', 'loyalty_percentage_rate', 'loyalty_points_per_currency',
        'loyalty_min_purchase', 'loyalty_point_value', 'loyalty_min_redeem_points', 'loyalty_max_redeem_points',
        'loyalty_max_redeem_percent', 'loyalty_expiry_months', 'loyalty_expiry_warning_days',
        'loyalty_welcome_points', 'loyalty_birthday_points',
    ];

    /** @param array<string, string> $values every key of DEFAULTS */
    private function __construct(private readonly array $values) {}

    /** The rules as saved. */
    public static function load(): self
    {
        // Unknown keys are dropped by fromArray(); '_' in LIKE matches any one character.
        $saved = Setting::where('key', 'like', 'loyalty_%')->pluck('value', 'key')->all();
        // The single rate the POS had before ("1 point per X spent") is the
        // spend threshold until one is set here.
        if (! isset($saved['loyalty_spend_threshold']) && is_numeric($legacy = Setting::get('loyalty_points_rate')) && (float) $legacy > 0) {
            $saved['loyalty_spend_threshold'] = (string) $legacy;
        }

        return self::fromArray($saved);
    }

    /** Rules from the given values over the defaults — for a preview of settings not saved yet. */
    public static function fromArray(array $values): self
    {
        $merged = self::DEFAULTS;
        foreach ($values as $key => $value) {
            if (array_key_exists($key, self::DEFAULTS) && $value !== null) {
                $merged[$key] = (string) $value;
            }
        }

        return new self($merged);
    }

    public static function isLoyaltyKey(string $key): bool
    {
        return array_key_exists($key, self::DEFAULTS);
    }

    // ── The rules ────────────────────────────────────────────────────────

    /** Switched on in Settings > Loyalty, on a site that has it (Core — see Edition). */
    public function enabled(): bool { return $this->bool('loyalty_enabled') && \App\Support\Edition::allows('loyalty'); }
    public function programmeName(): string { return trim($this->values['loyalty_programme_name']) ?: 'Rewards'; }
    public function earnMethod(): string { return $this->values['loyalty_earn_method'] === 'percentage' ? 'percentage' : 'spend'; }
    public function spendThreshold(): float { return $this->number('loyalty_spend_threshold'); }
    public function spendPoints(): int { return (int) $this->number('loyalty_spend_points'); }
    public function percentageRate(): float { return $this->number('loyalty_percentage_rate'); }
    public function pointsPerCurrency(): float { return $this->number('loyalty_points_per_currency'); }
    public function rounding(): string { return in_array($r = $this->values['loyalty_rounding'], ['down', 'nearest', 'up'], true) ? $r : 'down'; }
    public function minPurchase(): float { return $this->number('loyalty_min_purchase'); }
    public function excludeTax(): bool { return $this->bool('loyalty_exclude_tax'); }
    public function earnOnPointsPaid(): bool { return $this->bool('loyalty_earn_on_points_paid'); }
    public function autoEnrol(): bool { return $this->bool('loyalty_auto_enrol'); }

    public function redemptionEnabled(): bool { return $this->enabled() && $this->bool('loyalty_redemption_enabled') && $this->pointValue() > 0; }
    public function pointValue(): float { return $this->number('loyalty_point_value'); }
    public function minRedeemPoints(): int { return (int) $this->number('loyalty_min_redeem_points'); }
    public function maxRedeemPoints(): int { return (int) $this->number('loyalty_max_redeem_points'); }
    public function maxRedeemPercent(): float { return min(100.0, max(0.0, $this->number('loyalty_max_redeem_percent'))); }
    public function cardRequired(): bool { return $this->bool('loyalty_card_required'); }

    public function expiryMonths(): int { return (int) $this->number('loyalty_expiry_months'); }
    public function expiryWarningDays(): int { return (int) $this->number('loyalty_expiry_warning_days'); }
    public function welcomePoints(): int { return (int) $this->number('loyalty_welcome_points'); }
    public function birthdayPoints(): int { return (int) $this->number('loyalty_birthday_points'); }

    /** @return int[] ascending */
    public function milestones(): array
    {
        $list = array_filter(array_map('intval', self::splitList($this->values['loyalty_milestones'])), fn ($m) => $m > 0);
        $list = array_values(array_unique($list));
        sort($list);

        return $list;
    }

    /** Whether the event (earned, milestone, redeemed, expiry_warning, welcome, birthday) emails the customer. */
    public function emails(string $event): bool
    {
        return $this->sendsBy($event, 'email');
    }

    /** Whether the event messages the customer this way (email or whatsapp). */
    public function sendsBy(string $event, string $channel): bool
    {
        $key = "loyalty_{$channel}_" . ($event === 'expiry_warning' ? 'expiry' : $event);

        return $this->enabled() && array_key_exists($key, $this->values) && $this->bool($key);
    }

    /** @return string[] the ways (whatsapp, email) the event messages the customer */
    public function channels(string $event): array
    {
        return array_values(array_filter(['whatsapp', 'email'], fn ($c) => $this->sendsBy($event, $c)));
    }

    /** @return int[] */
    public function ids(string $key): array
    {
        return array_values(array_unique(array_filter(array_map('intval', self::splitList($this->values[$key] ?? '')))));
    }

    public function branchEligible(?int $branchId): bool
    {
        $branches = $this->ids('loyalty_eligible_branches');

        return ! $branches || ($branchId !== null && in_array($branchId, $branches, true));
    }

    /** Whether points are earned on this product: every product, unless some products, categories or brands are picked. */
    public function productEligible(?Product $product): bool
    {
        $products   = $this->ids('loyalty_eligible_products');
        $categories = $this->ids('loyalty_eligible_categories');
        $brands     = $this->ids('loyalty_eligible_brands');
        if (! $products && ! $categories && ! $brands) {
            return true;
        }
        if (! $product) {
            return false;
        }

        return in_array((int) $product->id, $products, true)
            || ($product->category_id && in_array((int) $product->category_id, $categories, true))
            || ($product->brand_id && in_array((int) $product->brand_id, $brands, true));
    }

    /** Expiry date for points credited now, or null when points don't expire. */
    public function expiryFor(\DateTimeInterface $from): ?\Illuminate\Support\Carbon
    {
        $months = $this->expiryMonths();

        return $months > 0 ? \Illuminate\Support\Carbon::instance($from)->addMonthsNoOverflow($months) : null;
    }

    /** Every rule, typed, for the till and the Settings page. */
    public function toArray(): array
    {
        return [
            'enabled'             => $this->enabled(),
            'programme_name'      => $this->programmeName(),
            'earn_method'         => $this->earnMethod(),
            'spend_threshold'     => $this->spendThreshold(),
            'spend_points'        => $this->spendPoints(),
            'percentage_rate'     => $this->percentageRate(),
            'points_per_currency' => $this->pointsPerCurrency(),
            'rounding'            => $this->rounding(),
            'min_purchase'        => $this->minPurchase(),
            'exclude_tax'         => $this->excludeTax(),
            'earn_on_points_paid' => $this->earnOnPointsPaid(),
            'auto_enrol'          => $this->autoEnrol(),
            'eligible_branches'   => $this->ids('loyalty_eligible_branches'),
            'eligible_categories' => $this->ids('loyalty_eligible_categories'),
            'eligible_brands'     => $this->ids('loyalty_eligible_brands'),
            'eligible_products'   => $this->ids('loyalty_eligible_products'),
            'redemption_enabled'  => $this->redemptionEnabled(),
            'point_value'         => $this->pointValue(),
            'min_redeem_points'   => $this->minRedeemPoints(),
            'max_redeem_points'   => $this->maxRedeemPoints(),
            'max_redeem_percent'  => $this->maxRedeemPercent(),
            'card_required'       => $this->cardRequired(),
            'expiry_months'       => $this->expiryMonths(),
            'expiry_warning_days' => $this->expiryWarningDays(),
            'welcome_points'      => $this->welcomePoints(),
            'birthday_points'     => $this->birthdayPoints(),
            'milestones'          => $this->milestones(),
        ];
    }

    // ── Saving ───────────────────────────────────────────────────────────

    /**
     * The loyalty settings in a save, tidied to how they're stored: switches
     * as 'true'/'false', numbers with a dot, id lists sorted without repeats.
     */
    public static function normalize(array $changes): array
    {
        foreach ($changes as $key => $value) {
            if (! self::isLoyaltyKey($key)) {
                continue;
            }
            if (in_array($key, self::BOOLEANS, true)) {
                $changes[$key] = filter_var($value, FILTER_VALIDATE_BOOLEAN) ? 'true' : 'false';
            } elseif (in_array($key, self::NUMBERS, true)) {
                $changes[$key] = str_replace(',', '.', trim((string) $value));
            } elseif (array_key_exists($key, self::ID_LISTS)) {
                $ids = array_values(array_unique(array_filter(array_map('intval', self::splitList((string) $value)))));
                sort($ids);
                $changes[$key] = implode(',', $ids);
            } elseif ($key === 'loyalty_milestones') {
                // Tidied only when every entry is a whole number — otherwise
                // kept as typed, for validate() to say what's wrong with it.
                $list = self::splitList((string) $value);
                if (! array_filter($list, fn ($m) => ! preg_match('/^\d+$/', $m))) {
                    $list = array_values(array_unique(array_map('intval', $list)));
                    sort($list);
                }
                $changes[$key] = implode(',', $list);
            } else {
                $changes[$key] = trim((string) $value);
            }
        }

        return $changes;
    }

    /**
     * What's wrong with these rules (the saved ones with the changes laid
     * over them), as messages keyed by setting — empty when they can be saved.
     *
     * @param array<string, string> $values
     * @return array<string, string>
     */
    public static function validate(array $values): array
    {
        $s = self::fromArray($values);
        $v = $s->values;
        $errors = [];
        $number = fn (string $key) => is_numeric($v[$key]) ? (float) $v[$key] : null;
        $whole = function (string $key, int $max, string $label) use ($v, &$errors) {
            if (! preg_match('/^\d+$/', $v[$key]) || (int) $v[$key] > $max) {
                $errors[$key] = "{$label} must be a whole number from 0 to " . number_format($max) . '.';
            }
        };

        if (! in_array($v['loyalty_earn_method'], ['spend', 'percentage'], true)) {
            $errors['loyalty_earn_method'] = 'Pick how points are earned: per amount spent, or a percentage of the spend.';
        }
        if (mb_strlen($v['loyalty_programme_name']) > 60) {
            $errors['loyalty_programme_name'] = 'The programme name can be up to 60 characters.';
        }
        if ($s->earnMethod() === 'spend') {
            if (($t = $number('loyalty_spend_threshold')) === null || $t <= 0 || $t > 1000000) {
                $errors['loyalty_spend_threshold'] = 'Amount spent per award must be more than 0.';
            }
            if (! preg_match('/^\d+$/', $v['loyalty_spend_points']) || (int) $v['loyalty_spend_points'] < 1 || (int) $v['loyalty_spend_points'] > 100000) {
                $errors['loyalty_spend_points'] = 'Points awarded must be a whole number of 1 or more.';
            }
        } else {
            if (($r = $number('loyalty_percentage_rate')) === null || $r <= 0 || $r > 100) {
                $errors['loyalty_percentage_rate'] = 'The percentage of the spend must be more than 0 and at most 100.';
            }
            if (($p = $number('loyalty_points_per_currency')) === null || $p <= 0 || $p > 100000) {
                $errors['loyalty_points_per_currency'] = 'Points per 1.00 of reward value must be more than 0.';
            }
        }
        if (! in_array($v['loyalty_rounding'], ['down', 'nearest', 'up'], true)) {
            $errors['loyalty_rounding'] = 'Rounding must be down, nearest or up.';
        }
        if (($m = $number('loyalty_min_purchase')) === null || $m < 0) {
            $errors['loyalty_min_purchase'] = 'Minimum qualifying purchase must be 0 or more.';
        }
        if (($pv = $number('loyalty_point_value')) === null || $pv < 0 || $pv > 1000) {
            $errors['loyalty_point_value'] = 'The value of one point must be from 0 to 1,000.';
        } elseif ($s->bool('loyalty_redemption_enabled') && $pv <= 0) {
            $errors['loyalty_point_value'] = 'Give a point a value above 0 to let customers redeem them.';
        }
        $whole('loyalty_min_redeem_points', 10000000, 'Minimum points to redeem');
        $whole('loyalty_max_redeem_points', 10000000, 'Maximum points per sale');
        if (! isset($errors['loyalty_min_redeem_points'], $errors['loyalty_max_redeem_points'])
            && (int) $v['loyalty_max_redeem_points'] > 0 && (int) $v['loyalty_min_redeem_points'] > (int) $v['loyalty_max_redeem_points']) {
            $errors['loyalty_max_redeem_points'] = 'Maximum points per sale can\'t be below the minimum to redeem.';
        }
        if (($pc = $number('loyalty_max_redeem_percent')) === null || $pc <= 0 || $pc > 100) {
            $errors['loyalty_max_redeem_percent'] = 'The most of a sale points can pay must be more than 0% and at most 100%.';
        }
        $whole('loyalty_expiry_months', 120, 'Expiry (months)');
        $whole('loyalty_expiry_warning_days', 365, 'Days of warning before points expire');
        $whole('loyalty_welcome_points', 1000000, 'Welcome bonus');
        $whole('loyalty_birthday_points', 1000000, 'Birthday bonus');

        $milestones = self::splitList($v['loyalty_milestones']);
        if (count($milestones) > 12 || array_filter($milestones, fn ($m) => ! preg_match('/^\d+$/', $m) || (int) $m < 1)) {
            $errors['loyalty_milestones'] = 'Milestones are up to 12 whole numbers of points, separated by commas — like 100, 250, 500.';
        }

        foreach (self::ID_LISTS as $key => $model) {
            $ids = $s->ids($key);
            if ($ids && $model::whereIn('id', $ids)->count() !== count($ids)) {
                $errors[$key] = 'Some of the picked items no longer exist — pick them again.';
            }
        }

        return $errors;
    }

    // ── Helpers ──────────────────────────────────────────────────────────

    private function bool(string $key): bool
    {
        return filter_var($this->values[$key] ?? false, FILTER_VALIDATE_BOOLEAN);
    }

    private function number(string $key): float
    {
        $value = str_replace(',', '.', (string) ($this->values[$key] ?? ''));

        return is_numeric($value) ? (float) $value : (float) self::DEFAULTS[$key];
    }

    /** @return string[] */
    private static function splitList(string $value): array
    {
        return array_values(array_filter(array_map('trim', preg_split('/[\s,;]+/', $value) ?: []), fn ($x) => $x !== ''));
    }
}
