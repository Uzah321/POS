<?php

namespace App\Http\Controllers\Api;

use App\Models\Currency;
use App\Models\CurrencyExchange;
use App\Models\EndOfDay;
use App\Models\ShiftEnd;
use App\Models\User;
use App\Services\DayEnd\CashUpReport;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Str;

/**
 * Currency exchanges: cash changed from one currency to another, one side
 * always the base currency (USD) — ZAR handed in for USD, or USD broken into
 * ZAR. Each is its own record with the amounts, the rate agreed, the system's
 * rate at the time, who did it and whose drawer the cash moved in (none: the
 * branch's safe). It moves cash between currencies in the cash-up and Day End
 * counts and is never a sale. Needs convert_currency (set on the routes).
 */
class CurrencyExchangeController extends BaseApiController
{
    public function __construct(private CashUpReport $cashUp) {}

    /** GET /currency-exchanges — the history, newest first, with the totals of those that count. */
    public function index(Request $request): JsonResponse
    {
        $branchId = $this->effectiveBranchId($request);
        $query = CurrencyExchange::with('user:id,name', 'cashier:id,name', 'voider:id,name', 'branch:id,name')
            ->when($branchId, fn ($q) => $q->where('branch_id', $branchId))
            ->when($request->date_from, fn ($q) => $q->whereDate('exchanged_at', '>=', $request->date_from))
            ->when($request->date_to, fn ($q) => $q->whereDate('exchanged_at', '<=', $request->date_to))
            ->when($request->cashier_id, fn ($q) => $q->where('cashier_id', $request->cashier_id));

        $totals = (clone $query)->standing()->get()
            ->groupBy(fn ($e) => "{$e->from_currency}>{$e->to_currency}")
            ->map(fn ($g) => [
                'from_currency' => $g->first()->from_currency,
                'to_currency'   => $g->first()->to_currency,
                'from_amount'   => round((float) $g->sum('from_amount'), 2),
                'to_amount'     => round((float) $g->sum('to_amount'), 2),
                'count'         => $g->count(),
            ])->values();

        $page = $query->latest('exchanged_at')->latest('id')->paginate($request->integer('per_page', 25) ?: 25);

        return $this->success(['exchanges' => $page, 'totals' => $totals]);
    }

    /**
     * GET /currency-exchanges/drawer?cashier_id= — the cash a cashier's drawer
     * should hold in each currency right now, shown on the exchange form.
     */
    public function drawer(Request $request): JsonResponse
    {
        $cashier = $request->filled('cashier_id') ? User::findOrFail($request->integer('cashier_id')) : $request->user();
        $this->mustReach($request, $cashier->branch_id);
        $shift = $this->cashUp->figures($cashier);

        return $this->success([
            'cashier'     => $cashier->name,
            'shift_start' => $shift['shift_start'],
            'currencies'  => collect($shift['cash_by_currency'])->map(fn ($l) => ['code' => $l['code'], 'expected' => $l['expected']])->values(),
        ]);
    }

    /** GET /currency-exchanges/cashiers — whose drawer an exchange can be in: active staff at the branch. */
    public function cashiers(Request $request): JsonResponse
    {
        $branchId = $this->effectiveBranchId($request) ?? $request->user()->branch_id;

        return $this->success(User::where('is_active', true)
            ->when($branchId, fn ($q) => $q->where('branch_id', $branchId))
            ->orderBy('name')
            ->get(['id', 'name']));
    }

