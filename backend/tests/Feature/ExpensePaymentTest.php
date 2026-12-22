<?php

namespace Tests\Feature;

use App\Models\BalanceSheetItem;
use App\Models\Branch;
use App\Models\CashflowEntry;
use App\Models\Currency;
use App\Models\Expense;
use App\Models\ExpenseCategory;
use App\Models\Product;
use App\Models\Rental;
use App\Models\RentalPayment;
use App\Models\Stock;
use App\Models\User;
use App\Models\Warehouse;
use App\Support\OperatingCosts;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Spatie\Permission\Models\Permission;
use Spatie\Permission\Models\Role;
use Spatie\Permission\PermissionRegistrar;
use App\Support\ShopTime;
use Tests\TestCase;

/**
 * An expense recorded unpaid and paid later: where the money came from (a
 * till's cash, a balance sheet money line, elsewhere), and the profit, cash-up,
 * Day End, balance sheet, Cashflow and Rentals pages following it.
 */
class ExpensePaymentTest extends TestCase
{
    use RefreshDatabase;

    private Branch $branch;
    private User $accountant;   // manages expenses and the balance sheet
    private User $cashier;      // records expenses, nothing more
    private int $rent;
    private int $utilities;
    private string $today;

    protected function setUp(): void
    {
        parent::setUp();
        $this->withoutDefer();
        $this->today = ShopTime::today();

        $this->branch = Branch::create(['name' => 'Main', 'code' => 'MAIN', 'currency' => 'USD', 'is_active' => true, 'is_main' => true]);
        Warehouse::create(['name' => 'Main WH', 'code' => 'WH-MAIN', 'branch_id' => $this->branch->id, 'is_active' => true, 'is_default' => true]);
        Currency::updateOrCreate(['code' => 'USD'], ['name' => 'US Dollar', 'symbol' => '$', 'exchange_rate' => 1, 'is_default' => true, 'is_active' => true]);
        Currency::updateOrCreate(['code' => 'ZWG'], ['name' => 'ZiG', 'symbol' => 'ZiG', 'exchange_rate' => 26.8, 'is_default' => false, 'is_active' => true]);

        foreach (['view_expenses', 'manage_expenses', 'view_reports', 'view_financial_reports', 'manage_balance_sheet', 'manage_day_end', 'create_sales'] as $name) {
            Permission::firstOrCreate(['name' => $name, 'guard_name' => 'web']);
        }
        Role::firstOrCreate(['name' => 'accountant', 'guard_name' => 'web'])
            ->syncPermissions(['view_expenses', 'manage_expenses', 'view_reports', 'view_financial_reports', 'manage_balance_sheet', 'manage_day_end', 'create_sales']);
        Role::firstOrCreate(['name' => 'cashier', 'guard_name' => 'web'])->syncPermissions(['view_expenses', 'create_sales']);
        app(PermissionRegistrar::class)->forgetCachedPermissions();
        $this->accountant = tap(User::factory()->create(['branch_id' => $this->branch->id, 'name' => 'Rudo']))->assignRole('accountant');
        $this->cashier = tap(User::factory()->create(['branch_id' => $this->branch->id, 'name' => 'Tendai']))->assignRole('cashier');

        $this->rent = ExpenseCategory::where('name', 'Rent')->value('id');
        $this->utilities = ExpenseCategory::where('name', 'Utilities')->value('id');
    }

    private function record(array $data, ?User $as = null)
    {
        return $this->actingAs($as ?? $this->accountant, 'sanctum')->postJson('/api/expenses', $data + [
            'description' => 'ZESA electricity', 'amount' => 40, 'expense_category_id' => $this->utilities,
            'expense_date' => $this->today, 'payment_method' => 'cash',
        ]);
    }

    private function pay(int $id, array $data, ?User $as = null)
    {
        return $this->actingAs($as ?? $this->accountant, 'sanctum')->postJson("/api/expenses/{$id}/pay", $data);
    }

    private function costs(): array
    {
        return OperatingCosts::forPeriod($this->branch->id, $this->today, $this->today);
    }

    private function balanceSheet(): array
    {
        return $this->actingAs($this->accountant, 'sanctum')->getJson('/api/balance-sheet?branch_id=' . $this->branch->id)->assertOk()->json('data');
    }

    private function sheetLine(string $key): ?array
    {
        return collect($this->balanceSheet()['sections'])->flatMap(fn ($s) => $s['lines'])->firstWhere('key', $key);
    }

