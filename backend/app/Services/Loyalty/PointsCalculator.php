<?php

namespace App\Services\Loyalty;

/**
 * The programme's arithmetic, in whole cents so rounding comes out the same
 * every time. Points are whole numbers.
 *
 * Earning, by spend:      every full threshold spent earns its points.
 *                         Spending 25.00 at "10.00 earns 1 point" earns 2.
 * Earning, by percentage: a percentage of the spend becomes reward value, and
 *                         that value turns into points at the conversion rate.
 *                         25.00 at 10% is 2.50 of value; at 1 point per 1.00
 *                         that's 2.5 points, rounded as configured (down: 2).
 * The percentage is how much of the spend becomes points — not a discount.
 * What a point is worth when it's spent is the separate redemption value.
 */
final class PointsCalculator
{
    private const EPSILON = 1e-9;

    public function __construct(private readonly LoyaltySettings $settings) {}

    /**
     * An amount in whole cents, half a cent rounding up. Rounded to 4 places
     * first so float noise can't tip it: 1.005 × 100 is 100.49999…, which is
     * 100.5 to 4 places, so 101 cents.
     */
    public static function cents(float $amount): int
    {
        return (int) round(round($amount * 100, 4), 0, PHP_ROUND_HALF_UP);
    }

    /** Points earned on an amount that qualifies (in the base currency). */
    public function pointsFor(float $eligibleAmount): int
    {
        $cents = self::cents($eligibleAmount);
        if ($cents <= 0 || $cents < self::cents($this->settings->minPurchase())) {
            return 0;
        }

        if ($this->settings->earnMethod() === 'spend') {
            $threshold = self::cents($this->settings->spendThreshold());

            return $threshold > 0 ? intdiv($cents, $threshold) * max(0, $this->settings->spendPoints()) : 0;
        }

        // cents × rate% gives the reward value in cents; ÷ 100 in currency; × points per 1.00.
        $raw = $cents * $this->settings->percentageRate() / 100 / 100 * $this->settings->pointsPerCurrency();

        return max(0, match ($this->settings->rounding()) {
            'up'      => (int) ceil($raw - self::EPSILON),
            'nearest' => (int) floor($raw + 0.5 + self::EPSILON),
            default   => (int) floor($raw + self::EPSILON),
        });
    }

    /** What these points take off a sale, in cents. */
    public function valueCents(int $points): int
    {
        return (int) round(round($points * $this->settings->pointValue() * 100, 4), 0, PHP_ROUND_HALF_UP);
    }

    public function value(int $points): float
    {
        return $this->valueCents($points) / 100;
    }

    /**
     * The most points a customer with this balance can spend on a sale of
     * this total: their balance, the per-sale limit, and the share of the sale
     * points may pay — 0 when that's below the minimum to redeem.
     */
    public function maxRedeemable(int $balance, float $saleTotal): int
    {
        $pointCents = $this->settings->pointValue() * 100;
        if ($balance <= 0 || $pointCents <= 0) {
            return 0;
        }

        $capCents = (int) floor(self::cents($saleTotal) * $this->settings->maxRedeemPercent() / 100 + self::EPSILON);
        $max = min($balance, (int) floor($capCents / $pointCents + self::EPSILON));
        if ($this->settings->maxRedeemPoints() > 0) {
            $max = min($max, $this->settings->maxRedeemPoints());
        }

        return $max >= max(1, $this->settings->minRedeemPoints()) ? $max : 0;
    }
}
