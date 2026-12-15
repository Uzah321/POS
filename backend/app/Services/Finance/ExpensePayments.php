<?php

namespace App\Services\Finance;

use App\Models\BalanceSheetItem;
use App\Models\CashflowEntry;
use App\Models\Currency;
use App\Models\EndOfDay;
use App\Models\Expense;
use App\Models\RentalPayment;
use App\Models\ShiftEnd;
use App\Models\User;
use Illuminate\Support\Facades\DB;
use Illuminate\Validation\ValidationException;

/**
 * Paying an expense, and keeping what hangs off a paid one in step with it.
 *
 * When an expense is paid:
 *  - from a till: that drawer's cash-up and the day's Day End expect that
 *    much less cash (CashByCurrency reads the expense itself)
 *  - from a balance sheet money line (bank, safe): the line goes down by it
 *  - when it's rent linked to a lease: the lease gets that month's payment,
 *    shown on the Rentals page (it counts once, as the expense)
 *  - always: an outflow on the Cashflow page
 * and it comes off profit on the day it was paid (OperatingCosts).
 *
 * Unpaying, changing or deleting a paid expense puts each of these back
 * first. A till payment whose cash has been counted in a submitted cash-up or
 * a closed day can't change any more: that count would stop adding up.
 */
class ExpensePayments
{
    /**
     * @param array{paid_from: string, paid_on: string, balance_sheet_item_id?: ?int, paid_currency?: ?string, paid_rate?: ?float, payment_method?: ?string} $payment
     */
    public function pay(Expense $expense, array $payment, User $by): Expense
    {
        if ($expense->isPaid()) {
            throw ValidationException::withMessages(['paid_on' => 'This expense is already marked paid.']);
        }

        return DB::transaction(function () use ($expense, $payment, $by) {
            $from = $payment['paid_from'];
            $till = $from === 'till';
            $expense->fill([
                'paid_on'               => $payment['paid_on'],
                'paid_at'               => now(),
                'paid_by'               => $by->id,
                'paid_from'             => $from,
                'balance_sheet_item_id' => $from === 'account' ? $payment['balance_sheet_item_id'] : null,
                'drawer_user_id'        => $till ? $by->id : null,
                'paid_currency'         => $till ? ($payment['paid_currency'] ?? Currency::BASE) : null,
                'paid_rate'             => $till ? ($payment['paid_rate'] ?? 1) : null,
            ]);
            if (! empty($payment['payment_method'])) {
                $expense->payment_method = $payment['payment_method'];
            }
            $expense->save();
            $this->apply($expense, $by);

            return $expense;
        });
    }

    /** Back to not paid: the money goes back where it came from. */
    public function unpay(Expense $expense, User $by): Expense
    {
        if (! $expense->isPaid()) {
            return $expense;
        }
        $this->assertDrawerOpen($expense);

        return DB::transaction(function () use ($expense, $by) {
            $this->withdraw($expense, $this->state($expense), $by);
            $expense->fill([
                'paid_on' => null, 'paid_at' => null, 'paid_by' => null, 'paid_from' => null,
                'balance_sheet_item_id' => null, 'drawer_user_id' => null, 'paid_currency' => null, 'paid_rate' => null,
            ])->save();

            return $expense;
        });
    }

    /** After a paid expense changed (amount, dates, wording, lease): redo what hangs off it. Call inside the save's transaction. */
    public function resync(Expense $expense, array $was, User $by): void
    {
        $this->withdraw($expense, $was, $by);
        $this->apply($expense->fresh(['category']), $by);
    }

    public function remove(Expense $expense, User $by): void
    {
        if ($expense->isPaid()) {
            $this->assertDrawerOpen($expense);
        }

        DB::transaction(function () use ($expense, $by) {
            if ($expense->isPaid()) {
                $this->withdraw($expense, $this->state($expense), $by);
            }
            $expense->delete();
        });
    }

