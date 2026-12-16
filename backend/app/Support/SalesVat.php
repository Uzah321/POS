<?php

namespace App\Support;

/**
 * The VAT in what was sold over a period — the figure behind every "VAT
 * total" (dashboard, Financial Report, Reports, Day End), so they agree.
 *
 * Prices include VAT, so this is the part of the takings that is VAT, as each
 * sale recorded it when it was made; a shop with Enable Tax off has none. A
 * refund takes its share of the line's VAT back off, on the day of the refund
 * (as it does the sales).
 *
 * It is the VAT on sales only: VAT the shop paid its own suppliers isn't
 * recorded anywhere, so it isn't taken off.
 *
 * The shop collects this for ZIMRA rather than keeping it, so every report
 * takes `total` off its Net Profit. Gross Profit still has it in, as sales do.
 */
final class SalesVat
{
    /**
     * The VAT in a set of refund_items joined to their sale_items. The 1.0
     * keeps SQLite from dividing whole numbers as integers.
     */
    public const REFUNDED_SQL = 'COALESCE(SUM(CASE WHEN sale_items.total > 0 '
        . 'THEN refund_items.amount * 1.0 * sale_items.tax_amount / sale_items.total ELSE 0 END), 0)';

    /**
     * @param float $inSales      VAT in the period's sales
     * @param float $inRefunds    VAT in what was refunded in the period
     * @param float $takings      what customers paid less what was refunded, VAT included
     * @return array{sales: float, refunds: float, total: float, net_sales: float}
     */
    public static function figures(float $inSales, float $inRefunds, float $takings): array
    {
        $total = $inSales - $inRefunds;

        return [
            'sales'     => round($inSales, 6),
            'refunds'   => round($inRefunds, 6),
            'total'     => round($total, 6),
            'net_sales' => round($takings - $total, 6), // sales after refunds, before VAT
        ];
    }
}
