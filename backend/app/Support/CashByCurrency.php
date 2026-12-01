<?php

namespace App\Support;

use App\Models\Currency;
use App\Models\SalePayment;
use Illuminate\Support\Collection;

/**
 * The cash a drawer (a cashier's shift) or a branch's day should hold in each
 * currency, and how it compares with what was counted.
 *
 * Each currency is reconciled on its own, in its own money:
 *   expected = cash taken in it − cash refunded in it − exchanged out of it + exchanged into it
 *              − expenses paid out of the drawer in it
 * and only then added up in the base currency (USD), every currency at the
 * same rate, so a rate change during the day doesn't show up as cash missing.
 * Sales totals are untouched: exchanges only move cash between currencies.
 *
 * A payment records the currency the till took it in (units per 1 USD); one
 * made before currencies were recorded counts as USD. A refund goes back in
 * the currency its sale was paid in, at that sale's rate.
 */
class CashByCurrency
{
    /**
     * Each currency's cash movements and the cash expected, in that currency.
     *
     * @param iterable   $sales        sales with their payments loaded
     * @param Collection $refunds      rows with id, amount, sale_id
     * @param Collection $refundPoints refund id => the part given back as loyalty points (base), from TillTakings::refunds()
     * @param Collection $exchanges    CurrencyExchange records that count (not voided)
     * @param Collection|null $paidOut Expense records paid from this drawer (paid_from 'till')
     * @return array{lines: array<string, array>, unrecorded: int}
     */
    public static function expected(iterable $sales, Collection $refunds, Collection $refundPoints, Collection $exchanges, ?Collection $paidOut = null): array
    {
        $lines = [];
        $line = function (string $code) use (&$lines) {
            $lines[$code] ??= ['code' => $code, 'cash_in' => 0.0, 'refunds_out' => 0.0, 'exchanged_out' => 0.0, 'exchanged_in' => 0.0, 'paid_out' => 0.0, 'payment_rate' => null];
        };

        $unrecorded = 0;
        foreach ($sales as $sale) {
            $change = (float) $sale->change_due;
            $missing = false;
            foreach ($sale->payments as $payment) {
                if ($payment->method === 'loyalty_points') {
                    continue;
                }
                $missing = $missing || ! $payment->currency_code;
                if ($payment->method !== 'cash') {
                    continue;
                }
                // Older sales stored the cash handed over; the change went back out.
                $amount = (float) $payment->amount;
                if ($change > 0) {
                    $kept = min($change, $amount);
                    $amount -= $kept;
                    $change -= $kept;
                }
                [$code, $rate] = self::currencyOf($payment);
                $line($code);
                $lines[$code]['cash_in'] += $amount * $rate;
                $lines[$code]['payment_rate'] = $rate;
            }
            $unrecorded += $missing ? 1 : 0;
        }

        // A refund's cash goes back in the currency its sale was paid in.
        $paidIn = self::saleCurrencies($refunds->pluck('sale_id')->filter()->unique()->values());
        foreach ($refunds as $refund) {
            $cash = (float) $refund->amount - (float) ($refundPoints[$refund->id] ?? 0);
            if ($cash <= 0) {
                continue;
            }
            [$code, $rate] = $paidIn[$refund->sale_id] ?? [Currency::BASE, 1.0];
            $line($code);
            $lines[$code]['refunds_out'] += $cash * $rate;
        }

        foreach ($exchanges as $exchange) {
            $line($exchange->from_currency);
            $line($exchange->to_currency);
            $lines[$exchange->from_currency]['exchanged_out'] += (float) $exchange->from_amount;
            $lines[$exchange->to_currency]['exchanged_in'] += (float) $exchange->to_amount;
        }

        // An expense paid from the drawer, in the currency the cash went out in.
        foreach ($paidOut ?? [] as $expense) {
            $code = $expense->paid_currency ?: Currency::BASE;
            $line($code);
            $lines[$code]['paid_out'] += $expense->paidAmount();
        }

        foreach ($lines as &$l) {
            foreach (['cash_in', 'refunds_out', 'exchanged_out', 'exchanged_in', 'paid_out'] as $k) {
                $l[$k] = round($l[$k], 2);
            }
            $l['expected'] = round($l['cash_in'] - $l['refunds_out'] - $l['exchanged_out'] + $l['exchanged_in'] - $l['paid_out'], 2);
        }
        unset($l);

        return ['lines' => $lines, 'unrecorded' => $unrecorded];
    }

