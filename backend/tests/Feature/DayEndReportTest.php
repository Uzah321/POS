<?php

namespace Tests\Feature;

use App\Models\Branch;
use App\Models\Customer;
use App\Models\EndOfDay;
use App\Models\Expense;
use App\Models\ExpenseCategory;
use App\Models\Product;
use App\Models\Sale;
use App\Models\SaleItem;
use App\Models\SalePayment;
use App\Models\User;
use App\Models\Warehouse;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\DB;
use Spatie\Permission\Models\Permission;
use Spatie\Permission\Models\Role;
use App\Support\ShopTime;
use Tests\TestCase;

/**
 * The Day End figures behind the page, closing the day and the downloads:
 * takings by method, the cash expected in the drawer, a closed day reported
 * as it was closed, and the lines that add up to the totals.
 */
class DayEndReportTest extends TestCase
{
    use RefreshDatabase;

    private Branch $branch;
    private Warehouse $warehouse;
    private User $manager;
    private string $today;
    private int $n = 0;

    protected function setUp(): void
    {
        parent::setUp();

        $this->branch = Branch::create(['name' => 'Main', 'code' => 'MAIN', 'currency' => 'USD', 'is_active' => true, 'is_main' => true]);
        $this->warehouse = Warehouse::create(['name' => 'Main WH', 'code' => 'WH-MAIN', 'branch_id' => $this->branch->id, 'is_active' => true, 'is_default' => true]);
        foreach (['manage_day_end', 'create_sales'] as $name) {
            Permission::firstOrCreate(['name' => $name, 'guard_name' => 'web']);
        }
        Role::firstOrCreate(['name' => 'manager', 'guard_name' => 'web'])->givePermissionTo(['manage_day_end', 'create_sales']);
        $this->manager = tap(User::factory()->create(['branch_id' => $this->branch->id, 'name' => 'Rudo']))->assignRole('manager');
        $this->today = ShopTime::today();
    }

    /** A sale paid as given: [method => amount]. */
    private function sell(array $payments, array $extra = []): Sale
    {
        $n = ++$this->n;
        $total = $extra['total'] ?? array_sum($payments);
        $sale = Sale::create(array_merge([
            'reference' => "S{$n}", 'branch_id' => $this->branch->id, 'warehouse_id' => $this->warehouse->id, 'user_id' => $this->manager->id,
            'status' => 'completed', 'subtotal' => $total, 'total' => $total, 'amount_paid' => array_sum($payments), 'completed_at' => now(),
        ], $extra));
        foreach ($payments as $method => $amount) {
            SalePayment::create(['sale_id' => $sale->id, 'method' => $method, 'amount' => $amount]);
        }

        return $sale;
    }

    private function refund(Sale $sale, float $amount, float $asPoints = 0): int
    {
        $id = DB::table('refunds')->insertGetId([
            'reference' => 'R' . (++$this->n), 'sale_id' => $sale->id, 'user_id' => $this->manager->id, 'amount' => $amount,
            'status' => 'completed', 'completed_at' => now(), 'created_at' => now(), 'updated_at' => now(),
        ]);
        if ($asPoints > 0) {
            $customer = Customer::create(['name' => 'Chipo', 'branch_id' => $this->branch->id]);
            DB::table('loyalty_transactions')->insert([
                'customer_id' => $customer->id, 'sale_id' => $sale->id, 'refund_id' => $id, 'type' => 'adjusted', 'source' => 'redemption_return',
                'points' => (int) round($asPoints * 100), 'amount' => $asPoints, 'balance_after' => 0, 'created_at' => now(), 'updated_at' => now(),
            ]);
        }

        return $id;
    }

    private function summary(): array
    {
        return $this->actingAs($this->manager)->getJson("/api/end-of-day/summary?date={$this->today}")->assertOk()->json('data');
    }

    private function report(): array
    {
        return $this->actingAs($this->manager)->getJson("/api/end-of-day/report?date={$this->today}")->assertOk()->json('data');
    }

    private function close(float $actualCash, float $openingCash = 0)
    {
        return $this->actingAs($this->manager)->postJson('/api/end-of-day', [
            'report_date' => $this->today, 'opening_cash' => $openingCash, 'actual_cash' => $actualCash,
        ]);
    }

