<?php

namespace App\Http\Controllers\Api;

use App\Models\Branch;
use App\Models\Currency;
use App\Models\EndOfDay;
use App\Models\Sale;
use App\Models\HeldSale;
use App\Services\DayEnd\DayEndReport;
use App\Services\Zimra\FiscalSubmissionService;
use App\Support\ShopTime;
use Illuminate\Http\Request;
use Illuminate\Support\Carbon;
use Illuminate\Support\Facades\DB;

use function Illuminate\Support\defer;

class EndOfDayController extends BaseApiController
{
    /**
     * The branch a Day End is for — each branch closes its own day, from its
     * own sales. An admin picks the branch (else their own, else the main
     * one); everyone else only ever gets their own branch.
     */
    private function dayEndBranchId(Request $request): ?int
    {
        $user = $request->user();
        if (! $user->hasRole('admin')) {
            return $user->branch_id;
        }
        return $request->filled('branch_id')
            ? (int) $request->branch_id
            : ($user->branch_id ?? Branch::where('is_main', true)->value('id') ?? Branch::orderBy('id')->value('id'));
    }

    public function __construct(private DayEndReport $report) {}

    /** GET /end-of-day/summary — the day's figures on the Day End page (a closed day as it was closed). */
    public function summary(Request $request): \Illuminate\Http\JsonResponse
    {
        $request->validate(['date' => 'nullable|date']);
        $branchId = $this->dayEndBranchId($request);
        $date     = $request->filled('date') ? Carbon::parse($request->date)->toDateString() : ShopTime::today();

        return $this->success($this->report->figures($branchId, $date) + [
            'fiscal_days' => $branchId ? app(FiscalSubmissionService::class)->dayStatusForBranch((int) $branchId) : [],
        ]);
    }

    /**
     * GET /end-of-day/report — the same figures with the lines behind them
     * (every sale, what sold, refunds, expenses), for the PDF and Excel
     * downloads.
     */
    public function report(Request $request): \Illuminate\Http\JsonResponse
    {
        $request->validate(['date' => 'required|date']);

        return $this->success($this->report->figures($this->dayEndBranchId($request), Carbon::parse($request->date)->toDateString(), true));
    }

    /** POST /end-of-day — manager submits EOD */
    public function store(Request $request): \Illuminate\Http\JsonResponse
    {
        $data = $request->validate([
            'branch_id'    => 'nullable|exists:branches,id',
            'report_date'  => 'required|date',
            'opening_cash' => 'required|numeric|min:0',
            // Cash counted in each currency (code => amount). Older tills send one total in USD instead.
            'counts'       => 'nullable|array',
            'counts.*'     => 'numeric|min:0|max:1000000000',
            'actual_cash'  => 'required_without:counts|nullable|numeric|min:0',
            'notes'        => 'nullable|string|max:1000',
        ]);

        // Each branch closes its own day — only an admin may close another branch's.
        $branchId = $this->dayEndBranchId($request);
        if (! $branchId) {
            return $this->error('You need to belong to a branch to close its day.', 422);
        }
        if ($request->filled('branch_id') && (int) $request->branch_id !== $branchId) {
            return $this->error("You can only close your own branch's day.", 403);
        }
        $data['branch_id'] = $branchId;
        $data['report_date'] = Carbon::parse($data['report_date'])->toDateString();

        // Prevent duplicate EOD for same branch+date
        if (EndOfDay::where('branch_id', $data['branch_id'])->whereDate('report_date', $data['report_date'])->exists()) {
            return $this->error('End of day report already submitted for this date.', 422);
        }

        // The same figures the page showed (the day isn't closed yet, so all of it), against the count.
        $counts = isset($data['counts'])
            ? collect($data['counts'])->mapWithKeys(fn ($v, $code) => [strtoupper((string) $code) => (float) $v])->only(Currency::pluck('code')->all())->all()
            : null;
        $day = $this->report->figures($branchId, $data['report_date'], false, $counts);
        $data['actual_cash'] = $counts !== null ? $day['counted_cash'] : (float) $data['actual_cash'];

        // "Opening cash" is the float for the NEXT day, so it isn't part of today's expected cash.
        $expectedCash = $day['expected_cash'];
        $difference   = $data['actual_cash'] - $expectedCash;

        [$eod, $clearedOrders] = DB::transaction(function () use ($data, $request, $day, $expectedCash, $difference) {
            $eod = EndOfDay::create([
                'branch_id'            => $data['branch_id'],
                'user_id'              => $request->user()->id,
                'report_date'          => $data['report_date'],
                'opening_cash'         => $data['opening_cash'],
                'cash_sales'           => $day['cash_sales'],
                'card_sales'           => $day['card_sales'],
                'mobile_money_sales'   => $day['mobile_money_sales'],
                'other_sales'          => $day['other_sales'],
                'points_sales'         => $day['points_sales'],
                'total_sales'          => $day['total_sales'],
                'total_transactions'   => $day['total_transactions'],
                'total_refunds'        => $day['total_refunds'],
                'total_expenses'       => $day['total_expenses'],
                'total_salaries'       => $day['total_salaries'],
                'total_rent_paid'      => $day['total_rent_paid'],
                'expected_cash'        => $expectedCash,
                'actual_cash'          => $data['actual_cash'],
                'difference'           => $difference,
                // Each currency's expected, counted and variance, with the rate used to add them up.
                'currency_counts'      => $day['cash_by_currency'],
                'notes'                => $data['notes'] ?? null,
                'status'               => 'closed',
                // Order numbers start again at 1 after this sale (Sale::nextOrderNumber)
                'last_sale_id'         => Sale::where('branch_id', $data['branch_id'])->max('id') ?? 0,
            ]);

            // Completed sales already live permanently in the `sales` table and
            // stay fully queryable via Reports by date — nothing to clear there.
            // Held/open orders never became real transactions though, so once the
            // day is officially closed they shouldn't roll over silently into
            // tomorrow's till.
            $clearedOrders = HeldSale::where('branch_id', $data['branch_id'])->delete();

            return [$eod, $clearedOrders];
        });

        // The ZIMRA fiscal day closes with the day, on every till of the
        // branch: owed from now, and closed once the till has this answer —
        // ZIMRA being slow or out of reach never holds Day End up. A close
        // that doesn't go through is retried by the tills' sync poll, and the
        // first order after this opens the next day.
        $fiscal = app(FiscalSubmissionService::class);
        $fiscal->dayEnded($data['branch_id']);
        defer(fn () => $fiscal->closeDaysForBranch($data['branch_id']));

        return $this->success(
            [
                'end_of_day' => $eod->load('user', 'branch'),
                'cleared_orders' => $clearedOrders,
                'fiscal_days' => $fiscal->dayStatusForBranch($data['branch_id']),
            ],
            'End of day submitted successfully',
            201
        );
    }

    /** GET /end-of-day — list EOD reports */
    public function index(Request $request): \Illuminate\Http\JsonResponse
    {
        // An admin sees the branch asked for, or every branch; anyone else only their own.
        $branchId = $this->effectiveBranchId($request);
        $query = EndOfDay::with('user:id,name,username', 'branch:id,name')
            ->when($branchId, fn($q) => $q->where('branch_id', $branchId))
            ->when($request->month, function ($q) use ($request) {
                [$year, $month] = explode('-', $request->month);
                $q->whereYear('report_date', $year)->whereMonth('report_date', $month);
            });

        return $this->paginated($query->orderByDesc('report_date')->paginate($request->per_page ?? 31));
    }
}
