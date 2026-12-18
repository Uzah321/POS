<?php

namespace App\Services\DayEnd;

use App\Models\Branch;
use App\Models\CurrencyExchange;
use App\Models\EndOfDay;
use App\Models\Expense;
use App\Models\Sale;
use App\Models\ShiftEnd;
use App\Support\CashByCurrency;
use App\Support\OperatingCosts;
use App\Support\SalesVat;
use App\Support\TillTakings;
use Illuminate\Support\Carbon;
use Illuminate\Support\Facades\DB;

/**
 * A branch's day: what was sold and how it was paid, refunds, the cash that
 * should be in the drawer, the day's expenses, and who sold what. The Day End
 * page, closing the day and the PDF / Excel downloads all read it from here,
 * so they show the same figures.
 *
 * A day already closed is reported as it was closed: the sales and refunds up
 * to the moment Day End was submitted, which is what the cash count covered.
 * Anything sold or refunded that day afterwards is reported under after_close
 * rather than mixed in. Expenses, salaries and rent are by date, as recorded
 * now — they don't change the cash expected in the drawer.
 *
 * The day is the shop's own, midnight to midnight (ShopTime), as on the
 * dashboard and in the reports.
 *
 * Amounts are in the base currency (USD).
 */
class DayEndReport
{
    /**
     * @param int|null $branchId null: every branch together (a preview only — a day is closed per branch)
     * @param array<string, float>|null $cashCounted cash counted per currency, for a day not closed yet (a closed day uses its own)
     */
    public function figures(?int $branchId, string $date, bool $details = false, ?array $cashCounted = null): array
    {
        $closed = $branchId
            ? EndOfDay::with('user:id,name')->where('branch_id', $branchId)->whereDate('report_date', $date)->first()
            : null;
        $closedAt = $closed?->created_at;

        $daySales = Sale::revenueCounted()
            ->when($branchId, fn ($q) => $q->where('branch_id', $branchId))
            ->whereShopDays('completed_at', $date, $date);
        $counted = (clone $daySales)->when($closedAt, fn ($q) => $q->where('completed_at', '<=', $closedAt));
        $sales = (clone $counted)
            ->with(['payments', 'cashier:id,name,username'])
            ->orderBy('completed_at')->orderBy('id')
            ->get();

        $byMethod = TillTakings::byMethod($sales);
        $paid = TillTakings::columns($byMethod);

        $dayRefunds = DB::table('refunds')
            ->join('sales', 'sales.id', '=', 'refunds.sale_id')
            ->where('refunds.status', 'completed')
            ->when($branchId, fn ($q) => $q->where('sales.branch_id', $branchId))
            ->whereShopDays('refunds.completed_at', $date, $date);
        $refundRows = (clone $dayRefunds)
            ->leftJoin('users', 'users.id', '=', 'refunds.user_id')
            ->when($closedAt, fn ($q) => $q->where('refunds.completed_at', '<=', $closedAt))
            ->orderBy('refunds.completed_at')->orderBy('refunds.id')
            ->get(['refunds.id', 'refunds.sale_id', 'refunds.reference', 'refunds.amount', 'refunds.reason', 'refunds.completed_at', 'sales.reference as sale_reference', 'users.name as refunded_by']);
        $refunds = TillTakings::refunds($refundRows);

        // Cash changed between currencies that day (up to the close) — it moves cash, it isn't sales.
        $exchanges = CurrencyExchange::standing()
            ->with('user:id,name', 'cashier:id,name')
            ->when($branchId, fn ($q) => $q->where('branch_id', $branchId))
            ->whereShopDays('exchanged_at', $date, $date)
            ->when($closedAt, fn ($q) => $q->where('exchanged_at', '<=', $closedAt))
            ->orderBy('exchanged_at')
            ->get();
        // Expenses paid out of the branch's drawers that day (up to the close).
        $paidOut = Expense::with('category:id,name', 'drawerUser:id,name')
            ->where('paid_from', 'till')
            ->when($branchId, fn ($q) => $q->where('branch_id', $branchId))
            ->whereShopDays('paid_at', $date, $date)
            ->when($closedAt, fn ($q) => $q->where('paid_at', '<=', $closedAt))
            ->orderBy('paid_at')
            ->get();
        $cash = CashByCurrency::expected($sales, $refundRows, $refunds['by_refund'], $exchanges, $paidOut);
        // A closed day: compared with the count it was closed with, at the rates used then.
        $kept = collect($closed?->currency_counts ?? []);
        $keptCounts = $kept->filter(fn ($l) => ($l['counted'] ?? null) !== null);
        $drawer = CashByCurrency::reconcile(
            $cash['lines'],
            $closed ? ($keptCounts->isNotEmpty() ? $keptCounts->pluck('counted', 'code')->map(fn ($v) => (float) $v)->all() : null) : $cashCounted,
            $kept->isNotEmpty() ? $kept->pluck('rate', 'code')->map(fn ($v) => (float) $v)->all() : null,
        );

        $costs = OperatingCosts::forPeriod($branchId, $date, $date);
        $totalSales = (float) $sales->sum(fn ($s) => (float) $s->total);
        $cogs = (float) (DB::table('sale_items')->whereIn('sale_id', (clone $counted)->select('sales.id'))
            ->selectRaw('SUM(cost_price * quantity) as total')->value('total') ?? 0);
        $grossProfit = $totalSales - $cogs;
        $refundedVat = (float) DB::table('refund_items')
            ->join('sale_items', 'sale_items.id', '=', 'refund_items.sale_item_id')
            ->whereIn('refund_items.refund_id', $refundRows->pluck('id'))
            ->selectRaw(SalesVat::REFUNDED_SQL . ' as vat')->value('vat');
        $vat = SalesVat::figures((float) $sales->sum(fn ($s) => (float) $s->tax_amount), $refundedVat, $totalSales - $refunds['amount']);

        $report = [
            'date'               => $date,
            'branch'             => $branchId ? Branch::find($branchId, ['id', 'name']) : null,
            'closed'             => $closed ? [
                'id'            => $closed->id,
                'closed_at'     => $closedAt?->toIso8601String(),
                'closed_by'     => $closed->user?->name,
                'opening_cash'  => (float) $closed->opening_cash,
                'actual_cash'   => (float) $closed->actual_cash,
                // As worked out when the day was closed, and signed off then.
                'expected_cash' => (float) $closed->expected_cash,
                'difference'    => (float) $closed->difference,
                'notes'         => $closed->notes,
            ] : null,
            'total_sales'        => $totalSales,
            'total_transactions' => $sales->count(),
            'cash_sales'         => $paid['cash'],
            'card_sales'         => $paid['card'],
            'mobile_money_sales' => $paid['mobile_money'],
            'points_sales'       => $paid['points'],
            'other_sales'        => $paid['other'],
            'payment_breakdown'  => array_values($byMethod),
            // The same takings by method and currency, each in the money it was taken in.
            'payments_by_currency' => CashByCurrency::payments($sales),
            'total_refunds'      => $refunds['amount'],
            'refunds_in_cash'    => $refunds['cash'],
            'refunds_as_points'  => $refunds['points'],
            // The VAT inside the day's sales, less the VAT in what was refunded.
            'vat'                => $vat,
            // Cash that should be in the drawers: each currency's cash taken, less cash paid back,
            // plus or minus exchanges — added up in USD at one set of rates.
            'expected_cash'      => $drawer['expected_base'],
            'counted_cash'       => $drawer['counted_base'],
            'cash_by_currency'   => $drawer['lines'],
            'unrecorded_currency_sales' => $cash['unrecorded'],
            'exchanges'          => $exchanges->map(fn ($e) => app(CashUpReport::class)->exchangeLine($e))->values(),
            'paid_out'           => $paidOut->map(fn ($e) => app(CashUpReport::class)->paidOutLine($e))->values(),
            'total_expenses'     => $costs['expenses'],
            'total_salaries'     => $costs['salaries'],
            'total_rent_paid'    => $costs['rent'],
            'total_deductions'   => $costs['total'],
            // What sold, product by product: pieces counted and kilograms weighed kept apart.
            'items'              => $this->itemsSold($counted),
            'cogs'               => $cogs,
            'gross_profit'       => $grossProfit,
            'net_profit'         => $grossProfit - $vat['total'] - $costs['total'],
            'net_revenue'        => $totalSales - $refunds['amount'] - $costs['total'],
            'cashier_breakdown'  => $sales->groupBy('user_id')->map(fn ($group) => [
                'user_id'      => $group->first()->user_id,
                'cashier'      => $group->first()->cashier?->name ?? $group->first()->cashier?->username ?? '—',
                'username'     => $group->first()->cashier?->username,
                'transactions' => $group->count(),
                'revenue'      => (float) $group->sum(fn ($s) => (float) $s->total),
            ])->sortByDesc('revenue')->values(),
            // Cash-ups closed during this day — to cross-check each cashier's declared cash.
            'shift_ends'         => ShiftEnd::with('user:id,name,username')
                ->when($branchId, fn ($q) => $q->where('branch_id', $branchId))
                ->whereShopDays('shift_end', $date, $date)
                ->orderBy('shift_end')
                ->get(),
            'after_close'        => $closedAt ? $this->afterClose($daySales, $dayRefunds, $closedAt) : null,
        ];

        if ($details) {
            $report += $this->details($sales, $counted, $refundRows, $refunds, $branchId, $date);
        }

        return $report;
    }

