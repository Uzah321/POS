<?php

namespace App\Services\Finance;

use App\Models\BalanceSheetItem;
use App\Models\BalanceSheetSnapshot;
use App\Models\Branch;
use App\Models\Customer;
use App\Models\EcocashTransaction;
use App\Models\EndOfDay;
use App\Models\Expense;
use App\Models\Layby;
use App\Models\Salary;
use App\Models\User;
use App\Services\Loyalty\LoyaltyService;
use App\Support\StockValuation;
use Illuminate\Support\Facades\DB;

/**
 * The balance sheet: what the business owns, what it owes, and what is left
 * for the owners, as at now.
 *
 * The system fills in what it records itself — stock and ingredients at cost,
 * the EcoCash float, salaries, commission and expenses not yet paid, layby deposits held
 * for customers, loyalty points customers can still spend. Everything else
 * (bank and cash balances, equipment, loans, capital put in) is entered as
 * BalanceSheetItem lines. The POS keeps no full double-entry ledger, so the
 * owner's equity is worked out: assets less liabilities, less any equity lines
 * entered, leaves the profit kept in the business. The sheet therefore always
 * balances; how true it is depends on the lines entered.
 *
 * Amounts are in the base currency (USD). A branch id narrows everything to
 * that branch; null is the whole business, including lines that belong to no
 * branch.
 */
class BalanceSheet
{
    public const ASSET_SECTIONS = ['current_assets', 'fixed_assets'];
    public const LIABILITY_SECTIONS = ['current_liabilities', 'long_term_liabilities'];

    public function __construct(private LoyaltyService $loyalty) {}

    public function build(?int $branchId): array
    {
        $items = BalanceSheetItem::with('branch:id,name', 'updater:id,name')
            ->when($branchId, fn ($q) => $q->where('branch_id', $branchId))
            ->orderBy('id')
            ->get();
        $auto = $this->automaticLines($branchId);

        $sections = [];
        foreach (array_merge(self::ASSET_SECTIONS, self::LIABILITY_SECTIONS) as $key) {
            $lines = array_merge(
                $auto[$key] ?? [],
                $items->where('section', $key)->map(fn ($item) => $this->itemLine($item))->values()->all(),
            );
            $sections[$key] = $this->section($key, $lines);
        }

        $total = fn (array $keys) => round(array_sum(array_map(fn ($k) => $sections[$k]['total'], $keys)), 6);
        $assets = $total(self::ASSET_SECTIONS);
        $liabilities = $total(self::LIABILITY_SECTIONS);
        $netAssets = round($assets - $liabilities, 6);

        $equityLines = $items->where('section', 'equity')->map(fn ($item) => $this->itemLine($item))->values()->all();
        $entered = round(array_sum(array_column($equityLines, 'amount')), 6);
        $retained = round($netAssets - $entered, 6);
        $equityLines[] = [
            'key'    => 'auto:retained',
            'name'   => 'Retained profit',
            'amount' => $retained,
            'auto'   => true,
            'detail' => $entered != 0.0
                ? 'Assets less liabilities, less the equity lines above: profit kept in the business (a loss when negative).'
                : 'Assets less liabilities: what the business is worth to its owners. Add the capital put in to split it out.',
        ];
        $sections['equity'] = $this->section('equity', $equityLines);

        $currentAssets = $sections['current_assets']['total'];
        $currentLiabilities = $sections['current_liabilities']['total'];

        return [
            'as_at'     => now()->toIso8601String(),
            'branch_id' => $branchId,
            'branch'    => $branchId ? Branch::whereKey($branchId)->value('name') : null,
            'sections'  => array_values($sections),
            'totals'    => [
                'current_assets'         => $currentAssets,
                'fixed_assets'           => $sections['fixed_assets']['total'],
                'total_assets'           => $assets,
                'current_liabilities'    => $currentLiabilities,
                'long_term_liabilities'  => $sections['long_term_liabilities']['total'],
                'total_liabilities'      => $liabilities,
                'net_assets'             => $netAssets,
                'equity_entered'         => $entered,
                'retained_profit'        => $retained,
                'total_equity'           => $netAssets,
                'liabilities_and_equity' => round($liabilities + $netAssets, 6),
                'working_capital'        => round($currentAssets - $currentLiabilities, 6),
                // Current assets for each 1.00 owed within the year; null when nothing is owed.
                'current_ratio'          => $currentLiabilities > 0 ? round($currentAssets / $currentLiabilities, 2) : null,
            ],
            'entered_lines' => $items->count(),
            'cash_counts'   => $this->lastCashCounts($branchId),
        ];
    }

