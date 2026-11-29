<?php

namespace App\Http\Controllers\Api;

use App\Models\Currency;
use App\Models\ShiftEnd;
use App\Services\DayEnd\CashUpReport;
use App\Support\CashByCurrency;
use Illuminate\Http\Request;

/**
 * Cash-ups: a cashier closes their shift by counting the cash in their drawer,
 * currency by currency, against what the system expects (CashUpReport). Each
 * waits for approval by someone with approve_cash_ups. An approved or
 * rejected cash-up is a closed record: it changes only by being reopened —
 * by an approver, with a reason, which is kept — and then corrected.
 */
class ShiftEndController extends BaseApiController
{
    public function __construct(private CashUpReport $report) {}

    /** GET /shift-end/summary — the cashier's shift so far, and the cash expected in each currency. */
    public function summary(Request $request): \Illuminate\Http\JsonResponse
    {
        return $this->success($this->report->figures($request->user()));
    }

    /** POST /shift-end — the cashier closes their shift with their count. */
    public function store(Request $request): \Illuminate\Http\JsonResponse
    {
        $user = $request->user();

        $data = $request->validate([
            'branch_id'     => 'nullable|exists:branches,id',
            // Cash counted in each currency (code => amount). Older tills send one total in USD instead.
            'counts'        => 'nullable|array',
            'counts.*'      => 'numeric|min:0|max:1000000000',
            'declared_cash' => 'required_without:counts|nullable|numeric|min:0',
            'notes'         => 'nullable|string|max:1000',
        ]);

        // Fall back to the cashier's assigned branch
        $data['branch_id'] = $data['branch_id'] ?? $user->branch_id;

        $counts = $this->counts($data['counts'] ?? null);
        $shift  = $this->report->figures($user, $counts);
        $start  = $this->report->shiftStart($user);
        $declared = $counts !== null ? $shift['counted_cash'] : (float) $data['declared_cash'];

        $shiftEnd = ShiftEnd::create([
            'branch_id'          => $data['branch_id'],
            'user_id'            => $user->id,
            'shift_start'        => $start,
            'shift_end'          => now(),
            'total_sales'        => $shift['total_sales'],
            'cash_sales'         => $shift['cash_sales'],
            'card_sales'         => $shift['card_sales'],
            'mobile_money_sales' => $shift['mobile_money_sales'],
            'other_sales'        => $shift['other_sales'],
            'total_transactions' => $shift['total_transactions'],
            'declared_cash'      => $declared,
            'expected_cash'      => $shift['expected_cash'],
            'variance'           => $declared - $shift['expected_cash'],
            'currency_counts'    => $shift['cash_by_currency'],
            'notes'              => $data['notes'] ?? null,
            'status'             => 'pending',
        ]);

        return $this->success($shiftEnd->load('user', 'branch'), 'Shift closed successfully', 201);
    }

    /** GET /shift-end — list shift ends (approvers see all, a cashier their own) */
    public function index(Request $request): \Illuminate\Http\JsonResponse
    {
        $user  = $request->user();
        $query = ShiftEnd::with('user:id,name,username', 'branch:id,name', 'approvedBy:id,name', 'reopenedBy:id,name')
            ->when(! $this->canManage($request), fn($q) => $q->where('user_id', $user->id))
            ->when($request->branch_id, fn($q) => $q->where('branch_id', $request->branch_id))
            ->when($request->date, fn($q) => $q->whereDate('shift_end', $request->date))
            ->when($request->date_from, fn($q) => $q->whereDate('shift_end', '>=', $request->date_from))
            ->when($request->date_to, fn($q) => $q->whereDate('shift_end', '<=', $request->date_to))
            ->when($request->user_id, fn($q) => $q->where('user_id', $request->user_id));

        return $this->paginated($query->latest()->paginate($request->per_page ?? 100));
    }

    /** Admins, managers and anyone given approve_cash_ups see, approve and manage every cashier's cash-up. */
    private function canManage(Request $request): bool
    {
        $user = $request->user();
        return $user->hasRole(['admin', 'manager']) || $user->can('approve_cash_ups');
    }

    /** Approving, rejecting and reopening need approve_cash_ups (admins always have it). */
    private function canApprove(Request $request): bool
    {
        return (bool) $request->user()->can('approve_cash_ups');
    }

    /** GET /shift-end/{shiftEnd} — single cash-up record */
    public function show(Request $request, ShiftEnd $shiftEnd): \Illuminate\Http\JsonResponse
    {
        if (! $this->canManage($request) && $shiftEnd->user_id !== $request->user()->id) {
            return $this->error('Cash-up not found.', 404);
        }
        return $this->success($shiftEnd->load('user', 'branch', 'approvedBy', 'reopenedBy'));
    }