    public function test_takings_are_split_by_how_they_were_paid(): void
    {
        $this->sell(['cash' => 30]);
        $this->sell(['card' => 20, 'cash' => 5]);
        $this->sell(['mobile_money' => 12]);
        $this->sell(['loyalty_points' => 4, 'cash' => 6]);
        $this->sell(['bank_transfer' => 50]);

        $s = $this->summary();

        $this->assertEqualsWithDelta(127, $s['total_sales'], 0.0001);
        $this->assertSame(5, $s['total_transactions']);
        $this->assertEqualsWithDelta(41, $s['cash_sales'], 0.0001);
        $this->assertEqualsWithDelta(20, $s['card_sales'], 0.0001);
        $this->assertEqualsWithDelta(12, $s['mobile_money_sales'], 0.0001);
        $this->assertEqualsWithDelta(4, $s['points_sales'], 0.0001);   // not lumped in with "other"
        $this->assertEqualsWithDelta(50, $s['other_sales'], 0.0001);
        $this->assertEqualsWithDelta($s['total_sales'], array_sum(array_column($s['payment_breakdown'], 'amount')), 0.0001);
        $this->assertSame(['Cash', 'Card', 'Mobile money', 'Bank transfer', 'Loyalty points'], array_column($s['payment_breakdown'], 'label'));
    }

    public function test_change_given_back_is_not_cash_kept(): void
    {
        // An older sale stored the $50 handed over for a $42 sale, and $8 change.
        $this->sell(['cash' => 50], ['total' => 42, 'change_due' => 8]);

        $s = $this->summary();

        $this->assertEqualsWithDelta(42, $s['cash_sales'], 0.0001);
        $this->assertEqualsWithDelta(42, $s['expected_cash'], 0.0001);
    }

    public function test_only_the_cash_part_of_a_refund_leaves_the_drawer(): void
    {
        $sale = $this->sell(['loyalty_points' => 10, 'cash' => 30]);
        $this->sell(['cash' => 20]);
        $this->refund($sale, 40, 10);   // $10 went back as points, $30 in cash

        $s = $this->summary();

        $this->assertEqualsWithDelta(40, $s['total_refunds'], 0.0001);
        $this->assertEqualsWithDelta(10, $s['refunds_as_points'], 0.0001);
        $this->assertEqualsWithDelta(30, $s['refunds_in_cash'], 0.0001);
        $this->assertEqualsWithDelta(50 - 30, $s['expected_cash'], 0.0001);
    }

    public function test_closing_keeps_the_figures_the_page_showed(): void
    {
        $sale = $this->sell(['loyalty_points' => 10, 'cash' => 30]);
        $this->sell(['card' => 15]);
        $this->refund($sale, 40, 10);
        $shown = $this->summary();

        $this->close(1000 / 26.8, 5)->assertCreated();   // ZiG 1,000 counted at 26.8 to the dollar

        $eod = EndOfDay::sole();
        $this->assertSame(2, $eod->total_transactions);
        $this->assertEqualsWithDelta($shown['points_sales'], (float) $eod->points_sales, 0.000001);
        $this->assertEqualsWithDelta($shown['expected_cash'], (float) $eod->expected_cash, 0.000001);
        $this->assertEqualsWithDelta(0, (float) $eod->expected_cash, 0.000001);   // $30 cash in, $30 cash back
        $this->assertEqualsWithDelta(1000, (float) $eod->actual_cash * 26.8, 0.0001);   // kept exactly as typed
        $this->assertSame($this->today, $eod->toArray()['report_date']);
    }

    public function test_a_closed_day_is_reported_as_it_was_closed(): void
    {
        $this->sell(['cash' => 30]);
        $this->close(30)->assertCreated();

        $this->travel(1)->minutes();
        $late = $this->sell(['cash' => 25]);
        $this->refund($late, 5);

        $s = $this->summary();
        $this->assertEqualsWithDelta(30, $s['total_sales'], 0.0001);
        $this->assertEqualsWithDelta(30, $s['expected_cash'], 0.0001);
        $this->assertEqualsWithDelta(0, $s['total_refunds'], 0.0001);
        $this->assertSame(['transactions' => 1, 'total' => 25, 'refunds' => 1, 'refunds_amount' => 5], $s['after_close']);
        $this->assertSame('Rudo', $s['closed']['closed_by']);
        $this->assertEqualsWithDelta(30, $s['closed']['actual_cash'], 0.0001);
        $this->assertEqualsWithDelta(0, $s['closed']['difference'], 0.0001);
    }