    /** Keep a dated copy of the sheet as it is now. */
    public function save(?int $branchId, ?User $user, string $label, ?string $period = null): BalanceSheetSnapshot
    {
        $sheet = $this->build($branchId);

        return BalanceSheetSnapshot::create([
            'branch_id'         => $branchId,
            'label'             => $label,
            'period'            => $period,
            'as_at'             => now(),
            'total_assets'      => $sheet['totals']['total_assets'],
            'total_liabilities' => $sheet['totals']['total_liabilities'],
            'net_assets'        => $sheet['totals']['net_assets'],
            'data'              => $sheet,
            'created_by'        => $user?->id,
        ]);
    }

    /**
     * The copies kept at the end of a month: the whole business, and each
     * active branch. Safe to run again — a month already saved is skipped.
     * Returns how many were saved.
     */
    public function saveMonthEnd(\DateTimeInterface $monthEnded): int
    {
        $period = $monthEnded->format('Y-m');
        $label = 'End of ' . $monthEnded->format('F Y');
        $saved = 0;

        $targets = array_merge([null], Branch::where('is_active', true)->orderBy('id')->pluck('id')->all());
        foreach ($targets as $branchId) {
            $exists = BalanceSheetSnapshot::where('period', $period)
                ->when($branchId, fn ($q) => $q->where('branch_id', $branchId), fn ($q) => $q->whereNull('branch_id'))
                ->exists();
            if (! $exists) {
                $this->save($branchId, null, $label, $period);
                $saved++;
            }
        }

        return $saved;
    }

    /** @return array<string, list<array>> the system's own lines, by section; a line with nothing in it is left out (stock always shows). */
    private function automaticLines(?int $branchId): array
    {
        $lines = [];

        $stock = StockValuation::byProduct(StockValuation::products($branchId));
        $noCost = $stock->where('no_cost', true)->count();
        $lines['current_assets'][] = $this->autoLine('auto:stock', 'Stock on hand (at cost)', (float) $stock->sum('cost_value'),
            number_format($stock->count()) . ' ' . ($stock->count() === 1 ? 'product' : 'products') . ' in stock'
            . ($noCost ? ' · ' . number_format($noCost) . ' with no cost price, counted at 0' : ''), '/inventory');

        $ingredients = StockValuation::ingredients($branchId);
        if ($ingredients['items'] > 0) {
            $lines['current_assets'][] = $this->autoLine('auto:ingredients', 'Ingredients on hand (at cost)', $ingredients['value'],
                number_format($ingredients['items']) . ' ' . ($ingredients['items'] === 1 ? 'ingredient' : 'ingredients') . ' in stock'
                . ($ingredients['without_cost'] ? ' · ' . number_format($ingredients['without_cost']) . ' with no cost price, counted at 0' : ''), '/ingredients');
        }

        $float = $this->ecocashFloat($branchId);
        if ($float !== null) {
            $lines['current_assets'][] = $this->autoLine('auto:ecocash_float', 'EcoCash agent float', $float, 'The float after the last EcoCash transaction', '/ecocash');
        }

        $salaries = Salary::where('status', 'pending')
            ->when($branchId, fn ($q) => $q->where('branch_id', $branchId))
            ->selectRaw('COUNT(*) as n, COALESCE(SUM(gross_salary), 0) as total')->first();
        if ((int) $salaries->n > 0) {
            $lines['current_liabilities'][] = $this->autoLine('auto:salaries', 'Salaries not yet paid', (float) $salaries->total,
                number_format((int) $salaries->n) . ' ' . ((int) $salaries->n === 1 ? 'payslip' : 'payslips') . ' marked pending, gross pay (PAYE and NSSA included)', '/salaries');
        }

        $bills = Expense::unpaid()
            ->where('status', 'approved')
            ->when($branchId, fn ($q) => $q->where('branch_id', $branchId))
            ->selectRaw('COUNT(*) as n, COALESCE(SUM(amount), 0) as total')->first();
        if ((int) $bills->n > 0) {
            $lines['current_liabilities'][] = $this->autoLine('auto:expenses', 'Expenses not yet paid', (float) $bills->total,
                number_format((int) $bills->n) . ' ' . ((int) $bills->n === 1 ? 'expense' : 'expenses') . ' recorded on the Expenses page and not marked paid', '/expenses');
        }

        $commission = DB::table('commissions')
            ->join('sales', 'sales.id', '=', 'commissions.sale_id')
            ->where('commissions.status', 'pending')
            ->when($branchId, fn ($q) => $q->where('sales.branch_id', $branchId))
            ->selectRaw('COUNT(*) as n, COALESCE(SUM(commissions.amount), 0) as total')->first();
        if ((int) $commission->n > 0) {
            $lines['current_liabilities'][] = $this->autoLine('auto:commission', 'Staff commission not yet paid', (float) $commission->total,
                number_format((int) $commission->n) . ' unpaid commission ' . ((int) $commission->n === 1 ? 'entry' : 'entries'), '/commissions');
        }

        $laybys = Layby::whereIn('status', ['pending', 'partial'])
            ->when($branchId, fn ($q) => $q->where('branch_id', $branchId))
            ->selectRaw('COUNT(*) as n, COALESCE(SUM(deposit_paid), 0) as total')->first();
        if ((float) $laybys->total > 0) {
            $lines['current_liabilities'][] = $this->autoLine('auto:laybys', 'Layby deposits held for customers', (float) $laybys->total,
                'Paid so far on ' . number_format((int) $laybys->n) . ' open ' . ((int) $laybys->n === 1 ? 'layby' : 'laybys') . ' — the goods are still in stock', '/laybys');
        }

        if ($this->loyalty->settings()->redemptionEnabled()) {
            $points = (int) Customer::when($branchId, fn ($q) => $q->where('branch_id', $branchId))->sum('loyalty_points');
            if ($points > 0) {
                $lines['current_liabilities'][] = $this->autoLine('auto:loyalty', 'Loyalty points customers can still spend', $this->loyalty->calculator()->value($points),
                    number_format($points) . ' points at their redemption value', '/loyalty');
            }
        }

        return $lines;
    }