    /** POST /currency-exchanges */
    public function store(Request $request): JsonResponse
    {
        $data = $request->validate([
            'from_currency' => 'required|string|exists:currencies,code',
            'to_currency'   => 'required|string|exists:currencies,code|different:from_currency',
            'from_amount'   => 'required|numeric|gt:0|max:1000000000',
            // Units of the non-base currency per 1 USD — e.g. 18.50 for ZAR.
            'rate'          => 'required|numeric|gt:0|max:100000000',
            'cashier_id'    => 'nullable|integer|exists:users,id',
            'branch_id'     => 'nullable|integer|exists:branches,id',
            'notes'         => 'nullable|string|max:1000',
        ], [
            'to_currency.different' => 'Choose two different currencies.',
            'from_amount.gt'        => 'Enter the amount being exchanged.',
            'rate.gt'               => 'Enter the exchange rate.',
        ]);

        $from = strtoupper($data['from_currency']);
        $to   = strtoupper($data['to_currency']);
        if ($from !== Currency::BASE && $to !== Currency::BASE) {
            return $this->error('One side of an exchange must be ' . Currency::BASE . ', the base currency.', 422, ['to_currency' => ['One side must be ' . Currency::BASE . '.']]);
        }

        $user = $request->user();
        $branchId = $user->hasRole('admin') && $request->filled('branch_id') ? (int) $data['branch_id'] : $user->branch_id;
        if (! $branchId) {
            return $this->error('Choose the branch the exchange was made at.', 422, ['branch_id' => ['Choose the branch.']]);
        }

        // Whose drawer: theirs unless they say otherwise; null is the branch's safe.
        $cashierId = $request->exists('cashier_id') ? ($data['cashier_id'] ?? null) : $user->id;
        if ($cashierId && (int) $cashierId !== (int) $user->id) {
            $cashier = User::find($cashierId);
            if (! $user->hasRole('admin') && (int) $cashier->branch_id !== (int) $branchId) {
                return $this->error("That cashier works at another branch.", 422, ['cashier_id' => ["That cashier works at another branch."]]);
            }
        }

        $rate = (float) $data['rate'];
        $amount = round((float) $data['from_amount'], 2);
        $toAmount = $from === Currency::BASE ? round($amount * $rate, 2) : round($amount / $rate, 2);
        if ($toAmount <= 0) {
            return $this->error('That amount is too small to exchange at this rate.', 422, ['from_amount' => ['Too small to exchange at this rate.']]);
        }
        $foreign = $from === Currency::BASE ? $to : $from;

        $exchange = CurrencyExchange::create([
            'reference'     => 'FX-' . strtoupper(Str::random(8)),
            'branch_id'     => $branchId,
            'user_id'       => $user->id,
            'cashier_id'    => $cashierId,
            'from_currency' => $from,
            'from_amount'   => $amount,
            'to_currency'   => $to,
            'to_amount'     => $toAmount,
            'rate'          => $rate,
            'system_rate'   => (float) Currency::where('code', $foreign)->value('exchange_rate'),
            'notes'         => $data['notes'] ?? null,
            'exchanged_at'  => now(),
        ]);

        return $this->success($exchange->load('user:id,name', 'cashier:id,name', 'branch:id,name'), 'Exchange recorded', 201);
    }

    /**
     * POST /currency-exchanges/{exchange}/void — a mistake is voided, with a
     * reason, not edited or deleted. Not once the cash it moved has been
     * counted in a closed cash-up or Day End.
     */
    public function void(Request $request, CurrencyExchange $exchange): JsonResponse
    {
        $this->mustReach($request, $exchange->branch_id);
        $data = $request->validate(['reason' => 'required|string|max:500'], ['reason.required' => 'Say why this exchange is being voided.']);

        if ($exchange->voided_at) {
            return $this->error('This exchange has already been voided.', 422);
        }
        $at = $exchange->exchanged_at;
        $inClosedDay = EndOfDay::where('branch_id', $exchange->branch_id)
            ->whereDate('report_date', $at->toDateString())
            ->where('created_at', '>=', $at)
            ->exists();
        $inCashUp = $exchange->cashier_id && ShiftEnd::where('user_id', $exchange->cashier_id)
            ->where('shift_end', '>=', $at)
            ->where(fn ($q) => $q->whereNull('shift_start')->orWhere('shift_start', '<=', $at))
            ->exists();
        if ($inClosedDay || $inCashUp) {
            return $this->error('This exchange is part of a ' . ($inClosedDay ? 'closed day' : 'submitted cash-up') . ' — it can no longer be voided.', 422);
        }

        $exchange->update(['voided_at' => now(), 'voided_by' => $request->user()->id, 'void_reason' => $data['reason']]);

        return $this->success($exchange->fresh(['user:id,name', 'cashier:id,name', 'voider:id,name']), 'Exchange voided');
    }

    private function mustReach(Request $request, ?int $branchId): void
    {
        $user = $request->user();
        abort_unless($user->hasRole('admin') || (int) $branchId === (int) $user->branch_id, 403, 'That belongs to another branch.');
    }
}