    /** What was sold and refunded that day after it was closed; null when nothing was. */
    private function afterClose($daySales, $dayRefunds, $closedAt): ?array
    {
        $sold = (clone $daySales)->where('completed_at', '>', $closedAt)
            ->selectRaw('COUNT(*) as n, COALESCE(SUM(total), 0) as total')->first();
        $refunded = (clone $dayRefunds)->where('refunds.completed_at', '>', $closedAt)
            ->selectRaw('COUNT(*) as n, COALESCE(SUM(refunds.amount), 0) as total')->first();

        if ((int) $sold->n === 0 && (int) $refunded->n === 0) {
            return null;
        }

        return [
            'transactions'   => (int) $sold->n,
            'total'          => (float) $sold->total,
            'refunds'        => (int) $refunded->n,
            'refunds_amount' => (float) $refunded->total,
        ];
    }

    /**
     * Each product sold (a variant on its own line): how many pieces, how
     * many kg weighed, and what it sold for. A butchery reads "how many kg of
     * Commercial Blade went today" here — never a sale's mixed weights.
     */
    private function itemsSold($counted)
    {
        return DB::table('sale_items')
            ->leftJoin('products', 'products.id', '=', 'sale_items.product_id')
            ->leftJoin('product_variants', 'product_variants.id', '=', 'sale_items.product_variant_id')
            ->whereIn('sale_items.sale_id', (clone $counted)->select('sales.id'))
            ->groupBy('sale_items.product_id', 'sale_items.product_variant_id', 'products.name', 'products.sku', 'product_variants.name')
            ->selectRaw('products.name as name, products.sku as sku, product_variants.name as variant, SUM(sale_items.quantity) as quantity, '
                . 'SUM(CASE WHEN sale_items.sold_by_weight THEN sale_items.quantity ELSE 0 END) as kg, SUM(sale_items.total) as total')
            ->orderByDesc('total')
            ->get()
            ->map(fn ($r) => [
                'name'     => trim(($r->name ?? 'Item no longer listed') . ($r->variant ? " — {$r->variant}" : '')),
                'sku'      => $r->sku,
                'quantity' => (float) $r->quantity,
                'pieces'   => round((float) $r->quantity - (float) $r->kg, 3),
                'kg'       => round((float) $r->kg, 3),
                'total'    => (float) $r->total,
            ])->values();
    }

