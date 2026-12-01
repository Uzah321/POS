<?php

namespace App\Http\Controllers\Api;

use App\Models\Customer;
use App\Services\Loyalty\LoyaltyCards;
use Illuminate\Http\Request;
use Illuminate\Validation\Rule;

class CustomerController extends BaseApiController
{
    public function index(Request $request): \Illuminate\Http\JsonResponse
    {
        $branchId = $this->effectiveBranchId($request);
        $query = Customer::when($branchId, fn($q) => $q->where('branch_id', $branchId))
            ->when($request->search, function ($q) use ($request) {
                $s = '%' . mb_strtolower($request->search) . '%';
                // Grouped, so the branch filter above still applies to every match.
                $q->where(fn ($w) => $w->whereRaw('LOWER(name) LIKE ?', [$s])
                  ->orWhereRaw('LOWER(email) LIKE ?', [$s])
                  ->orWhereRaw('LOWER(phone) LIKE ?', [$s])
                  ->when(LoyaltyCards::normalize($request->search), fn ($c, $card) => $c->orWhere('loyalty_card_number', $card)));
            })
            ->when(isset($request->is_active), fn($q) => $q->where('is_active', $request->boolean('is_active')));

        return $this->paginated($query->orderBy('name')->paginate($request->per_page ?? 20));
    }

    public function store(Request $request): \Illuminate\Http\JsonResponse
    {
        // Every customer belongs to exactly one branch — only an admin may
        // plant one in a branch other than their own.
        $user = $request->user();
        $branchId = ($user->hasRole('admin') && $request->filled('branch_id'))
            ? (int) $request->branch_id
            : $user->branch_id;

        $data = $request->validate([
            'name'         => 'required|string|max:255',
            'email'        => ['nullable', 'email', Rule::unique('customers')->where(fn($q) => $q->where('branch_id', $branchId))],
            'phone'        => 'nullable|string|max:20',
            'address'      => 'nullable|string',
            'city'         => 'nullable|string',
            'id_number'    => 'nullable|string',
            'date_of_birth' => 'nullable|date|before:today',
            'loyalty_emails' => 'boolean',
            'loyalty_whatsapp' => 'boolean',
            'loyalty_card_number' => 'nullable|string|max:60',
            'credit_limit' => 'nullable|numeric|min:0',
            'notes'        => 'nullable|string',
        ]);
        $data['branch_id'] = $branchId;
        if ($problem = $this->cardProblem($data)) {
            return $this->error($problem, 422, ['loyalty_card_number' => [$problem]]);
        }

        $customer = Customer::create($data);
        return $this->success($customer, 'Customer created', 201);
    }

    public function show(Customer $customer): \Illuminate\Http\JsonResponse
    {
        return $this->success($customer->load('sales', 'loyaltyTransactions', 'creditTransactions'));
    }

    public function update(Request $request, Customer $customer): \Illuminate\Http\JsonResponse
    {
        $data = $request->validate([
            'name'         => 'sometimes|string|max:255',
            'email'        => ['nullable', 'email', Rule::unique('customers')->where(fn($q) => $q->where('branch_id', $customer->branch_id))->ignore($customer->id)],
            'phone'        => 'nullable|string|max:20',
            'address'      => 'nullable|string',
            'city'         => 'nullable|string',
            'id_number'    => 'nullable|string',
            'date_of_birth' => 'nullable|date|before:today',
            'loyalty_emails' => 'boolean',
            'loyalty_whatsapp' => 'boolean',
            'loyalty_card_number' => 'nullable|string|max:60',
            'credit_limit' => 'nullable|numeric|min:0',
            'is_active'    => 'boolean',
            'notes'        => 'nullable|string',
        ]);

        if ($problem = $this->cardProblem($data, $customer->id)) {
            return $this->error($problem, 422, ['loyalty_card_number' => [$problem]]);
        }

        $customer->update($data);
        return $this->success($customer, 'Customer updated');
    }

    /** What's wrong with the loyalty card number being saved: not a card number, or someone else's card. */
    private function cardProblem(array $data, ?int $customerId = null): ?string
    {
        if (! array_key_exists('loyalty_card_number', $data)) {
            return null;
        }
        if ($problem = LoyaltyCards::problem($data['loyalty_card_number'])) {
            return $problem;
        }
        $holder = LoyaltyCards::holder($data['loyalty_card_number'], $customerId);

        return $holder ? 'Loyalty card ' . LoyaltyCards::normalize($data['loyalty_card_number']) . " already belongs to {$holder->name}." : null;
    }

    public function destroy(Customer $customer): \Illuminate\Http\JsonResponse
    {
        $customer->delete();
        return $this->success(null, 'Customer deleted');
    }

    public function purchaseHistory(Customer $customer, Request $request): \Illuminate\Http\JsonResponse
    {
        $sales = $customer->sales()->with('items.product', 'payments')
            ->when($request->date_from, fn($q) => $q->whereDate('created_at', '>=', $request->date_from))
            ->when($request->date_to, fn($q) => $q->whereDate('created_at', '<=', $request->date_to))
            ->latest()->paginate(20);

        return $this->paginated($sales);
    }
}
