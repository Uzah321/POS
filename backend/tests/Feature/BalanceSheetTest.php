<?php

namespace Tests\Feature;

use App\Models\BalanceSheetItem;
use App\Models\BalanceSheetSnapshot;
use App\Models\Branch;
use App\Models\Customer;
use App\Models\Ingredient;
use App\Models\IngredientStock;
use App\Models\Product;
use App\Models\Setting;
use App\Models\Stock;
use App\Models\User;
use App\Models\Warehouse;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\DB;
use Spatie\Permission\Models\Permission;
use Spatie\Permission\Models\Role;
use Tests\TestCase;

/**
 * The balance sheet: the figures the system records itself, the lines the
 * owner enters, equity worked out so it always balances, and saved copies.
 */
class BalanceSheetTest extends TestCase
{
    use RefreshDatabase;

    private Branch $branch;
    private Branch $town;
    private Warehouse $warehouse;
    private User $accountant;
    private User $admin;
    private int $n = 0;

    protected function setUp(): void
    {
        parent::setUp();

        $this->branch = Branch::create(['name' => 'Main', 'code' => 'MAIN', 'currency' => 'USD', 'is_active' => true, 'is_main' => true]);
        $this->town = Branch::create(['name' => 'Town', 'code' => 'TOWN', 'currency' => 'USD', 'is_active' => true]);
        $this->warehouse = Warehouse::create(['name' => 'Main WH', 'code' => 'WH-MAIN', 'branch_id' => $this->branch->id, 'is_active' => true, 'is_default' => true]);

        foreach (['view_financial_reports', 'manage_balance_sheet', 'view_reports'] as $name) {
            Permission::firstOrCreate(['name' => $name, 'guard_name' => 'web']);
        }
        Role::firstOrCreate(['name' => 'accountant', 'guard_name' => 'web'])->givePermissionTo(['view_financial_reports', 'manage_balance_sheet']);
        Role::firstOrCreate(['name' => 'admin', 'guard_name' => 'web']);
        $this->accountant = tap(User::factory()->create(['branch_id' => $this->branch->id]))->assignRole('accountant');
        $this->admin = tap(User::factory()->create(['branch_id' => $this->branch->id]))->assignRole('admin');
    }

    private function product(float $cost, float $qty, ?Branch $branch = null, ?Warehouse $warehouse = null): void
    {
        $n = ++$this->n;
        $product = Product::create([
            'name' => "Item {$n}", 'slug' => "item-{$n}", 'sku' => "SKU{$n}", 'branch_id' => ($branch ?? $this->branch)->id,
            'cost_price' => $cost, 'selling_price' => $cost * 2, 'is_active' => true, 'track_stock' => true,
        ]);
        Stock::create(['product_id' => $product->id, 'warehouse_id' => ($warehouse ?? $this->warehouse)->id, 'quantity' => $qty]);
    }

    private function sheet(?User $user = null, array $query = []): array
    {
        return $this->actingAs($user ?? $this->accountant, 'sanctum')
            ->getJson('/api/balance-sheet?' . http_build_query($query))
            ->assertOk()
            ->json('data');
    }

    /** A section's lines keyed by line key. */
    private function lines(array $sheet, string $section): array
    {
        $found = collect($sheet['sections'])->firstWhere('key', $section);

        return collect($found['lines'])->keyBy('key')->all();
    }

    private function addLine(array $line, ?User $user = null)
    {
        return $this->actingAs($user ?? $this->accountant, 'sanctum')->postJson('/api/balance-sheet/items', $line);
    }

    public function test_stock_and_ingredients_are_assets_at_cost(): void
    {
        $this->product(2, 10);   // 20
        $this->product(5, -3);   // sold past zero: not an asset
        $flour = Ingredient::create(['name' => 'Flour', 'cost_price' => 1.5, 'is_active' => true]);
        IngredientStock::create(['ingredient_id' => $flour->id, 'warehouse_id' => $this->warehouse->id, 'quantity' => 4]);  // 6

        $sheet = $this->sheet();
        $assets = $this->lines($sheet, 'current_assets');

        $this->assertEqualsWithDelta(20, $assets['auto:stock']['amount'], 0.0001);
        $this->assertStringContainsString('1 product in stock', $assets['auto:stock']['detail']);
        $this->assertEqualsWithDelta(6, $assets['auto:ingredients']['amount'], 0.0001);
        $this->assertEqualsWithDelta(26, $sheet['totals']['total_assets'], 0.0001);
    }

