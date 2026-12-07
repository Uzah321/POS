<?php

namespace App\Http\Controllers\Api;

use App\Models\AuditLog;
use App\Models\Currency;
use App\Models\ShiftEnd;
use App\Models\User;
use App\Services\DayEnd\CashUpReport;
use App\Support\CashByCurrency;
use Illuminate\Contracts\Encryption\DecryptException;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\Crypt;
use Illuminate\Support\Facades\Hash;
use Illuminate\Validation\ValidationException;

/**
 * Cash-ups: a cashier closes their shift by counting the cash in their drawer,
 * currency by currency, against what the system expects (CashUpReport). A
 * cashier's cash-up is opened by a manager entering their password on the
 * cashier's till. Each waits for approval by someone with approve_cash_ups.
 * An approved or rejected cash-up is a closed record: it changes only by
 * being reopened — by an approver, with a reason, which is kept — and then
 * corrected.
 */
class ShiftEndController extends BaseApiController
{
    /** How long a manager's opening lasts: the count, and a till that was offline sending it in later. */
    private const OPENING_HOURS = 12;

    public function __construct(private CashUpReport $report) {}

    /**
     * POST /shift-end/open — a manager types their password on a cashier's
     * till to open the cashier's cash-up. Any active admin, manager or holder
     * of approve_cash_ups can. The pass it hands back goes in with the
     * cash-up, and is good for that one cash-up.
     */
    public function open(Request $request): \Illuminate\Http\JsonResponse
    {
        $cashier = $request->user();
        $data = $request->validate(['password' => 'required|string|max:255'], ['password.required' => "Enter the manager's password."]);

        $manager = User::where('is_active', true)->whereKeyNot($cashier->id)->get()
            ->filter(fn (User $u) => $this->isManager($u))
            // The cashier's own branch's managers first: the password is checked against each in turn.
            ->sortByDesc(fn (User $u) => $u->branch_id === $cashier->branch_id)
            ->first(fn (User $u) => Hash::check($data['password'], $u->password));

        $this->audit($request, $manager ? 'cash_up_opened' : 'cash_up_refused', $cashier, $manager);
        if (! $manager) {
            throw ValidationException::withMessages(['password' => "That isn't a manager's password."]);
        }

        $pass = Crypt::encryptString(json_encode([
            'm' => $manager->id,
            'c' => $cashier->id,
            't' => now()->timestamp,
            // The cashier's last cash-up when it was opened: once another goes in, this pass is spent.
            'l' => (int) ShiftEnd::where('user_id', $cashier->id)->max('id'),
        ]));

        return $this->success(['manager' => ['id' => $manager->id, 'name' => $manager->name], 'pass' => $pass], "Cash-up opened by {$manager->name}");
    }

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
            // From POST /shift-end/open: which manager opened a cashier's cash-up.
            'manager_pass'  => 'nullable|string|max:2000',
        ]);

        // A cashier's cash-up needs a manager to have opened it; a manager's own doesn't.
        $openedBy = null;
        if (! $this->canManage($request)) {
            $openedBy = $this->openedBy($data['manager_pass'] ?? null, $user);
            if (! $openedBy) {
                return $this->error('A manager needs to enter their password to open your cash-up.', 403);
            }
        }

        // Fall back to the cashier's assigned branch
        $data['branch_id'] = $data['branch_id'] ?? $user->branch_id;

        $counts = $this->counts($data['counts'] ?? null);
        $shift  = $this->report->figures($user, $counts);
        $start  = $this->report->shiftStart($user);
        $declared = $counts !== null ? $shift['counted_cash'] : (float) $data['declared_cash'];

        $shiftEnd = ShiftEnd::create([
            'branch_id'          => $data['branch_id'],
            'user_id'            => $user->id,
            'opened_by'          => $openedBy,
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
        $query = ShiftEnd::with('user:id,name,username', 'branch:id,name', 'openedBy:id,name', 'approvedBy:id,name', 'reopenedBy:id,name')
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
        return $this->isManager($request->user());
    }

    private function isManager(User $user): bool
    {
        return $user->hasRole(['admin', 'manager']) || $user->can('approve_cash_ups');
    }

    /**
     * The manager who opened this cashier's cash-up, from the pass POST
     * /shift-end/open gave: for this cashier, recent, not already spent on a
     * cash-up, and from someone who is still an active manager.
     */
    private function openedBy(?string $pass, User $cashier): ?int
    {
        if (! $pass) {
            return null;
        }
        try {
            $opening = json_decode(Crypt::decryptString($pass), true);
        } catch (DecryptException) {
            return null;
        }
        if (! is_array($opening) || ($opening['c'] ?? null) !== $cashier->id || ! is_int($opening['t'] ?? null)) {
            return null;
        }
        if ($opening['t'] < now()->subHours(self::OPENING_HOURS)->timestamp) {
            return null;
        }
        if ((int) ShiftEnd::where('user_id', $cashier->id)->max('id') !== ($opening['l'] ?? -1)) {
            return null;
        }
        $manager = User::where('is_active', true)->find($opening['m'] ?? 0);

        return $manager && $this->isManager($manager) ? $manager->id : null;
    }

    /** A manager's password tried on a cashier's till, right or wrong, in the audit log. */
    private function audit(Request $request, string $event, User $cashier, ?User $manager): void
    {
        try {
            AuditLog::create([
                'user_id'    => $cashier->id,
                'event'      => $event,
                'new_values' => array_filter(['cashier' => $cashier->name, 'manager' => $manager?->name]),
                'url'        => $request->url(),
                'ip_address' => $request->ip(),
                'user_agent' => $request->userAgent(),
            ]);
        } catch (\Throwable) {
            // never let audit logging stop a cash-up
        }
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
        return $this->success($shiftEnd->load('user', 'branch', 'openedBy', 'approvedBy', 'reopenedBy'));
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