    /**
     * Expected and counted side by side for every currency that moved or is
     * in use, and the totals in the base currency.
     *
     * @param array<string, array>     $expected lines from expected()
     * @param array<string, float>|null $counted  currency code => counted (null: not counted yet)
     * @param array<string, float>|null $rates    rates to add up with (null: the system's rates now)
     * @return array{lines: list<array>, expected_base: float, counted_base: ?float, variance_base: ?float}
     */
    public static function reconcile(array $expected, ?array $counted, ?array $rates = null): array
    {
        $currencies = Currency::all()->keyBy('code');
        $codes = collect(array_keys($expected))
            ->merge($currencies->where('is_active', true)->keys())
            ->merge(array_keys($counted ?? []))
            ->unique()
            ->sortBy(fn ($code) => [$code === Currency::BASE ? 0 : 1, $code])
            ->values();

        $lines = [];
        $totals = ['expected' => 0.0, 'counted' => 0.0];
        foreach ($codes as $code) {
            $e = ($expected[$code] ?? []) + ['cash_in' => 0.0, 'refunds_out' => 0.0, 'exchanged_out' => 0.0, 'exchanged_in' => 0.0, 'paid_out' => 0.0, 'expected' => 0.0, 'payment_rate' => null];
            $rate = (float) ($rates[$code] ?? ($code === Currency::BASE ? 1 : ($currencies[$code]->exchange_rate ?? $e['payment_rate'] ?? 1)));
            $rate = $rate > 0 ? $rate : 1.0;
            $count = $counted === null ? null : round((float) ($counted[$code] ?? 0), 2);

            $lines[] = [
                'code'          => $code,
                'symbol'        => $currencies[$code]->symbol ?? $code,
                'rate'          => $rate,
                'cash_in'       => $e['cash_in'],
                'refunds_out'   => $e['refunds_out'],
                'exchanged_out' => $e['exchanged_out'],
                'exchanged_in'  => $e['exchanged_in'],
                'paid_out'      => $e['paid_out'],
                'expected'      => $e['expected'],
                'counted'       => $count,
                'variance'      => $count === null ? null : round($count - $e['expected'], 2),
                'expected_base' => $e['expected'] / $rate,
                'counted_base'  => $count === null ? null : $count / $rate,
                'variance_base' => $count === null ? null : ($count - $e['expected']) / $rate,
            ];
            $totals['expected'] += $e['expected'] / $rate;
            $totals['counted'] += ($count ?? 0) / $rate;
        }

        return [
            'lines'         => $lines,
            'expected_base' => $totals['expected'],
            'counted_base'  => $counted === null ? null : $totals['counted'],
            'variance_base' => $counted === null ? null : $totals['counted'] - $totals['expected'],
        ];
    }

    /**
     * Takings by payment method and currency: each in the currency it was
     * taken in, and in the base currency as recorded. Loyalty points have no
     * currency.
     *
     * @return list<array{method: string, label: string, currency: ?string, amount: float, base: float, payments: int}>
     */
    public static function payments(iterable $sales): array
    {
        $rows = [];
        foreach ($sales as $sale) {
            $change = (float) $sale->change_due;
            foreach ($sale->payments as $payment) {
                $base = (float) $payment->amount;
                if ($payment->method === 'cash' && $change > 0) {
                    $kept = min($change, $base);
                    $base -= $kept;
                    $change -= $kept;
                }
                [$code, $rate] = $payment->method === 'loyalty_points' ? [null, 1.0] : self::currencyOf($payment);
                $key = $payment->method . '|' . $code;
                $rows[$key] ??= [
                    'method'   => $payment->method,
                    'label'    => TillTakings::METHOD_LABELS[$payment->method] ?? ucfirst(str_replace('_', ' ', $payment->method)),
                    'currency' => $code,
                    'amount'   => 0.0,
                    'base'     => 0.0,
                    'payments' => 0,
                ];
                $rows[$key]['amount'] += $base * $rate;
                $rows[$key]['base'] += $base;
                $rows[$key]['payments']++;
            }
        }

        $order = array_keys(TillTakings::METHOD_LABELS);
        $rows = array_values($rows);
        usort($rows, fn ($a, $b) => [array_search($a['method'], $order), $a['currency'] === Currency::BASE ? 0 : 1, $a['currency']]
            <=> [array_search($b['method'], $order), $b['currency'] === Currency::BASE ? 0 : 1, $b['currency']]);

        return array_map(fn ($r) => ['amount' => round($r['amount'], 2)] + $r, $rows);
    }

    /** A payment's currency and rate; one recorded before currencies were is USD. */
    private static function currencyOf($payment): array
    {
        return $payment->currency_code
            ? [$payment->currency_code, (float) ($payment->exchange_rate ?: 1)]
            : [Currency::BASE, 1.0];
    }

    /** The currency each sale was paid in (its cash payment's, else its first payment's) — where its refund goes back in. */
    private static function saleCurrencies(Collection $saleIds): array
    {
        if ($saleIds->isEmpty()) {
            return [];
        }

        return SalePayment::whereIn('sale_id', $saleIds)
            ->where('method', '!=', 'loyalty_points')
            ->orderBy('id')
            ->get(['sale_id', 'method', 'currency_code', 'exchange_rate'])
            ->groupBy('sale_id')
            ->map(fn ($payments) => self::currencyOf($payments->firstWhere('method', 'cash') ?? $payments->first()))
            ->all();
    }
}