    /** The EcoCash float now (each branch's float after its last transaction, added up), or null when EcoCash isn't used. */
    private function ecocashFloat(?int $branchId): ?float
    {
        $branches = EcocashTransaction::where('status', 'completed')
            ->when($branchId, fn ($q) => $q->where('branch_id', $branchId))
            ->distinct()->pluck('branch_id');
        if ($branches->isEmpty()) {
            return null;
        }

        return (float) $branches->sum(fn ($id) => (float) EcocashTransaction::where('status', 'completed')
            ->when($id, fn ($q) => $q->where('branch_id', $id), fn ($q) => $q->whereNull('branch_id'))
            ->orderByDesc('transaction_date')->orderByDesc('id')
            ->value('float_after'));
    }

    /** The cash counted at each branch's last End of Day — a guide for the cash line, which only the owner can enter. */
    private function lastCashCounts(?int $branchId): array
    {
        $latest = EndOfDay::selectRaw('MAX(id)')
            ->when($branchId, fn ($q) => $q->where('branch_id', $branchId))
            ->groupBy('branch_id');

        return EndOfDay::with('branch:id,name')->whereIn('id', $latest)->orderBy('branch_id')->get()
            ->map(fn ($e) => [
                'branch' => $e->branch?->name,
                'date'   => $e->report_date?->toDateString(),
                'amount' => (float) $e->actual_cash,
            ])->values()->all();
    }

    private function section(string $key, array $lines): array
    {
        return [
            'key'   => $key,
            'title' => BalanceSheetItem::SECTIONS[$key],
            'lines' => $lines,
            'total' => round(array_sum(array_column($lines, 'amount')), 6),
        ];
    }

    private function autoLine(string $key, string $name, float $amount, string $detail, string $link): array
    {
        return ['key' => $key, 'name' => $name, 'amount' => round($amount, 6), 'auto' => true, 'detail' => $detail, 'link' => $link];
    }

    private function itemLine(BalanceSheetItem $item): array
    {
        return [
            'key'        => 'item:' . $item->id,
            'id'         => $item->id,
            'name'       => $item->name,
            'amount'     => round((float) $item->amount, 6),
            'auto'       => false,
            'section'    => $item->section,
            'notes'      => $item->notes,
            'branch_id'  => $item->branch_id,
            'branch'     => $item->branch?->name,
            'updated_at' => $item->updated_at?->toIso8601String(),
            'updated_by' => $item->updater?->name,
        ];
    }
}
