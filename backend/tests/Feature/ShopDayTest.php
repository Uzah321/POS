<?php

namespace Tests\Feature;

use App\Models\Branch;
use App\Models\EndOfDay;
use App\Models\Product;
use App\Models\Stock;
use App\Models\User;
use App\Models\Warehouse;
use App\Support\ShopTime;
use Database\Seeders\DatabaseSeeder;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Carbon;
use Tests\TestCase;

/**
 * The shop's day turns over at its own midnight (Harare, 22:00 UTC) on the
 * dashboard, in the reports and at Day End alike. It used to at 2am, with the
 * UTC day, so a dashboard opened just after midnight still had yesterday's
 * sales as today's.
 *
 * Tuesday 9 March 2027: one sale at 23:30 ($2), one refunded $2 of $8 at 10:00.
 * Wednesday 10 March: one sale at 00:30 ($6).
 */
class ShopDayTest extends TestCase
{
    use RefreshDatabase;

    private User $admin;
    private Branch $branch;
    private Product $soap;

    protected function setUp(): void
    {
        parent::setUp();
        $this->seed(DatabaseSeeder::class);
        $this->admin = User::where('username', 'admin')->firstOrFail();
        $this->branch = Branch::where('code', 'MAIN')->firstOrFail();
        $this->soap = Product::create([
            'name' => 'Bath Soap', 'slug' => 'bath-soap', 'sku' => 'SOAP', 'branch_id' => $this->branch->id,
            'cost_price' => 1, 'selling_price' => 2, 'is_active' => true, 'is_taxable' => false, 'track_stock' => true,
        ]);
        Stock::create(['product_id' => $this->soap->id, 'warehouse_id' => Warehouse::where('branch_id', $this->branch->id)->firstOrFail()->id, 'quantity' => 50]);

        $sale = $this->sellAt('2027-03-09 10:00', 4);
        $this->actingAs($this->admin)->postJson('/api/refunds', [
            'sale_id' => $sale['id'],
            'items' => [['sale_item_id' => $sale['items'][0]['id'], 'quantity' => 1]],
        ])->assertCreated();
        $this->sellAt('2027-03-09 23:30', 1);
    }

    /** The clock on the shop's wall. */
    private function at(string $harare): void
    {
        $this->travelTo(Carbon::parse($harare, 'Africa/Harare')->utc());
        cache()->flush(); // the dashboard is kept for 10 seconds
    }

    private function sellAt(string $harare, int $quantity): array
    {
        $this->at($harare);

        return $this->actingAs($this->admin)->postJson('/api/sales', [
            'branch_id' => $this->branch->id,
            'items' => [['product_id' => $this->soap->id, 'quantity' => $quantity, 'unit_price' => 2]],
            'payments' => [['method' => 'cash', 'amount' => 2 * $quantity]],
        ])->assertCreated()->json('data');
    }

    private function report(string $path): array
    {
        return $this->actingAs($this->admin)->getJson('/api/' . $path)->assertOk()->json('data');
    }

    public function test_the_dashboard_starts_again_at_the_shops_midnight(): void
    {
        $this->at('2027-03-09 23:59:59');
        $before = $this->report('reports/dashboard');
        $this->assertEquals(8, $before['today']['revenue']); // 8 + 2, less 2 refunded
        $this->assertSame(2, $before['today']['transactions']);

        $this->at('2027-03-10 00:00');
        $after = $this->report('reports/dashboard');
        $this->assertEquals(0, $after['today']['revenue']);
        $this->assertSame(0, $after['today']['transactions']);
        $this->assertSame([], $after['top_products']);
        $this->assertSame([], $after['payment_breakdown']);
        $this->assertEquals(8, $after['month']['revenue']);

        $this->sellAt('2027-03-10 00:30', 3);
        $this->at('2027-03-10 00:31');
        $next = $this->report('reports/dashboard');
        $this->assertEquals(6, $next['today']['revenue']);
        $this->assertEquals(['2027-03-09' => 8, '2027-03-10' => 6], collect($next['sales_trend'])->whereIn('date', ['2027-03-09', '2027-03-10'])->pluck('revenue', 'date')->all());
    }

    public function test_the_month_starts_at_the_shops_midnight_too(): void
    {
        $this->sellAt('2027-04-01 00:10', 1);
        $this->assertEquals(2, $this->report('reports/dashboard')['month']['revenue']);
    }