    /** PUT /shift-end/{shiftEnd} — correct a still-pending cash-up (the count / notes) */
    public function update(Request $request, ShiftEnd $shiftEnd): \Illuminate\Http\JsonResponse
    {
        if (! $this->canManage($request) && $shiftEnd->user_id !== $request->user()->id) {
            return $this->error('Cash-up not found.', 404);
        }
        if ($shiftEnd->status !== 'pending') {
            return $this->error('This cash-up has been ' . $shiftEnd->status . ' — it can only be changed by reopening it first.', 422);
        }

        $data = $request->validate([
            'counts'        => 'nullable|array',
            'counts.*'      => 'numeric|min:0|max:1000000000',
            'declared_cash' => 'sometimes|numeric|min:0',
            'notes'         => 'nullable|string|max:1000',
        ]);

        $changes = array_intersect_key($data, array_flip(['notes']));
        $counts = $this->counts($data['counts'] ?? null);
        if ($counts !== null && $shiftEnd->currency_counts) {
            // The same expected cash and rates as when it was submitted; only the count changes.
            $kept = collect($shiftEnd->currency_counts)->keyBy('code');
            $count = CashByCurrency::reconcile(
                $kept->map(fn ($l) => $l + ['payment_rate' => $l['rate']])->all(),
                $counts,
                $kept->map(fn ($l) => (float) $l['rate'])->all(),
            );
            $changes += [
                'currency_counts' => $count['lines'],
                'declared_cash'   => $count['counted_base'],
                'variance'        => $count['counted_base'] - (float) $shiftEnd->expected_cash,
            ];
        } elseif (array_key_exists('declared_cash', $data)) {
            $changes += [
                'declared_cash' => $data['declared_cash'],
                'variance'      => $data['declared_cash'] - (float) $shiftEnd->expected_cash,
            ];
        }

        $shiftEnd->update($changes);
        return $this->success($shiftEnd->load('user', 'branch'), 'Cash-up updated');
    }

    /** DELETE /shift-end/{shiftEnd} — remove a still-pending cash-up (e.g. submitted by mistake) */
    public function destroy(Request $request, ShiftEnd $shiftEnd): \Illuminate\Http\JsonResponse
    {
        if (! $this->canManage($request) && $shiftEnd->user_id !== $request->user()->id) {
            return $this->error('Cash-up not found.', 404);
        }
        if ($shiftEnd->status !== 'pending') {
            return $this->error('A ' . $shiftEnd->status . ' cash-up is a closed financial record and cannot be deleted.', 422);
        }

        $shiftEnd->delete();
        return $this->success(null, 'Cash-up deleted');
    }

    /** PATCH /shift-end/{id}/approve */
    public function approve(Request $request, ShiftEnd $shiftEnd): \Illuminate\Http\JsonResponse
    {
        if (! $this->canApprove($request)) {
            return $this->error('Approving a cash-up needs the approve_cash_ups permission.', 403);
        }
        if ($shiftEnd->status !== 'pending') {
            return $this->error('This cash-up has already been ' . $shiftEnd->status . '.', 422);
        }
        $shiftEnd->update(['status' => 'approved', 'approved_by' => $request->user()->id, 'approved_at' => now()]);
        return $this->success($shiftEnd->load('user', 'approvedBy'), 'Shift approved');
    }

    /** PATCH /shift-end/{id}/reject — the cashier can then submit again */
    public function reject(Request $request, ShiftEnd $shiftEnd): \Illuminate\Http\JsonResponse
    {
        if (! $this->canApprove($request)) {
            return $this->error('Rejecting a cash-up needs the approve_cash_ups permission.', 403);
        }
        if ($shiftEnd->status !== 'pending') {
            return $this->error('This cash-up has already been ' . $shiftEnd->status . '.', 422);
        }

        $data = $request->validate(['notes' => 'nullable|string|max:1000']);

        $shiftEnd->update([
            'status'      => 'rejected',
            'approved_by' => $request->user()->id,
            'approved_at' => now(),
            'notes'       => $data['notes'] ?? $shiftEnd->notes,
        ]);
        return $this->success($shiftEnd->load('user', 'approvedBy'), 'Shift rejected');
    }

    /**
     * PATCH /shift-end/{id}/reopen — puts an approved or rejected cash-up back
     * to pending so it can be corrected. Needs approve_cash_ups and a reason;
     * who reopened it, when and why are kept (and in the audit log).
     */
    public function reopen(Request $request, ShiftEnd $shiftEnd): \Illuminate\Http\JsonResponse
    {
        if (! $this->canApprove($request)) {
            return $this->error('Reopening a cash-up needs the approve_cash_ups permission.', 403);
        }
        if ($shiftEnd->status === 'pending') {
            return $this->error('This cash-up is already open for changes.', 422);
        }

        $data = $request->validate(['reason' => 'required|string|max:1000'], ['reason.required' => 'Say why this cash-up is being reopened.']);

        $shiftEnd->update([
            'status'        => 'pending',
            'approved_by'   => null,
            'approved_at'   => null,
            'reopened_by'   => $request->user()->id,
            'reopened_at'   => now(),
            'reopen_reason' => $data['reason'],
        ]);
        return $this->success($shiftEnd->load('user', 'reopenedBy'), 'Cash-up reopened');
    }

    /** The counts as currency code => amount, only for currencies the shop has; null when none were sent. */
    private function counts(?array $counts): ?array
    {
        if ($counts === null) {
            return null;
        }
        $known = Currency::pluck('code')->all();

        return collect($counts)
            ->mapWithKeys(fn ($amount, $code) => [strtoupper((string) $code) => (float) $amount])
            ->only($known)
            ->all();
    }
}