    public function test_what_the_business_owes_is_filled_in(): void
    {
        $base = ['branch_id' => $this->branch->id, 'created_by' => $this->admin->id, 'created_at' => now(), 'updated_at' => now()];
        DB::table('salaries')->insert([
            $base + ['reference' => 'SAL-1', 'employee_name' => 'Tendai', 'pay_month' => '2026-11', 'gross_salary' => 500, 'net_salary' => 430, 'status' => 'pending'],
            $base + ['reference' => 'SAL-2', 'employee_name' => 'Rudo', 'pay_month' => '2026-10', 'gross_salary' => 450, 'net_salary' => 400, 'status' => 'paid'],
        ]);
        $layby = ['branch_id' => $this->branch->id, 'user_id' => $this->admin->id, 'items' => '[]', 'total' => 100, 'created_at' => now(), 'updated_at' => now()];
        DB::table('laybys')->insert([
            $layby + ['reference' => 'L1', 'deposit_paid' => 40, 'balance' => 60, 'status' => 'partial'],
            $layby + ['reference' => 'L2', 'deposit_paid' => 100, 'balance' => 0, 'status' => 'complete'],
            $layby + ['reference' => 'L3', 'deposit_paid' => 30, 'balance' => 70, 'status' => 'cancelled'],
        ]);
        foreach (['loyalty_enabled' => 'true', 'loyalty_redemption_enabled' => 'true', 'loyalty_point_value' => '0.01'] as $k => $v) {
            Setting::set($k, $v);
        }
        $customer = Customer::create(['name' => 'Chipo', 'branch_id' => $this->branch->id]);
        DB::table('customers')->where('id', $customer->id)->update(['loyalty_points' => 2500]);

        $sheet = $this->sheet();
        $owed = $this->lines($sheet, 'current_liabilities');

        $this->assertEqualsWithDelta(500, $owed['auto:salaries']['amount'], 0.0001);   // gross, pending only
        $this->assertEqualsWithDelta(40, $owed['auto:laybys']['amount'], 0.0001);      // open laybys only
        $this->assertEqualsWithDelta(25, $owed['auto:loyalty']['amount'], 0.0001);     // 2,500 × 0.01
        $this->assertEqualsWithDelta(565, $sheet['totals']['total_liabilities'], 0.0001);
    }

    public function test_points_that_cannot_be_spent_are_not_owed(): void
    {
        $customer = Customer::create(['name' => 'Chipo', 'branch_id' => $this->branch->id]);
        DB::table('customers')->where('id', $customer->id)->update(['loyalty_points' => 2500]);

        $owed = $this->lines($this->sheet(), 'current_liabilities');

        $this->assertArrayNotHasKey('auto:loyalty', $owed);
        $this->assertArrayNotHasKey('auto:salaries', $owed);  // nothing pending: no line
    }

    public function test_the_ecocash_float_is_the_float_after_the_last_transaction(): void
    {
        $tx = ['branch_id' => $this->branch->id, 'user_id' => $this->admin->id, 'amount' => 10, 'created_at' => now(), 'updated_at' => now()];
        DB::table('ecocash_transactions')->insert([
            $tx + ['reference' => 'E1', 'type' => 'float_top_up', 'float_before' => 0, 'float_after' => 100, 'transaction_date' => '2026-11-20', 'status' => 'completed'],
            $tx + ['reference' => 'E2', 'type' => 'deposit', 'float_before' => 100, 'float_after' => 80, 'transaction_date' => '2026-11-21', 'status' => 'completed'],
            $tx + ['reference' => 'E3', 'type' => 'deposit', 'float_before' => 80, 'float_after' => 10, 'transaction_date' => '2026-11-22', 'status' => 'reversed'],
        ]);

        $assets = $this->lines($this->sheet(), 'current_assets');

        $this->assertEqualsWithDelta(80, $assets['auto:ecocash_float']['amount'], 0.0001);
    }