    public function test_sales_by_the_hour_on_the_shops_clock_add_up_to_the_day(): void
    {
        $this->sellAt('2027-03-10 00:30', 3);

        $hours = $this->report('reports/sales-trend?from=2027-03-09&to=2027-03-09&group=hour');
        $this->assertSame('hour', $hours['group']);
        $this->assertSame(range(0, 23), array_column($hours['points'], 'hour'));
        $busy = fn (array $points) => collect($points)->where('transactions', '>', 0)->mapWithKeys(fn ($p) => [$p['hour'] => $p['revenue']])->all();
        $this->assertEquals([10 => 6, 23 => 2], $busy($hours['points']));

        $day = $this->report('reports/sales-trend?from=2027-03-09&to=2027-03-09&group=day')['points'][0];
        $this->assertEquals($day['revenue'], array_sum(array_column($hours['points'], 'revenue')));
        $this->assertSame($day['transactions'], array_sum(array_column($hours['points'], 'transactions')));

        $this->assertEquals([0 => 6], $busy($this->report('reports/sales-trend?from=2027-03-10&to=2027-03-10&group=hour')['points']));
    }

    public function test_the_reports_and_day_end_have_the_same_day_as_the_dashboard(): void
    {
        $this->sellAt('2027-03-10 00:30', 3);

        foreach (['2027-03-09' => [10, 2], '2027-03-10' => [6, 1]] as $date => [$sold, $count]) {
            $range = "date_from={$date}&date_to={$date}";
            $daily = $this->report("reports/daily?date={$date}");
            $this->assertEquals([$sold, $count], [$daily['total_revenue'], $daily['total_transactions']], "daily {$date}");
            $sales = $this->report("reports/sales?{$range}");
            $this->assertEquals($sold, $sales['summary']['total_revenue'], "sales {$date}");
            $this->assertSame([$date], array_column($sales['daily_breakdown'], 'date'));
            $this->assertEquals($sold, $this->report("reports/profit-loss?{$range}")['revenue'], "P&L {$date}");
            $financial = $this->report("reports/financial-summary?{$range}");
            $this->assertEquals($sold, $financial['sales'], "financial {$date}");
            $this->assertSame([$date], array_column($financial['daily_breakdown'], 'date'));
            $vat = $this->report("reports/vat?from={$date}&to={$date}");
            $this->assertSame([$date], array_map(fn ($r) => substr($r['date'], 0, 10), $vat['rows']), "VAT {$date}");

            $dayEnd = $this->report("end-of-day/summary?date={$date}&branch_id={$this->branch->id}");
            $this->assertEquals([$sold, $count], [$dayEnd['total_sales'], $dayEnd['total_transactions']], "Day End {$date}");
        }

        // Asked for no date just after midnight: the new day.
        $this->assertSame('2027-03-10', $this->report('reports/daily')['date']);
        $this->assertSame('2027-03-10', $this->report('end-of-day/summary')['date']);
    }

    public function test_day_comparison_has_each_sale_in_its_hour(): void
    {
        $this->sellAt('2027-03-10 00:30', 3);
        $days = $this->report('reports/day-comparison?date_a=2027-03-09&date_b=2027-03-10');
        $this->assertEquals([10 => 8, 23 => 2], collect($days['a']['hourly'])->where('revenue', '>', 0)->pluck('revenue', 'hour')->all());
        $this->assertEquals([0 => 6], collect($days['b']['hourly'])->where('revenue', '>', 0)->pluck('revenue', 'hour')->all());
    }

    public function test_yesterdays_day_end_closed_after_midnight_leaves_out_the_new_days_sales(): void
    {
        $this->sellAt('2027-03-10 00:30', 3);
        $this->at('2027-03-10 00:45');
        $this->actingAs($this->admin)->postJson('/api/end-of-day', [
            'branch_id' => $this->branch->id, 'report_date' => '2027-03-09', 'opening_cash' => 0, 'actual_cash' => 8,
        ])->assertCreated();

        $closed = EndOfDay::whereDate('report_date', '2027-03-09')->firstOrFail();
        $this->assertEquals(10, $closed->total_sales);
        $this->assertEquals(8, $closed->expected_cash);
        $this->assertEquals(0, $closed->difference);
    }

    public function test_a_shop_day_in_utc(): void
    {
        $this->assertSame('2027-03-08 22:00:00', ShopTime::dayStart('2027-03-09')->toDateTimeString());
        $this->assertSame('2027-03-09 22:00:00', ShopTime::dayOver('2027-03-09')->toDateTimeString());
    }
}
