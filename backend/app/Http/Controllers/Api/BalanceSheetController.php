<?php

namespace App\Http\Controllers\Api;

use App\Models\BalanceSheetItem;
use App\Models\BalanceSheetSnapshot;
use App\Services\Finance\BalanceSheet;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Validation\Rule;

/**
 * The balance sheet (see App\Services\Finance\BalanceSheet). Viewing needs
 * view_financial_reports; entering lines and saving or deleting copies also
 * needs manage_balance_sheet (both set on the routes). An admin sees the whole
 * business or any one branch; everyone else sees and changes only their own
 * branch.
 */
class BalanceSheetController extends BaseApiController
{
    public function __construct(private BalanceSheet $sheet) {}

    /** GET /balance-sheet — the sheet as at now. */
    public function show(Request $request): JsonResponse
    {
        return $this->success($this->sheet->build($this->effectiveBranchId($request)));
    }

    /** POST /balance-sheet/items — a line the system can't work out (a bank balance, equipment, a loan). */
    public function storeItem(Request $request): JsonResponse
    {
        $data = $this->validateItem($request, true);
        $user = $request->user();
        $item = BalanceSheetItem::create($data + [
            'branch_id'  => $this->branchFor($request),
            'created_by' => $user->id,
            'updated_by' => $user->id,
        ]);

        return $this->success($item->load('branch:id,name'), 'Line added', 201);
    }

    /** PUT /balance-sheet/items/{item} */
    public function updateItem(Request $request, BalanceSheetItem $item): JsonResponse
    {
        $this->mustReach($request, $item->branch_id);
        $data = $this->validateItem($request, false);
        if ($request->user()->hasRole('admin') && $request->exists('branch_id')) {
            $data['branch_id'] = $this->branchFor($request);
        }
        $item->update($data + ['updated_by' => $request->user()->id]);

        return $this->success($item->fresh('branch:id,name'), 'Line updated');
    }

    /** DELETE /balance-sheet/items/{item} */
    public function destroyItem(Request $request, BalanceSheetItem $item): JsonResponse
    {
        $this->mustReach($request, $item->branch_id);
        $item->delete();

        return $this->success(null, 'Line removed');
    }

    /** GET /balance-sheet/snapshots — the saved copies for the sheet being viewed (a branch, or the whole business), newest first. */
    public function snapshots(Request $request): JsonResponse
    {
        $branchId = $this->effectiveBranchId($request);
        $list = BalanceSheetSnapshot::with('creator:id,name')
            ->when($branchId, fn ($q) => $q->where('branch_id', $branchId), fn ($q) => $q->whereNull('branch_id'))
            ->orderByDesc('as_at')->orderByDesc('id')
            ->limit(120)
            ->get(['id', 'branch_id', 'label', 'period', 'as_at', 'total_assets', 'total_liabilities', 'net_assets', 'created_by'])
            ->map(fn ($s) => [
                'id'                => $s->id,
                'label'             => $s->label,
                'as_at'             => $s->as_at?->toIso8601String(),
                'automatic'         => $s->period !== null && $s->created_by === null,
                'saved_by'          => $s->creator?->name,
                'total_assets'      => (float) $s->total_assets,
                'total_liabilities' => (float) $s->total_liabilities,
                'net_assets'        => (float) $s->net_assets,
            ]);

        return $this->success($list);
    }

    /** GET /balance-sheet/snapshots/{snapshot} — a saved copy, as it was. */
    public function snapshot(Request $request, BalanceSheetSnapshot $snapshot): JsonResponse
    {
        $this->mustReach($request, $snapshot->branch_id);

        return $this->success([
            'id'        => $snapshot->id,
            'label'     => $snapshot->label,
            'as_at'     => $snapshot->as_at?->toIso8601String(),
            'automatic' => $snapshot->period !== null && $snapshot->created_by === null,
            'saved_by'  => $snapshot->creator?->name,
            'sheet'     => $snapshot->data,
        ]);
    }

    /** POST /balance-sheet/snapshots — keep a copy of the sheet as it is now. */
    public function storeSnapshot(Request $request): JsonResponse
    {
        $data = $request->validate(['label' => 'nullable|string|max:120']);
        $label = trim((string) ($data['label'] ?? '')) ?: 'Saved ' . now()->format('j M Y');
        $snapshot = $this->sheet->save($this->effectiveBranchId($request), $request->user(), $label);

        return $this->success(['id' => $snapshot->id, 'label' => $snapshot->label, 'as_at' => $snapshot->as_at?->toIso8601String()], 'Balance sheet saved', 201);
    }

    /** DELETE /balance-sheet/snapshots/{snapshot} */
    public function destroySnapshot(Request $request, BalanceSheetSnapshot $snapshot): JsonResponse
    {
        $this->mustReach($request, $snapshot->branch_id);
        $snapshot->delete();

        return $this->success(null, 'Saved copy deleted');
    }

    private function validateItem(Request $request, bool $creating): array
    {
        $required = $creating ? 'required' : 'sometimes';

        $request->validate([
            'section'   => [$required, Rule::in(array_keys(BalanceSheetItem::SECTIONS))],
            'name'      => "{$required}|string|max:120",
            'amount'    => "{$required}|numeric|between:-1000000000000,1000000000000",
            'notes'     => 'nullable|string|max:1000',
            'branch_id' => 'nullable|integer|exists:branches,id',
        ], [
            'section.in' => 'Choose where the line goes: assets, liabilities or equity.',
        ]);

        // branch_id is set by the caller: only an admin may choose it.
        $data = $request->only(['section', 'name', 'amount', 'notes']);
        if (isset($data['name'])) {
            $data['name'] = trim($data['name']);
        }

        return $data;
    }

    /** The branch a new line belongs to: an admin chooses (none: the whole business); anyone else, their own. */
    private function branchFor(Request $request): ?int
    {
        $user = $request->user();
        if ($user->hasRole('admin')) {
            return $request->filled('branch_id') ? (int) $request->branch_id : null;
        }

        return $user->branch_id;
    }

    private function mustReach(Request $request, ?int $branchId): void
    {
        $user = $request->user();
        if ($user->hasRole('admin')) {
            return;
        }
        abort_unless($branchId !== null && $branchId === (int) $user->branch_id, 403, 'That belongs to another branch.');
    }
}
