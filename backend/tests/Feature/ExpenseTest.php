<?php

namespace Tests\Feature;

use App\Models\Branch;
use App\Models\Expense;
use App\Models\ExpenseCategory;
use App\Models\User;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Spatie\Permission\Models\Permission;
use Spatie\Permission\Models\Role;
use Tests\TestCase;

/** Recording expenses from the Expenses page, and their reaching the profit & loss. */
class ExpenseTest extends TestCase
{
    use RefreshDatabase;

    private Branch $branch;
    private Branch $town;
    private User $accountant;
    private User $admin;
    private int $category;

    protected function setUp(): void
    {
        parent::setUp();

        $this->branch = Branch::create(['name' => 'Main', 'code' => 'MAIN', 'currency' => 'USD', 'is_active' => true, 'is_main' => true]);
        $this->town = Branch::create(['name' => 'Town', 'code' => 'TOWN', 'currency' => 'USD', 'is_active' => true]);

        foreach (['view_expenses', 'manage_expenses', 'view_reports'] as $name) {
            Permission::firstOrCreate(['name' => $name, 'guard_name' => 'web']);
        }
        Role::firstOrCreate(['name' => 'accountant', 'guard_name' => 'web'])->givePermissionTo(['view_expenses', 'manage_expenses', 'view_reports']);
        Role::firstOrCreate(['name' => 'admin', 'guard_name' => 'web']);
        $this->accountant = tap(User::factory()->create(['branch_id' => $this->branch->id]))->assignRole('accountant');
        $this->admin = tap(User::factory()->create(['branch_id' => $this->branch->id]))->assignRole('admin');
        $this->category = ExpenseCategory::where('name', 'Utilities')->value('id');
    }

    private function record(array $data, ?User $user = null)
    {
        return $this->actingAs($user ?? $this->accountant, 'sanctum')->postJson('/api/expenses', array_merge([
            'description' => 'ZESA electricity', 'amount' => 45.5, 'expense_category_id' => $this->category,
            'expense_date' => '2026-11-28', 'payment_method' => 'cash',
        ], $data));
    }

    public function test_a_site_has_expense_categories_to_choose_from(): void
    {
        $names = $this->actingAs($this->accountant, 'sanctum')->getJson('/api/expense-categories')->assertOk()->json('data.*.name');

        $this->assertContains('Utilities', $names);
        $this->assertContains('Miscellaneous', $names);
    }

    public function test_an_expense_is_recorded_in_the_users_branch(): void
    {
        $this->record(['notes' => 'November bill', 'payment_method' => 'mobile_money'])->assertCreated()
            ->assertJsonPath('data.description', 'ZESA electricity')
            ->assertJsonPath('data.expense_date', '2026-11-28');

        $expense = Expense::sole();
        $this->assertSame($this->branch->id, $expense->branch_id);
        $this->assertSame($this->accountant->id, $expense->user_id);
        $this->assertSame('mobile_money', $expense->payment_method);
        $this->assertSame('November bill', $expense->notes);
        $this->assertSame('approved', $expense->fresh()->status);
        $this->assertStringStartsWith('EXP-', $expense->reference);
    }

    public function test_an_amount_typed_in_another_currency_keeps_its_value(): void
    {
        $this->record(['amount' => 100 / 26.8])->assertCreated();  // ZiG 100 at 26.8 to the dollar

        $this->assertEqualsWithDelta(100, (float) Expense::sole()->amount * 26.8, 0.0001);
    }

    public function test_it_says_what_is_missing(): void
    {
        $this->record(['expense_category_id' => null])->assertUnprocessable()->assertJsonPath('errors.expense_category_id.0', 'Choose a category.');
        $this->record(['expense_category_id' => 0])->assertUnprocessable()->assertJsonPath('errors.expense_category_id.0', 'Choose a category.');
        $this->record(['description' => ''])->assertUnprocessable()->assertJsonPath('errors.description.0', 'Say what the expense was for.');
        $this->record(['amount' => 0])->assertUnprocessable()->assertJsonPath('errors.amount.0', 'Enter an amount above 0.');
        $this->record(['payment_method' => 'gold'])->assertUnprocessable()->assertJsonValidationErrors('payment_method');
        $this->assertSame(0, Expense::count());
    }

    public function test_only_an_admin_chooses_the_branch(): void
    {
        $this->record(['branch_id' => $this->town->id])->assertCreated();
        $this->record(['branch_id' => $this->town->id], $this->admin)->assertCreated();

        $this->assertSame([$this->branch->id, $this->town->id], Expense::orderBy('id')->pluck('branch_id')->all());
    }

    public function test_a_branch_user_sees_and_changes_only_their_branchs_expenses(): void
    {
        $this->record([]);
        $this->record(['description' => 'Town rent', 'branch_id' => $this->town->id], $this->admin);
        $town = Expense::where('branch_id', $this->town->id)->sole();

        $listed = $this->actingAs($this->accountant, 'sanctum')->getJson('/api/expenses?branch_id=' . $this->town->id)->assertOk()->json('data.data.*.description');
        $this->assertSame(['ZESA electricity'], $listed);

        $this->actingAs($this->accountant, 'sanctum')->putJson("/api/expenses/{$town->id}", ['amount' => 1])->assertForbidden();
        $this->actingAs($this->accountant, 'sanctum')->deleteJson("/api/expenses/{$town->id}")->assertForbidden();
        $this->assertCount(2, $this->actingAs($this->admin, 'sanctum')->getJson('/api/expenses')->json('data.data'));
    }

    public function test_an_expense_can_be_changed_and_searched(): void
    {
        $id = $this->record([])->json('data.id');
        $this->record(['description' => 'Delivery van fuel']);

        $this->actingAs($this->accountant, 'sanctum')
            ->putJson("/api/expenses/{$id}", ['amount' => 60, 'notes' => 'Corrected', 'payment_method' => 'bank_transfer'])
            ->assertOk()->assertJsonPath('data.notes', 'Corrected');
        $this->assertEqualsWithDelta(60, (float) Expense::find($id)->amount, 0.000001);

        $found = $this->actingAs($this->accountant, 'sanctum')->getJson('/api/expenses?search=FUEL')->json('data.data.*.description');
        $this->assertSame(['Delivery van fuel'], $found);
    }

    public function test_a_recorded_expense_comes_off_the_profit(): void
    {
        $this->record(['amount' => 45.5]);

        $this->actingAs($this->accountant, 'sanctum')
            ->getJson('/api/reports/profit-loss?date_from=2026-11-01&date_to=2026-11-30')
            ->assertOk()
            ->assertJsonPath('data.expenses', 45.5)
            ->assertJsonPath('data.net_profit', -45.5);
    }
}
