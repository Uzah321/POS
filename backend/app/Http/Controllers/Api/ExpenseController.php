<?php

namespace App\Http\Controllers\Api;

use App\Models\BalanceSheetItem;
use App\Models\Currency;
use App\Models\Expense;
use App\Models\ExpenseCategory;
use App\Models\Rental;
use App\Models\User;
use App\Services\Finance\ExpensePayments;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\DB;
use Illuminate\Validation\ValidationException;

/**
 * Expenses. Amounts are in the base currency (USD) — the page converts what is
 * typed in the till's currency. An expense is recorded paid (the default) or
 * not paid yet, and an unpaid one is marked paid later; either way the payment
 * says where the money came from (see ExpensePayments). Reports deduct an
 * expense once it is paid, on the day it was paid.
 *
 * An admin sees and records expenses for any branch; everyone else only for
 * their own.
 */
class ExpenseController extends BaseApiController
{
    private const PAYMENT_METHODS = 'cash,bank_transfer,card,mobile_money,other';
    private const WITH = ['category', 'user:id,name', 'branch:id,name', 'payer:id,name', 'drawerUser:id,name', 'balanceSheetItem:id,name', 'rental:id,property_name'];

    public function __construct(private ExpensePayments $payments) {}

    public function index(Request $request): JsonResponse
    {
        $branchId = $this->effectiveBranchId($request);
        $filtered = Expense::query()
            ->when($branchId, fn($q) => $q->where('branch_id', $branchId))
            ->when($request->category_id, fn($q) => $q->where('expense_category_id', $request->category_id))
            ->when($request->date_from, fn($q) => $q->whereDate('expense_date', '>=', $request->date_from))
            ->when($request->date_to, fn($q) => $q->whereDate('expense_date', '<=', $request->date_to))
            ->when($request->filled('search'), function ($q) use ($request) {
                $s = '%' . $request->string('search')->trim()->lower() . '%';
                $q->where(fn($w) => $w->whereRaw('LOWER(description) LIKE ?', [$s])->orWhereRaw('LOWER(reference) LIKE ?', [$s]));
            });

        // Totals for what's shown, paid and owed, whichever of the two is being listed.
        $summary = [
            'paid_total'   => (float) (clone $filtered)->paid()->sum('amount'),
            'paid_count'   => (clone $filtered)->paid()->count(),
            'unpaid_total' => (float) (clone $filtered)->unpaid()->sum('amount'),
            'unpaid_count' => (clone $filtered)->unpaid()->count(),
        ];

        $page = (clone $filtered)->with(self::WITH)
            ->when($request->status === 'paid', fn($q) => $q->paid())
            ->when($request->status === 'unpaid', fn($q) => $q->unpaid())
            ->latest('expense_date')->latest('id')
            ->paginate(20);

        return response()->json(['success' => true, 'data' => $page, 'summary' => $summary]);
    }

    public function store(Request $request): JsonResponse
    {
        $data = $request->validate($this->rules(true) + $this->paymentRules(false) + ['paid' => 'sometimes|boolean'], $this->messages());

        $branchId = $this->branchFor($request);
        if (! $branchId) {
            return $this->error('Choose the branch this expense belongs to.', 422, ['branch_id' => ['Choose the branch this expense belongs to.']]);
        }

        // Recorded before paying it could be chosen, an expense was paid; a
        // request that doesn't say (an older page, a queued offline one) still is.
        $payment = $request->boolean('paid', true) ? $this->payment($request, $branchId, $data['expense_date']) : null;
        $rentalId = $this->lease($request, $branchId);

        $expense = DB::transaction(function () use ($data, $branchId, $rentalId, $payment, $request) {
            $expense = Expense::create([
                'branch_id'           => $branchId,
                'user_id'             => $request->user()->id,
                'expense_category_id' => $data['expense_category_id'],
                'description'         => $data['description'],
                'amount'              => $data['amount'],
                'expense_date'        => $data['expense_date'],
                'payment_method'      => $data['payment_method'] ?? null,
                'notes'               => $data['notes'] ?? null,
                'rental_id'           => $rentalId,
            ]);

            return $payment ? $this->payments->pay($expense, $payment, $request->user()) : $expense;
        });

        $this->bustDashboardCache($expense->branch_id);
        return $this->success($expense->fresh(self::WITH), $payment ? 'Expense recorded' : 'Expense recorded — not paid yet', 201);
    }