    /** What withdraw() needs to undo a payment, as the expense stands now (take it before changing it). */
    public function state(Expense $expense): array
    {
        return [
            'amount'                => (float) $expense->getOriginal('amount'),
            'paid_from'             => $expense->getOriginal('paid_from'),
            'balance_sheet_item_id' => $expense->getOriginal('balance_sheet_item_id'),
        ];
    }

    /** A till payment counted in a submitted cash-up or a closed day stays as it is. */
    public function assertDrawerOpen(Expense $expense): void
    {
        if ($expense->getOriginal('paid_from') !== 'till' || ! $expense->paid_at) {
            return;
        }
        $at = $expense->paid_at;
        $inClosedDay = EndOfDay::where('branch_id', $expense->branch_id)
            ->whereDate('report_date', \App\Support\ShopTime::local($at)->toDateString())
            ->where('created_at', '>=', $at)
            ->exists();
        $inCashUp = $expense->drawer_user_id && ShiftEnd::where('user_id', $expense->drawer_user_id)
            ->where('shift_end', '>=', $at)
            ->where(fn ($q) => $q->whereNull('shift_start')->orWhere('shift_start', '<=', $at))
            ->exists();
        if ($inClosedDay || $inCashUp) {
            throw ValidationException::withMessages([
                'paid_from' => 'This was paid out of a till, and that cash has been counted in a '
                    . ($inClosedDay ? 'closed day' : 'submitted cash-up') . ' — it can no longer be changed or deleted.',
            ]);
        }
    }

    /** Puts back what a payment took: the money line's amount; its rent payment and cashflow entry go. */
    private function withdraw(Expense $expense, array $was, User $by): void
    {
        if (($was['paid_from'] ?? null) === 'account' && ! empty($was['balance_sheet_item_id'])) {
            $this->moveLine((int) $was['balance_sheet_item_id'], (float) $was['amount'], $by);
        }
        RentalPayment::where('expense_id', $expense->id)->delete();
        CashflowEntry::where('expense_id', $expense->id)->delete();
    }

    private function apply(Expense $expense, User $by): void
    {
        if ($expense->paid_from === 'account' && $expense->balance_sheet_item_id) {
            $this->moveLine((int) $expense->balance_sheet_item_id, -(float) $expense->amount, $by);
        }

        $amount = round((float) $expense->amount, 2);
        $method = $expense->payment_method ?: 'cash';
        $paidBy = $expense->paid_by ?? $by->id;

        if ($expense->rental_id) {
            RentalPayment::create([
                'reference'      => 'RNT-' . $expense->reference,
                'rental_id'      => $expense->rental_id,
                'recorded_by'    => $paidBy,
                'period'         => $expense->expense_date->format('Y-m'),
                'amount'         => $amount,
                'payment_date'   => $expense->paid_on->toDateString(),
                'payment_method' => $method,
                'notes'          => "Recorded on the Expenses page ({$expense->reference})",
                'expense_id'     => $expense->id,
            ]);
        }

        $category = $expense->category?->name;
        CashflowEntry::create([
            'reference'      => 'CF-' . $expense->reference,
            'branch_id'      => $expense->branch_id,
            'user_id'        => $paidBy,
            'flow_type'      => 'outflow',
            'category'       => 'expense',
            'description'    => mb_substr(($category ? "{$category}: " : '') . $expense->description, 0, 255),
            'amount'         => $amount,
            'currency'       => Currency::BASE,
            'entry_date'     => $expense->paid_on->toDateString(),
            'payment_method' => $method,
            'notes'          => "Expense {$expense->reference}",
            'expense_id'     => $expense->id,
        ]);
    }

    private function moveLine(int $itemId, float $change, User $by): void
    {
        $item = BalanceSheetItem::lockForUpdate()->find($itemId);
        if (! $item) {
            return;
        }
        $item->amount = round((float) $item->amount + $change, 6);
        $item->updated_by = $by->id;
        $item->save();
    }
}