    /** The lines behind the totals: every sale, what sold, every refund and expense. */
    private function details($sales, $counted, $refundRows, array $refunds, ?int $branchId, string $date): array
    {
        $label = fn (string $method) => TillTakings::METHOD_LABELS[$method] ?? ucfirst(str_replace('_', ' ', $method));

        return [
            'sales' => $sales->map(fn ($s) => [
                'id'           => $s->id,
                'reference'    => $s->reference,
                'order_number' => $s->order_number,
                'time'         => $s->completed_at?->toIso8601String(),
                'cashier'      => $s->cashier?->name ?? $s->cashier?->username,
                'status'       => $s->status,
                'discount'     => (float) $s->discount_amount,
                'tax'          => (float) $s->tax_amount,
                'total'        => (float) $s->total,
                'change'       => (float) $s->change_due,
                'payments'     => $s->payments->map(fn ($p) => ['method' => $p->method, 'label' => $label($p->method), 'amount' => (float) $p->amount])->values(),
            ])->values(),
            'refunds' => $refundRows->map(fn ($r) => [
                'reference'      => $r->reference,
                'sale_reference' => $r->sale_reference,
                'time'           => $r->completed_at ? Carbon::parse($r->completed_at)->toIso8601String() : null,
                'refunded_by'    => $r->refunded_by,
                'reason'         => $r->reason,
                'amount'         => (float) $r->amount,
                'as_points'      => (float) ($refunds['by_refund'][$r->id] ?? 0),
                'in_cash'        => (float) $r->amount - (float) ($refunds['by_refund'][$r->id] ?? 0),
            ])->values(),
            // Paid that day — what the day's totals deduct.
            'expenses' => Expense::with('category:id,name')
                ->where('status', 'approved')
                ->when($branchId, fn ($q) => $q->where('branch_id', $branchId))
                ->whereDate('paid_on', $date)
                ->orderBy('id')
                ->get()
                ->map(fn ($e) => [
                    'reference'      => $e->reference,
                    'description'    => $e->description,
                    'category'       => $e->category?->name,
                    'payment_method' => $e->payment_method,
                    'paid_from'      => $e->paid_from,
                    'amount'         => (float) $e->amount,
                ])->values(),
        ];
    }
}