    public function update(Request $request, Expense $expense): JsonResponse
    {
        $this->mustReach($request, $expense);
        $data = $request->validate($this->rules(false) + ['rental_id' => 'nullable|integer'], $this->messages());
        if ($request->exists('rental_id')) {
            $data['rental_id'] = $this->lease($request, (int) $expense->branch_id);
        }

        $was = $this->payments->state($expense);
        $expense->fill($data);
        if ($expense->isPaid() && $expense->isDirty()) {
            if ($expense->paid_from === 'till' && $expense->isDirty('amount')) {
                $this->payments->assertDrawerOpen($expense);
            }
            DB::transaction(function () use ($expense, $was, $request) {
                $expense->save();
                $this->payments->resync($expense, $was, $request->user());
            });
        } else {
            $expense->save();
        }

        $this->bustDashboardCache($expense->branch_id);
        return $this->success($expense->fresh(self::WITH), 'Expense updated');
    }

    /** POST /expenses/{expense}/pay — an unpaid expense is paid now, from where the request says. */
    public function pay(Request $request, Expense $expense): JsonResponse
    {
        $this->mustReach($request, $expense);
        $request->validate($this->paymentRules(true) + ['rental_id' => 'nullable|integer'], $this->messages());
        if ($request->exists('rental_id')) {
            $expense->rental_id = $this->lease($request, (int) $expense->branch_id);
        }

        $this->payments->pay($expense, $this->payment($request, (int) $expense->branch_id, \App\Support\ShopTime::today()), $request->user());

        $this->bustDashboardCache($expense->branch_id);
        return $this->success($expense->fresh(self::WITH), 'Marked paid');
    }

    /** POST /expenses/{expense}/unpay — a payment recorded by mistake; the money goes back where it came from. */
    public function unpay(Request $request, Expense $expense): JsonResponse
    {
        $this->mustReach($request, $expense);
        $this->payments->unpay($expense, $request->user());

        $this->bustDashboardCache($expense->branch_id);
        return $this->success($expense->fresh(self::WITH), 'Marked not paid');
    }

    public function destroy(Request $request, Expense $expense): JsonResponse
    {
        $this->mustReach($request, $expense);
        $this->payments->remove($expense, $request->user());
        $this->bustDashboardCache($expense->branch_id);
        return $this->success(null, 'Expense deleted');
    }

    public function categories(): JsonResponse
    {
        return $this->success(ExpenseCategory::where('is_active', true)->orderBy('name')->get());
    }

    /**
     * GET /expenses/payment-options — what the form offers for a branch: the
     * balance sheet's money lines an expense can be paid from (for someone who
     * manages the balance sheet), and the leases the branch pays rent on.
     */
    public function paymentOptions(Request $request): JsonResponse
    {
        $user = $request->user();
        $branchId = $user->hasRole('admin') && $request->filled('branch_id') ? (int) $request->branch_id : ($user->hasRole('admin') ? null : $user->branch_id);
        $canUseAccounts = $this->canUseAccounts($user);

        $accounts = $canUseAccounts
            ? BalanceSheetItem::with('branch:id,name')
                ->where('section', 'current_assets')
                ->when($branchId, fn($q) => $q->where(fn($w) => $w->whereNull('branch_id')->orWhere('branch_id', $branchId)))
                ->orderBy('name')
                ->get(['id', 'name', 'amount', 'branch_id'])
            : collect();
        // Leases are Core's (Finance > Rentals); a Nexa site has none to offer.
        $leases = ! \App\Support\Edition::allows('finance') ? collect() : Rental::where('flow_type', 'expense')
            ->where('status', 'active')
            ->when($branchId, fn($q) => $q->where('branch_id', $branchId))
            ->orderBy('property_name')
            ->get(['id', 'property_name', 'tenant_name', 'monthly_amount', 'currency', 'branch_id']);

        return $this->success(['accounts' => $accounts, 'leases' => $leases, 'can_use_accounts' => $canUseAccounts]);
    }

    private function rules(bool $creating): array
    {
        $required = $creating ? 'required' : 'sometimes';

        return [
            'expense_category_id' => "{$required}|integer|exists:expense_categories,id",
            'description'         => "{$required}|string|max:255",
            'amount'              => "{$required}|numeric|gt:0|max:1000000000000",
            'expense_date'        => "{$required}|date",
            'payment_method'      => 'nullable|string|in:' . self::PAYMENT_METHODS,
            'notes'               => 'nullable|string|max:2000',
        ];
    }

