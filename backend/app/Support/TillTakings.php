<?php

namespace App\Support;

use Illuminate\Support\Collection;
use Illuminate\Support\Facades\DB;

/**
 * What went into and out of the till, worked out one way for Day End and the
 * cash-up so the cash they expect in the drawer agrees.
 *
 *  - Takings by payment method. A cash payment on older sales was stored as
 *    what the customer handed over, so the sale's change comes back off its
 *    cash: the till kept only the rest (as the reports already do).
 *  - Refunds. A refund comes off the day's sales in full, but only part of it
 *    leaves the till: what a sale was paid for with loyalty points goes back
 *    as points (the loyalty ledger records their value against the refund).
 */
class TillTakings
{
    public const METHOD_LABELS = [
        'cash'           => 'Cash',
        'card'           => 'Card',
        'mobile_money'   => 'Mobile money',
        'bank_transfer'  => 'Bank transfer',
        'loyalty_points' => 'Loyalty points',
        'credit'         => 'On account',
        'other'          => 'Other',
    ];

    /**
     * Each method's takings and how many payments made them, for sales with
     * their payments loaded.
     *
     * @return array<string, array{method: string, label: string, amount: float, payments: int}>
     */
    public static function byMethod(iterable $sales): array
    {
        $byMethod = [];
        foreach ($sales as $sale) {
            $change = (float) $sale->change_due;
            foreach ($sale->payments as $payment) {
                $amount = (float) $payment->amount;
                if ($payment->method === 'cash' && $change > 0) {
                    $kept = min($change, $amount);
                    $amount -= $kept;
                    $change -= $kept;
                }
                $method = $payment->method;
                $byMethod[$method] ??= ['method' => $method, 'label' => self::METHOD_LABELS[$method] ?? ucfirst(str_replace('_', ' ', $method)), 'amount' => 0.0, 'payments' => 0];
                $byMethod[$method]['amount'] += $amount;
                $byMethod[$method]['payments']++;
            }
        }

        uasort($byMethod, fn ($a, $b) => array_search($a['method'], array_keys(self::METHOD_LABELS)) <=> array_search($b['method'], array_keys(self::METHOD_LABELS)));

        return $byMethod;
    }

    /**
     * The Day End / cash-up columns: cash, card, mobile money, loyalty points,
     * and everything else (bank transfer, on account, other) together.
     *
     * @return array{cash: float, card: float, mobile_money: float, points: float, other: float}
     */
    public static function columns(array $byMethod): array
    {
        $take = fn (string $m) => (float) ($byMethod[$m]['amount'] ?? 0);
        $named = ['cash', 'card', 'mobile_money', 'loyalty_points'];

        return [
            'cash'         => $take('cash'),
            'card'         => $take('card'),
            'mobile_money' => $take('mobile_money'),
            'points'       => $take('loyalty_points'),
            'other'        => (float) collect($byMethod)->except($named)->sum('amount'),
        ];
    }

    /**
     * Refunds split into what went back as loyalty points and what was paid
     * out of the till. Each row needs id and amount.
     *
     * @return array{amount: float, points: float, cash: float, by_refund: Collection<int, float>}
     */
    public static function refunds(Collection $refunds): array
    {
        $points = $refunds->isEmpty() ? collect() : DB::table('loyalty_transactions')
            ->where('source', 'redemption_return')
            ->whereIn('refund_id', $refunds->pluck('id'))
            ->groupBy('refund_id')
            ->selectRaw('refund_id, SUM(amount) as value')
            ->pluck('value', 'refund_id')
            ->map(fn ($v) => (float) $v);

        $amount = (float) $refunds->sum(fn ($r) => (float) $r->amount);
        // Never more back as points than the refund itself.
        $asPoints = (float) $refunds->sum(fn ($r) => min((float) $r->amount, $points[$r->id] ?? 0.0));

        return [
            'amount'    => $amount,
            'points'    => $asPoints,
            'cash'      => $amount - $asPoints,
            'by_refund' => $refunds->mapWithKeys(fn ($r) => [$r->id => min((float) $r->amount, $points[$r->id] ?? 0.0)]),
        ];
    }
}