    private function sellForCash(float $amount): void
    {
        $product = Product::create(['name' => 'Item', 'slug' => 'item-' . uniqid(), 'sku' => uniqid(), 'branch_id' => $this->branch->id,
            'cost_price' => 1, 'selling_price' => $amount, 'is_active' => true, 'track_stock' => true]);
        Stock::create(['product_id' => $product->id, 'warehouse_id' => Warehouse::value('id'), 'quantity' => 10]);
        $this->actingAs($this->cashier, 'sanctum')->postJson('/api/sales', [
            'branch_id' => $this->branch->id,
            'items'     => [['product_id' => $product->id, 'quantity' => 1, 'unit_price' => $amount]],
            'payments'  => [['method' => 'cash', 'amount' => $amount]],
            'currency_code' => 'USD', 'exchange_rate' => 1,
        ])->assertCreated();
    }

    public function test_an_unpaid_expense_is_owed_not_spent(): void
    {
        $id = $this->record(['paid' => false])->assertCreated()->assertJsonPath('data.paid_on', null)->json('data.id');

        $this->assertSame(0.0, $this->costs()['expenses']);
        $this->assertEqualsWithDelta(40, $this->sheetLine('auto:expenses')['amount'], 0.0001);
        $this->assertSame(0, CashflowEntry::count());

        $list = $this->actingAs($this->accountant, 'sanctum')->getJson('/api/expenses?status=unpaid')->assertOk();
        $this->assertSame([$id], $list->json('data.data.*.id'));
        $this->assertEqualsWithDelta(40, $list->json('summary.unpaid_total'), 0.0001);
        $this->assertSame(1, $list->json('summary.unpaid_count'));
        $this->assertSame([], $this->actingAs($this->accountant, 'sanctum')->getJson('/api/expenses?status=paid')->json('data.data'));
    }

    public function test_marking_it_paid_spends_it_on_the_day_it_was_paid(): void
    {
        $id = $this->record(['paid' => false, 'expense_date' => now()->subDays(3)->toDateString()])->json('data.id');

        $this->pay($id, ['paid_from' => 'elsewhere', 'paid_on' => $this->today, 'payment_method' => 'bank_transfer'])
            ->assertOk()
            ->assertJsonPath('data.paid_on', $this->today)
            ->assertJsonPath('data.paid_from', 'elsewhere')
            ->assertJsonPath('data.payment_method', 'bank_transfer');

        $this->assertEqualsWithDelta(40, $this->costs()['expenses'], 0.0001);   // today, not the bill's date
        $this->assertNull($this->sheetLine('auto:expenses'));
        $entry = CashflowEntry::sole();
        $this->assertSame(['outflow', 'expense', 'Utilities: ZESA electricity', $this->today, $id],
            [$entry->flow_type, $entry->category, $entry->description, $entry->entry_date->toDateString(), $entry->expense_id]);

        $this->pay($id, ['paid_from' => 'elsewhere'])->assertUnprocessable();   // already paid

        $this->actingAs($this->accountant, 'sanctum')->postJson("/api/expenses/{$id}/unpay")->assertOk()->assertJsonPath('data.paid_on', null);
        $this->assertSame(0.0, $this->costs()['expenses']);
        $this->assertSame(0, CashflowEntry::count());
    }

    public function test_an_expense_recorded_without_saying_is_paid_as_before(): void
    {
        $this->record([])->assertCreated()->assertJsonPath('data.paid_on', $this->today)->assertJsonPath('data.paid_from', 'elsewhere');

        $this->assertEqualsWithDelta(40, $this->costs()['expenses'], 0.0001);
    }

    public function test_paid_from_the_till_the_drawer_expects_less_cash(): void
    {
        $this->sellForCash(100);

        // ZiG 268 out of Tendai's drawer: $10 at 26.8.
        $this->record(['amount' => 10, 'paid_from' => 'till', 'paid_currency' => 'ZWG', 'paid_rate' => 26.8], $this->cashier)
            ->assertCreated()
            ->assertJsonPath('data.drawer_user_id', $this->cashier->id);

        $shift = $this->actingAs($this->cashier, 'sanctum')->getJson('/api/shift-end/summary')->assertOk()->json('data');
        $zig = collect($shift['cash_by_currency'])->firstWhere('code', 'ZWG');
        $this->assertEqualsWithDelta(268, $zig['paid_out'], 0.001);
        $this->assertEqualsWithDelta(-268, $zig['expected'], 0.001);
        $this->assertEqualsWithDelta(90, $shift['expected_cash'], 0.001);   // $100 taken, $10 paid out
        $this->assertSame('ZESA electricity', $shift['paid_out'][0]['description']);

        $day = $this->actingAs($this->accountant, 'sanctum')->getJson('/api/end-of-day/report?date=' . $this->today)->assertOk()->json('data');
        $this->assertEqualsWithDelta(90, $day['expected_cash'], 0.001);
        $this->assertCount(1, $day['paid_out']);
        $this->assertSame('till', $day['expenses'][0]['paid_from']);
    }

