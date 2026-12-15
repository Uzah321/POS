<?php

namespace App\Services\DayEnd;

use App\Models\CurrencyExchange;
use App\Models\Expense;
use App\Models\Sale;
use App\Models\ShiftEnd;
use App\Models\User;
use App\Support\CashByCurrency;
use App\Support\ShopTime;
use App\Support\TillTakings;
use Illuminate\Support\Carbon;
use Illuminate\Support\Facades\DB;

/**
 * A cashier's shift so far — since their last cash-up, or the start of today:
 * what they sold and how it was paid, their refunds, the exchanges made in
 * their drawer, expenses paid out of it, and the cash the drawer should hold
 * in each currency. The
 * Cash-up page, submitting a cash-up and the exchange form all read it here.
 * Amounts are in the base currency (USD) unless a line says otherwise.
 */
class CashUpReport
{
    public function shiftStart(User $cashier): Carbon
    {
        $last = ShiftEnd::where('user_id', $cashier->id)->latest()->first();

        return $last ? Carbon::parse($last->shift_end) : ShopTime::dayStart(ShopTime::today());
    }

    /**
     * @param array<string, float>|null $counted currency code => cash counted (null: not counted yet)
     */
    public function figures(User $cashier, ?array $counted = null): array
    {
        $start = $this->shiftStart($cashier);

        $sales = Sale::where('user_id', $cashier->id)
            ->revenueCounted()
            ->where('completed_at', '>=', $start)
            ->with('payments')
            ->withCount('items')
            ->orderByDesc('completed_at')
            ->get();
        $paid = TillTakings::columns(TillTakings::byMethod($sales));

        // What the cashier refunded this shift: off their sales in full, off the drawer only the cash part.
        $refundRows = DB::table('refunds')
            ->where('status', 'completed')
            ->where('user_id', $cashier->id)
            ->where('completed_at', '>=', $start)
            ->get(['id', 'amount', 'sale_id']);
        $refunds = TillTakings::refunds($refundRows);

        $exchanges = CurrencyExchange::standing()
            ->where('cashier_id', $cashier->id)
            ->where('exchanged_at', '>=', $start)
            ->orderBy('exchanged_at')
            ->get();

        // Expenses paid out of this drawer this shift.
        $paidOut = Expense::with('category:id,name')
            ->where('paid_from', 'till')
            ->where('drawer_user_id', $cashier->id)
            ->where('paid_at', '>=', $start)
            ->orderBy('paid_at')
            ->get();

        $cash = CashByCurrency::expected($sales, $refundRows, $refunds['by_refund'], $exchanges, $paidOut);
        $drawer = CashByCurrency::reconcile($cash['lines'], $counted);

        return [
            'shift_start'               => $start->toIso8601String(),
            'total_sales'               => (float) $sales->sum(fn ($s) => (float) $s->total) - $refunds['amount'],
            'total_refunds'             => $refunds['amount'],
            'refunds_in_cash'           => $refunds['cash'],
            'refunds_as_points'         => $refunds['points'],
            'total_transactions'        => $sales->count(),
            'cash_sales'                => $paid['cash'],
            'card_sales'                => $paid['card'],
            'mobile_money_sales'        => $paid['mobile_money'],
            // A cash-up keeps loyalty points in with "other", as it always has.
            'other_sales'               => $paid['other'] + $paid['points'],
            'points_sales'              => $paid['points'],
            'payments_by_currency'      => CashByCurrency::payments($sales),
            'cash_by_currency'          => $drawer['lines'],
            // Every currency's expected cash, added up in USD at today's rates.
            'expected_cash'             => $drawer['expected_base'],
            'counted_cash'              => $drawer['counted_base'],
            'variance'                  => $drawer['variance_base'],
            'unrecorded_currency_sales' => $cash['unrecorded'],
            'exchanges'                 => $exchanges->map(fn ($e) => $this->exchangeLine($e))->values(),
            'paid_out'                  => $paidOut->map(fn ($e) => $this->paidOutLine($e))->values(),
            'sales'                     => $sales->map(fn ($s) => [
                'id'           => $s->id,
                'reference'    => $s->reference ?? '#' . $s->id,
                'completed_at' => $s->completed_at,
                'total'        => $s->total,
                'items_count'  => $s->items_count,
                'currency'     => $s->currency_code,
                'payments'     => $s->payments->map(fn ($p) => ['method' => $p->method, 'amount' => $p->amount, 'currency' => $p->currency_code]),
            ])->values(),
        ];
    }

    /** An expense paid out of a drawer, in the currency the cash went out in. */
    public function paidOutLine(Expense $e): array
    {
        return [
            'id'          => $e->id,
            'reference'   => $e->reference,
            'time'        => $e->paid_at?->toIso8601String(),
            'description' => $e->description,
            'category'    => $e->category?->name,
            'currency'    => $e->paid_currency ?: 'USD',
            'amount'      => $e->paidAmount(),
            'base'        => (float) $e->amount,
            'by'          => $e->drawerUser?->name,
        ];
    }

    public function exchangeLine(CurrencyExchange $e): array
    {
        return [
            'id'            => $e->id,
            'reference'     => $e->reference,
            'time'          => $e->exchanged_at?->toIso8601String(),
            'from_currency' => $e->from_currency,
            'from_amount'   => (float) $e->from_amount,
            'to_currency'   => $e->to_currency,
            'to_amount'     => (float) $e->to_amount,
            'rate'          => (float) $e->rate,
            'by'            => $e->user?->name,
            'cashier'       => $e->cashier?->name,
            'notes'         => $e->notes,
        ];
    }
}