    public function test_entered_lines_take_their_place_and_equity_balances_the_sheet(): void
    {
        $this->product(2, 10);  // stock 20
        $this->addLine(['section' => 'current_assets', 'name' => 'Bank account', 'amount' => 1000])->assertCreated();
        $this->addLine(['section' => 'fixed_assets', 'name' => 'Fridges', 'amount' => 5000])->assertCreated();
        $this->addLine(['section' => 'current_liabilities', 'name' => 'Owed to suppliers', 'amount' => 300])->assertCreated();
        $this->addLine(['section' => 'long_term_liabilities', 'name' => 'Bank loan', 'amount' => 2000])->assertCreated();
        $this->addLine(['section' => 'equity', 'name' => "Owner's capital", 'amount' => 3000])->assertCreated();

        $t = $this->sheet()['totals'];

        $this->assertEqualsWithDelta(1020, $t['current_assets'], 0.0001);
        $this->assertEqualsWithDelta(6020, $t['total_assets'], 0.0001);
        $this->assertEqualsWithDelta(2300, $t['total_liabilities'], 0.0001);
        $this->assertEqualsWithDelta(3720, $t['net_assets'], 0.0001);
        $this->assertEqualsWithDelta(720, $t['retained_profit'], 0.0001);       // 3,720 less the 3,000 put in
        $this->assertEqualsWithDelta($t['total_assets'], $t['liabilities_and_equity'], 0.0001);
        $this->assertEqualsWithDelta(3.4, $t['current_ratio'], 0.001);          // 1,020 / 300
        $this->assertEqualsWithDelta(720, $t['working_capital'], 0.0001);
    }

    public function test_a_line_can_be_changed_and_removed(): void
    {
        $id = $this->addLine(['section' => 'current_assets', 'name' => ' Bank ', 'amount' => 100])->json('data.id');
        $this->assertSame('Bank', BalanceSheetItem::find($id)->name);

        $this->actingAs($this->accountant, 'sanctum')->putJson("/api/balance-sheet/items/{$id}", ['amount' => 250.5])->assertOk();
        $this->assertEqualsWithDelta(250.5, $this->lines($this->sheet(), 'current_assets')["item:{$id}"]['amount'], 0.0001);

        $this->actingAs($this->accountant, 'sanctum')->deleteJson("/api/balance-sheet/items/{$id}")->assertOk();
        $this->assertNull(BalanceSheetItem::find($id));
    }

    public function test_a_line_needs_a_section_a_name_and_an_amount(): void
    {
        $this->addLine(['section' => 'cash', 'name' => 'Bank', 'amount' => 1])->assertUnprocessable()->assertJsonValidationErrors('section');
        $this->addLine(['section' => 'current_assets', 'amount' => 1])->assertUnprocessable()->assertJsonValidationErrors('name');
        $this->addLine(['section' => 'current_assets', 'name' => 'Bank', 'amount' => 'lots'])->assertUnprocessable()->assertJsonValidationErrors('amount');
    }

    public function test_a_branch_user_sees_and_changes_only_their_branch(): void
    {
        $townWh = Warehouse::create(['name' => 'Town WH', 'code' => 'WH-TOWN', 'branch_id' => $this->town->id, 'is_active' => true]);
        $this->product(2, 10);
        $this->product(100, 10, $this->town, $townWh);
        $theirs = $this->addLine(['section' => 'current_assets', 'name' => 'Main bank', 'amount' => 50, 'branch_id' => $this->town->id])->json('data');
        $town = BalanceSheetItem::create(['branch_id' => $this->town->id, 'section' => 'current_assets', 'name' => 'Town bank', 'amount' => 70]);
        $company = BalanceSheetItem::create(['branch_id' => null, 'section' => 'long_term_liabilities', 'name' => 'Company loan', 'amount' => 900]);

        $this->assertSame($this->branch->id, $theirs['branch_id']);   // not theirs to choose
        $mine = $this->sheet(null, ['branch_id' => $this->town->id]);  // nor to ask for
        $this->assertEqualsWithDelta(70, $mine['totals']['total_assets'], 0.0001);  // 20 stock + 50 bank
        $this->assertEqualsWithDelta(0, $mine['totals']['total_liabilities'], 0.0001);

        $this->actingAs($this->accountant, 'sanctum')->putJson("/api/balance-sheet/items/{$town->id}", ['amount' => 1])->assertForbidden();
        $this->actingAs($this->accountant, 'sanctum')->deleteJson("/api/balance-sheet/items/{$company->id}")->assertForbidden();

        $all = $this->sheet($this->admin);  // the whole business
        $this->assertEqualsWithDelta(20 + 1000 + 50 + 70, $all['totals']['total_assets'], 0.0001);
        $this->assertEqualsWithDelta(900, $all['totals']['total_liabilities'], 0.0001);
        $town = $this->sheet($this->admin, ['branch_id' => $this->town->id]);
        $this->assertEqualsWithDelta(1070, $town['totals']['total_assets'], 0.0001);
    }