    public function test_a_till_payment_counted_in_a_cash_up_stays(): void
    {
        $this->sellForCash(50);
        $id = $this->record(['amount' => 5, 'paid_from' => 'till'], $this->cashier)->json('data.id');
        // A manager opens the cashier's cash-up with their password (the factory's).
        tap(User::factory()->create(['branch_id' => $this->branch->id, 'name' => 'Chipo']))->assignRole(Role::firstOrCreate(['name' => 'manager', 'guard_name' => 'web']));
        $pass = $this->actingAs($this->cashier, 'sanctum')->postJson('/api/shift-end/open', ['password' => 'password'])->assertOk()->json('data.pass');
        $this->actingAs($this->cashier, 'sanctum')->postJson('/api/shift-end', ['counts' => ['USD' => 45], 'manager_pass' => $pass])->assertCreated();

        $this->actingAs($this->cashier, 'sanctum')->postJson("/api/expenses/{$id}/unpay")->assertUnprocessable()->assertJsonValidationErrors('paid_from');
        $this->actingAs($this->cashier, 'sanctum')->deleteJson("/api/expenses/{$id}")->assertUnprocessable();
        $this->actingAs($this->cashier, 'sanctum')->putJson("/api/expenses/{$id}", ['amount' => 6])->assertUnprocessable();
        $this->actingAs($this->cashier, 'sanctum')->putJson("/api/expenses/{$id}", ['description' => 'Bread for staff'])->assertOk();
        $this->assertTrue(Expense::find($id)->isPaid());
    }

    public function test_paid_from_a_balance_sheet_line_that_line_goes_down(): void
    {
        $bank = BalanceSheetItem::create(['branch_id' => null, 'section' => 'current_assets', 'name' => 'CBZ bank', 'amount' => 1000]);

        $id = $this->record(['paid' => false, 'amount' => 300])->json('data.id');
        $this->pay($id, ['paid_from' => 'account', 'balance_sheet_item_id' => $bank->id, 'paid_on' => $this->today])
            ->assertOk()->assertJsonPath('data.balance_sheet_item.name', 'CBZ bank');
        $this->assertEqualsWithDelta(700, (float) $bank->fresh()->amount, 0.0001);

        // A changed amount moves the line by the difference; unpaying puts it all back.
        $this->actingAs($this->accountant, 'sanctum')->putJson("/api/expenses/{$id}", ['amount' => 350])->assertOk();
        $this->assertEqualsWithDelta(650, (float) $bank->fresh()->amount, 0.0001);
        $this->assertEqualsWithDelta(350, (float) CashflowEntry::sole()->amount, 0.0001);

        $this->actingAs($this->accountant, 'sanctum')->postJson("/api/expenses/{$id}/unpay")->assertOk();
        $this->assertEqualsWithDelta(1000, (float) $bank->fresh()->amount, 0.0001);

        $this->pay($id, ['paid_from' => 'account', 'balance_sheet_item_id' => $bank->id])->assertOk();
        $this->actingAs($this->accountant, 'sanctum')->deleteJson("/api/expenses/{$id}")->assertOk();
        $this->assertEqualsWithDelta(1000, (float) $bank->fresh()->amount, 0.0001);
        $this->assertSame(0, CashflowEntry::count());
    }