    public function test_the_report_lists_the_lines_behind_the_totals(): void
    {
        $bread = Product::create(['name' => 'Bread', 'slug' => 'bread', 'sku' => 'BRD', 'branch_id' => $this->branch->id, 'cost_price' => 0.6, 'selling_price' => 1]);
        $sale = $this->sell(['cash' => 3]);
        SaleItem::create(['sale_id' => $sale->id, 'product_id' => $bread->id, 'quantity' => 3, 'unit_price' => 1, 'cost_price' => 0.6, 'subtotal' => 3, 'total' => 3]);
        $other = $this->sell(['card' => 2]);
        SaleItem::create(['sale_id' => $other->id, 'product_id' => $bread->id, 'quantity' => 2, 'unit_price' => 1, 'cost_price' => 0.6, 'subtotal' => 2, 'total' => 2]);
        $this->refund($sale, 1);
        Expense::create(['branch_id' => $this->branch->id, 'expense_category_id' => ExpenseCategory::value('id'), 'user_id' => $this->manager->id,
            'description' => 'Bread delivery', 'amount' => 0.5, 'expense_date' => $this->today, 'payment_method' => 'cash', 'status' => 'approved',
            'paid_on' => $this->today, 'paid_at' => now(), 'paid_from' => 'elsewhere']);

        $r = $this->report();

        $this->assertCount(2, $r['sales']);
        $this->assertEqualsWithDelta($r['total_sales'], array_sum(array_column($r['sales'], 'total')), 0.0001);
        $this->assertSame('S1', $r['sales'][0]['reference']);
        $this->assertSame('Cash', $r['sales'][0]['payments'][0]['label']);
        // Bread is counted by the piece: no kg.
        $this->assertSame([['name' => 'Bread', 'sku' => 'BRD', 'quantity' => 5, 'pieces' => 5, 'kg' => 0, 'total' => 5]], $r['items']);
        $this->assertEqualsWithDelta(1, $r['refunds'][0]['in_cash'], 0.0001);
        $this->assertEqualsWithDelta($r['total_refunds'], array_sum(array_column($r['refunds'], 'amount')), 0.0001);
        $this->assertSame('Bread delivery', $r['expenses'][0]['description']);
        $this->assertEqualsWithDelta($r['total_expenses'], array_sum(array_column($r['expenses'], 'amount')), 0.0001);
        $this->assertEqualsWithDelta(5 - 1 - 0.5, $r['net_revenue'], 0.0001);
    }

    public function test_a_closed_days_report_lists_only_what_the_close_covered(): void
    {
        $this->sell(['cash' => 30]);
        $this->close(30)->assertCreated();
        $this->travel(1)->minutes();
        $this->sell(['cash' => 25]);

        $r = $this->report();

        $this->assertCount(1, $r['sales']);
        $this->assertSame(1, $r['after_close']['transactions']);
    }

    public function test_a_cash_up_expects_only_the_cash_part_of_a_refund_back(): void
    {
        $sale = $this->sell(['loyalty_points' => 10, 'cash' => 30]);
        $this->refund($sale, 40, 10);

        $cashUp = $this->actingAs($this->manager)->getJson('/api/shift-end/summary')->assertOk()->json('data');

        $this->assertEqualsWithDelta(0, $cashUp['expected_cash'], 0.0001);
        $this->assertEqualsWithDelta(40, $cashUp['total_refunds'], 0.0001);
        $this->assertEqualsWithDelta(0, $cashUp['total_sales'], 0.0001);
    }

    public function test_the_report_needs_a_date(): void
    {
        $this->actingAs($this->manager)->getJson('/api/end-of-day/report')->assertUnprocessable();
    }
}