    public function test_viewing_and_changing_need_their_permissions(): void
    {
        $nobody = User::factory()->create(['branch_id' => $this->branch->id]);
        $this->actingAs($nobody, 'sanctum')->getJson('/api/balance-sheet')->assertForbidden();

        $viewer = tap(User::factory()->create(['branch_id' => $this->branch->id]))->givePermissionTo('view_financial_reports');
        $this->actingAs($viewer, 'sanctum')->getJson('/api/balance-sheet')->assertOk();
        $this->addLine(['section' => 'current_assets', 'name' => 'Bank', 'amount' => 1], $viewer)->assertForbidden();
        $this->actingAs($viewer, 'sanctum')->postJson('/api/balance-sheet/snapshots')->assertForbidden();
    }

    public function test_a_saved_copy_keeps_the_figures_as_they_were(): void
    {
        $this->product(2, 10);
        $id = $this->addLine(['section' => 'current_assets', 'name' => 'Bank', 'amount' => 100])->json('data.id');

        $saved = $this->actingAs($this->accountant, 'sanctum')
            ->postJson('/api/balance-sheet/snapshots', ['label' => 'November close'])
            ->assertCreated()->json('data');
        $this->actingAs($this->accountant, 'sanctum')->putJson("/api/balance-sheet/items/{$id}", ['amount' => 900])->assertOk();

        $copy = $this->actingAs($this->accountant, 'sanctum')->getJson("/api/balance-sheet/snapshots/{$saved['id']}")->assertOk()->json('data');
        $this->assertSame('November close', $copy['label']);
        $this->assertEqualsWithDelta(120, $copy['sheet']['totals']['total_assets'], 0.0001);
        $this->assertEqualsWithDelta(920, $this->sheet()['totals']['total_assets'], 0.0001);

        $list = $this->actingAs($this->accountant, 'sanctum')->getJson('/api/balance-sheet/snapshots')->assertOk()->json('data');
        $this->assertCount(1, $list);
        $this->assertEqualsWithDelta(120, $list[0]['total_assets'], 0.0001);
        $this->assertFalse($list[0]['automatic']);

        // The whole-business list is a different sheet.
        $this->assertCount(0, $this->actingAs($this->admin, 'sanctum')->getJson('/api/balance-sheet/snapshots')->json('data'));

        $this->expectException(\LogicException::class);
        BalanceSheetSnapshot::find($saved['id'])->update(['label' => 'Changed']);
    }

    public function test_month_end_saves_each_branch_and_the_whole_business_once(): void
    {
        $this->product(2, 10);

        $this->artisan('balance-sheet:month-end')->assertSuccessful();
        $this->artisan('balance-sheet:month-end')->assertSuccessful();

        $period = now()->subMonthNoOverflow()->format('Y-m');
        $this->assertSame(3, BalanceSheetSnapshot::where('period', $period)->count());  // whole business, Main, Town
        $main = BalanceSheetSnapshot::where('period', $period)->where('branch_id', $this->branch->id)->first();
        $this->assertSame('End of ' . now()->subMonthNoOverflow()->format('F Y'), $main->label);
        $this->assertEqualsWithDelta(20, (float) $main->total_assets, 0.0001);
        $this->assertNull($main->created_by);
    }
}