    public function test_only_a_balance_sheet_manager_pays_from_its_lines(): void
    {
        $bank = BalanceSheetItem::create(['section' => 'current_assets', 'name' => 'CBZ bank', 'amount' => 1000]);
        $loan = BalanceSheetItem::create(['section' => 'long_term_liabilities', 'name' => 'Loan', 'amount' => 5000]);

        $this->record(['paid_from' => 'account', 'balance_sheet_item_id' => $bank->id], $this->cashier)->assertUnprocessable()->assertJsonValidationErrors('paid_from');
        $this->record(['paid_from' => 'account', 'balance_sheet_item_id' => $loan->id])->assertUnprocessable()->assertJsonValidationErrors('balance_sheet_item_id');
        $this->assertSame(0, Expense::count());

        $options = $this->actingAs($this->accountant, 'sanctum')->getJson('/api/expenses/payment-options')->assertOk()->json('data');
        $this->assertSame(['CBZ bank'], array_column($options['accounts'], 'name'));
        $this->assertSame([], $this->actingAs($this->cashier, 'sanctum')->getJson('/api/expenses/payment-options')->json('data.accounts'));
    }

    public function test_rent_for_a_lease_shows_on_the_rentals_page_and_counts_once(): void
    {
        $lease = Rental::create(['branch_id' => $this->branch->id, 'created_by' => $this->accountant->id, 'property_name' => 'Shop 4, Fort Street',
            'tenant_name' => 'Landlord', 'monthly_amount' => 500, 'lease_start' => '2026-01-01', 'flow_type' => 'expense', 'status' => 'active']);

        $id = $this->record(['paid' => false, 'description' => 'December rent', 'amount' => 500, 'expense_category_id' => $this->rent, 'rental_id' => $lease->id])
            ->assertCreated()->assertJsonPath('data.rental.property_name', 'Shop 4, Fort Street')->json('data.id');
        $this->assertSame(0, RentalPayment::count());   // owed, not paid

        $this->pay($id, ['paid_from' => 'elsewhere', 'paid_on' => $this->today])->assertOk();
        $payment = RentalPayment::sole();
        $this->assertSame([$lease->id, substr($this->today, 0, 7), 500.0, $id], [$payment->rental_id, $payment->period, (float) $payment->amount, $payment->expense_id]);
        $this->assertSame([$payment->id], $this->actingAs($this->accountant, 'sanctum')->getJson("/api/rentals/{$lease->id}/payments")->json('data.data.*.id'));

        $costs = $this->costs();
        $this->assertEqualsWithDelta(500, $costs['total'], 0.0001);   // once, as the expense
        $this->assertEqualsWithDelta(0, $costs['rent'], 0.0001);

        $this->actingAs($this->accountant, 'sanctum')->postJson("/api/expenses/{$id}/unpay")->assertOk();
        $this->assertSame(0, RentalPayment::count());
    }

    public function test_rent_can_only_be_linked_to_a_lease_the_branch_pays(): void
    {
        $collected = Rental::create(['branch_id' => $this->branch->id, 'created_by' => $this->accountant->id, 'property_name' => 'Flat 2',
            'tenant_name' => 'Tenant', 'monthly_amount' => 200, 'lease_start' => '2026-01-01', 'flow_type' => 'income', 'status' => 'active']);

        $this->record(['expense_category_id' => $this->rent, 'rental_id' => $collected->id])->assertUnprocessable()->assertJsonValidationErrors('rental_id');
    }

    public function test_a_paid_expenses_cashflow_entry_changes_only_on_the_expenses_page(): void
    {
        $this->record([])->assertCreated();
        $entry = CashflowEntry::sole();

        $this->actingAs($this->accountant, 'sanctum')->putJson("/api/cashflow/{$entry->id}", ['amount' => 1])->assertUnprocessable();
        $this->actingAs($this->accountant, 'sanctum')->deleteJson("/api/cashflow/{$entry->id}")->assertUnprocessable();
        $this->assertEqualsWithDelta(40, (float) $entry->fresh()->amount, 0.0001);
    }

    public function test_an_entry_typed_on_the_cashflow_page_can_be_changed_and_deleted(): void
    {
        $id = $this->actingAs($this->accountant, 'sanctum')->postJson('/api/cashflow', [
            'branch_id' => $this->branch->id, 'flow_type' => 'inflow', 'category' => 'safe_deposit', 'description' => 'Float', 'amount' => 20, 'entry_date' => $this->today,
        ])->assertCreated()->json('data.id');

        $this->actingAs($this->accountant, 'sanctum')->putJson("/api/cashflow/{$id}", ['amount' => 25])->assertOk();
        $this->assertEqualsWithDelta(25, (float) CashflowEntry::find($id)->amount, 0.0001);
        $this->actingAs($this->accountant, 'sanctum')->deleteJson("/api/cashflow/{$id}")->assertOk();
        $this->assertNull(CashflowEntry::find($id));
    }
}