    private function paymentRules(bool $paying): array
    {
        return [
            'paid_from'             => ($paying ? 'required' : 'nullable') . '|in:' . implode(',', array_keys(Expense::SOURCES)),
            'paid_on'               => 'nullable|date',
            'payment_method'        => 'nullable|string|in:' . self::PAYMENT_METHODS,
            'balance_sheet_item_id' => 'nullable|integer',
            'paid_currency'         => 'nullable|string|max:10',
            'paid_rate'             => 'nullable|numeric|gt:0',
            'rental_id'             => 'nullable|integer',
        ];
    }

    private function messages(): array
    {
        return [
            'expense_category_id.required' => 'Choose a category.',
            'expense_category_id.exists'   => 'Choose a category.',
            'description.required'         => 'Say what the expense was for.',
            'amount.gt'                    => 'Enter an amount above 0.',
            'paid_from.required'           => 'Say where the money came from.',
            'paid_from.in'                 => 'Say where the money came from.',
        ];
    }

    /** The payment the request describes, checked for this branch. */
    private function payment(Request $request, int $branchId, string $defaultDate): array
    {
        $from = $request->input('paid_from') ?: 'elsewhere';
        $payment = [
            'paid_from'      => $from,
            'paid_on'        => $request->input('paid_on') ?: $defaultDate,
            'payment_method' => $request->input('payment_method'),
        ];

        if ($from === 'account') {
            if (! $this->canUseAccounts($request->user())) {
                throw ValidationException::withMessages(['paid_from' => 'Only someone who manages the balance sheet can pay from its money lines.']);
            }
            $item = BalanceSheetItem::find($request->input('balance_sheet_item_id'));
            if (! $item || $item->section !== 'current_assets' || ($item->branch_id && (int) $item->branch_id !== $branchId)) {
                throw ValidationException::withMessages(['balance_sheet_item_id' => "Choose one of this branch's money lines from the balance sheet."]);
            }
            $payment['balance_sheet_item_id'] = $item->id;
        }

        if ($from === 'till') {
            $code = strtoupper((string) ($request->input('paid_currency') ?: Currency::BASE));
            $known = Currency::where('code', $code)->first();
            if ($code !== Currency::BASE && ! $known) {
                throw ValidationException::withMessages(['paid_currency' => 'That currency isn\'t set up.']);
            }
            $rate = $code === Currency::BASE ? 1.0 : (float) ($request->input('paid_rate') ?: $known->exchange_rate);
            if ($rate <= 0) {
                throw ValidationException::withMessages(['paid_rate' => 'Enter the exchange rate.']);
            }
            $payment['paid_currency'] = $code;
            $payment['paid_rate'] = $rate;
            // Cash leaves the drawer now: the till's own today (the page sends it), not a date picked for the bill.
            $payment['paid_on'] = $request->input('paid_on') ?: \App\Support\ShopTime::today();
        }

        return $payment;
    }

    /** The lease a rent expense is paid against, when one is chosen: one this branch pays rent on. */
    private function lease(Request $request, int $branchId): ?int
    {
        if (! $request->filled('rental_id')) {
            return null;
        }
        $rental = Rental::find($request->input('rental_id'));
        if (! $rental || $rental->flow_type !== 'expense' || (int) $rental->branch_id !== $branchId) {
            throw ValidationException::withMessages(['rental_id' => 'Choose a lease this branch pays rent on.']);
        }

        return $rental->id;
    }

    /** Paying from a balance-sheet account: Core's (a Nexa site has no balance sheet), for admins and accountants. */
    private function canUseAccounts(User $user): bool
    {
        return \App\Support\Edition::allows('finance') && ($user->hasRole('admin') || $user->can('manage_balance_sheet'));
    }

    /** The branch a new expense belongs to: an admin may choose (default: their own); anyone else, their own. */
    private function branchFor(Request $request): ?int
    {
        $user = $request->user();
        if ($user->hasRole('admin') && $request->filled('branch_id')) {
            $request->validate(['branch_id' => 'integer|exists:branches,id']);
            return (int) $request->branch_id;
        }

        return $user->branch_id ? (int) $user->branch_id : null;
    }

    private function mustReach(Request $request, Expense $expense): void
    {
        $user = $request->user();
        abort_unless($user->hasRole('admin') || (int) $expense->branch_id === (int) $user->branch_id, 403, 'That expense belongs to another branch.');
    }
}
