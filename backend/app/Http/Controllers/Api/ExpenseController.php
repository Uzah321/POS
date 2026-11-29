<?php

namespace App\Http\Controllers\Api;

use App\Models\Expense;
use App\Models\ExpenseCategory;
use Illuminate\Http\Request;

/**
 * Expenses. Amounts are in the base currency (USD) — the page converts what is
 * typed in the till's currency — and every report deducts them from sales.
 * An admin sees and records expenses for any branch; everyone else only for
 * their own.
 */
class ExpenseController extends BaseApiController
{
    private const PAYMENT_METHODS = 'cash,bank_transfer,card,mobile_money,other';

    public function index(Request $request): \Illuminate\Http\JsonResponse
    {
        $branchId = $this->effectiveBranchId($request);
        $query = Expense::with('category', 'user', 'branch')
            ->when($branchId, fn($q) => $q->where('branch_id', $branchId))
            ->when($request->category_id, fn($q) => $q->where('expense_category_id', $request->category_id))
            ->when($request->date_from, fn($q) => $q->whereDate('expense_date', '>=', $request->date_from))
            ->when($request->date_to, fn($q) => $q->whereDate('expense_date', '<=', $request->date_to))
            ->when($request->filled('search'), function ($q) use ($request) {
                $s = '%' . $request->string('search')->trim()->lower() . '%';
                $q->where(fn($w) => $w->whereRaw('LOWER(description) LIKE ?', [$s])->orWhereRaw('LOWER(reference) LIKE ?', [$s]));
            });

        return $this->paginated($query->latest('expense_date')->latest('id')->paginate(20));
    }

    public function store(Request $request): \Illuminate\Http\JsonResponse
    {
        $data = $request->validate($this->rules(true), $this->messages());

        $branchId = $this->branchFor($request);
        if (! $branchId) {
            return $this->error('Choose the branch this expense belongs to.', 422, ['branch_id' => ['Choose the branch this expense belongs to.']]);
        }

        $expense = Expense::create(array_merge($data, [
            'branch_id' => $branchId,
            'user_id'   => $request->user()->id,
        ]));
        $this->bustDashboardCache($expense->branch_id);
        return $this->success($expense->load('category', 'user', 'branch'), 'Expense recorded', 201);
    }

    public function update(Request $request, Expense $expense): \Illuminate\Http\JsonResponse
    {
        $this->mustReach($request, $expense);
        $data = $request->validate($this->rules(false), $this->messages());
        $expense->update($data);
        $this->bustDashboardCache($expense->branch_id);
        return $this->success($expense->fresh(['category', 'user', 'branch']), 'Expense updated');
    }

    public function destroy(Request $request, Expense $expense): \Illuminate\Http\JsonResponse
    {
        $this->mustReach($request, $expense);
        $expense->delete();
        $this->bustDashboardCache($expense->branch_id);
        return $this->success(null, 'Expense deleted');
    }

    public function categories(): \Illuminate\Http\JsonResponse
    {
        return $this->success(ExpenseCategory::where('is_active', true)->orderBy('name')->get());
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

    private function messages(): array
    {
        return [
            'expense_category_id.required' => 'Choose a category.',
            'expense_category_id.exists'   => 'Choose a category.',
            'description.required'         => 'Say what the expense was for.',
            'amount.gt'                    => 'Enter an amount above 0.',
        ];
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
