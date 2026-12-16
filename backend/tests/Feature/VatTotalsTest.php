<?php

namespace Tests\Feature;

use App\Models\Branch;
use App\Models\Product;
use App\Models\Setting;
use App\Models\Stock;
use App\Models\User;
use App\Models\Warehouse;
use Database\Seeders\DatabaseSeeder;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Carbon;
use Tests\TestCase;

/**
 * The VAT total for a day, a week and a month: on the dashboard, the Financial
 * Report, the Reports tabs and Day End, all the same figure — the VAT inside
 * what was sold, less the VAT in what was refunded on those days.
 */
class VatTotalsTest extends TestCase
{
    use RefreshDatabase;

    /** A Wednesday: its week started on Monday the 15th. */
    private const TODAY = '2027-03-17';

    private User $admin;
    private Branch $branch;
    private Product $beef;
    private Product $bread;

    protected function setUp(): void
    {
        parent::setUp();
        $this->seed(DatabaseSeeder::class);
        Setting::set('tax_enabled', 'true');
        Setting::set('tax_rate', '15.5');
        $this->admin = User::where('username', 'admin')->firstOrFail();
        $this->branch = Branch::where('code', 'MAIN')->firstOrFail();
        // $11.55 is $10.00 and $1.55 VAT; bread carries none.
        $this->beef = $this->product('Beef Chuck', 11.55, true);
        $this->bread = $this->product('Bread', 1, false);
    }

    private function product(string $name, float $price, bool $taxable): Product
    {
        $product = Product::create([
            'name' => $name, 'slug' => str($name)->slug(), 'sku' => str($name)->slug(), 'branch_id' => $this->branch->id,
            'cost_price' => 0.5, 'selling_price' => $price, 'is_active' => true, 'is_taxable' => $taxable, 'track_stock' => true,
        ]);
        $warehouse = Warehouse::where('branch_id', $this->branch->id)->firstOrFail();
        Stock::create(['product_id' => $product->id, 'warehouse_id' => $warehouse->id, 'quantity' => 100]);

        return $product;
    }

    private function at(string $date): void
    {
        $this->travelTo(Carbon::parse("{$date} 12:00", 'Africa/Harare'));
    }

    private function sell(string $date, Product $product, float $quantity): array
    {
        $this->at($date);
        $price = (float) $product->selling_price;

        return $this->actingAs($this->admin)->postJson('/api/sales', [
            'branch_id' => $this->branch->id,
            'items' => [['product_id' => $product->id, 'quantity' => $quantity, 'unit_price' => $price]],
            'payments' => [['method' => 'cash', 'amount' => $price * $quantity]],
        ])->assertCreated()->json('data');
    }

    private function refund(string $date, array $sale, float $quantity): void
    {
        $this->at($date);
        $this->actingAs($this->admin)->postJson('/api/refunds', [
            'sale_id' => $sale['id'],
            'items' => [['sale_item_id' => $sale['items'][0]['id'], 'quantity' => $quantity]],
        ])->assertCreated();
    }

    /**
     * Last month $1.55 VAT; this month $3.10 on the 5th, $6.20 on Monday the
     * 15th, and $1.55 today with two loaves of tax-free bread. One of
     * Monday's four is refunded today.
     */
    private function aMonthOfSales(): void
    {
        $this->sell('2027-02-27', $this->beef, 1);
        $this->sell('2027-03-05', $this->beef, 2);
        $monday = $this->sell('2027-03-15', $this->beef, 4);
        $this->sell(self::TODAY, $this->beef, 1);
        $this->sell(self::TODAY, $this->bread, 2);
        $this->refund(self::TODAY, $monday, 1);
    }

    private function report(string $path): array
    {
        return $this->actingAs($this->admin)->getJson("/api/{$path}")->assertOk()->json('data');
    }

    private function assertVat(array $vat, float $sales, float $refunds, float $netSales): void
    {
        $this->assertEqualsWithDelta($sales, $vat['sales'], 0.0001);
        $this->assertEqualsWithDelta($refunds, $vat['refunds'], 0.0001);
        $this->assertEqualsWithDelta($sales - $refunds, $vat['total'], 0.0001);
        $this->assertEqualsWithDelta($netSales, $vat['net_sales'], 0.0001);
    }

    public function test_the_dashboard_has_the_vat_for_today_this_week_and_this_month(): void
    {
        $this->aMonthOfSales();

        $vat = $this->report('reports/dashboard')['vat'];
        // Today's refund is as much VAT as today's sale; the bread is all that's left.
        $this->assertVat($vat['today'], 1.55, 1.55, 2);
        $this->assertVat($vat['week'], 7.75, 1.55, 42);
        $this->assertVat($vat['month'], 10.85, 1.55, 62);
    }

    public function test_the_financial_report_has_the_vat_of_the_days_the_week_or_the_month_asked_for(): void
    {
        $this->aMonthOfSales();

        $day = $this->report('reports/financial-summary?period=daily&date_from=2027-03-15&date_to=2027-03-15');
        $this->assertVat($day['vat'], 6.2, 0, 40);
        $week = $this->report('reports/financial-summary?period=weekly&date_from=2027-03-11&date_to=' . self::TODAY);
        $this->assertVat($week['vat'], 7.75, 1.55, 42);
        $month = $this->report('reports/financial-summary?period=monthly&month=2027-03');
        $this->assertVat($month['vat'], 10.85, 1.55, 62);
    }

    /**
     * Six beef sold and kept and two bread, less what they cost and $9.30 VAT.
     * Every report takes the VAT off its net profit, and shows it on the way.
     */
    public function test_net_profit_is_after_vat_on_every_report(): void
    {
        $this->aMonthOfSales();
        $gross = 6 * 11.55 + 2 - 8 * 0.5;
        $net = $gross - 9.3;
        $range = 'date_from=2027-03-01&date_to=2027-03-31';

        $summary = $this->report('reports/financial-summary?period=monthly&month=2027-03');
        $this->assertEqualsWithDelta($gross, $summary['gross_profit'], 0.0001);
        $this->assertEqualsWithDelta(9.3, $summary['less_vat'], 0.0001);
        $this->assertEqualsWithDelta($net, $summary['profit_bd'], 0.0001);
        $this->assertEqualsWithDelta($summary['gross_profit'] - $summary['less_deductions'], $summary['profit_bd'], 0.0001);

        $this->assertEqualsWithDelta($net, $this->report("reports/profit-loss?{$range}")['net_profit'], 0.0001);
        $this->assertEqualsWithDelta($net, $this->report('reports/monthly?month=2027-03')['net_profit'], 0.0001);
        // Monday: four sold, $6.20 of it VAT, before any was refunded.
        $this->assertEqualsWithDelta(40 - 2, $this->report('reports/daily?date=2027-03-15')['net_profit'], 0.0001);
        $this->assertEqualsWithDelta(40 - 2, $this->report("end-of-day/summary?date=2027-03-15&branch_id={$this->branch->id}")['net_profit'], 0.0001);

        foreach (["reports/branch-comparison?{$range}" => 'rows', "reports/branch-consolidation?{$range}" => 'branches'] as $path => $rows) {
            $report = $this->report($path);
            $main = collect($report[$rows])->firstWhere('branch_id', $this->branch->id);
            $this->assertEqualsWithDelta(9.3, $main['vat'], 0.005, $path);
            $this->assertEqualsWithDelta($net, $main['net_profit'], 0.005, $path);
            $this->assertEqualsWithDelta(9.3, $report['totals']['vat'], 0.005, $path);
            $this->assertEqualsWithDelta($net, $report['totals']['net_profit'], 0.005, $path);
        }
    }

    public function test_the_reports_and_day_end_give_the_same_vat(): void
    {
        $this->aMonthOfSales();
        $month = 'date_from=2027-03-01&date_to=2027-03-31';

        $this->assertVat($this->report("reports/sales?{$month}")['vat'], 10.85, 1.55, 62);
        $this->assertVat($this->report("reports/profit-loss?{$month}")['vat'], 10.85, 1.55, 62);
        $this->assertVat($this->report('reports/monthly?month=2027-03')['vat'], 10.85, 1.55, 62);
        $this->assertVat($this->report('reports/daily?date=' . self::TODAY)['vat'], 1.55, 1.55, 2);
        $this->assertVat($this->report('end-of-day/summary?date=' . self::TODAY . "&branch_id={$this->branch->id}")['vat'], 1.55, 1.55, 2);
    }

    public function test_the_csv_and_pdf_downloads_have_the_vat(): void
    {
        $this->aMonthOfSales();

        foreach (['reports/financial-summary?period=monthly&month=2027-03&export=csv', 'reports/monthly/csv?month=2027-03'] as $path) {
            $csv = $this->actingAs($this->admin)->get("/api/{$path}")->assertOk()->streamedContent();
            $this->assertStringContainsString('"VAT on Sales",10.85', $csv);
            $this->assertStringContainsString('"Less VAT on Refunds",1.55', $csv);
            $this->assertStringContainsString('"VAT Total",9.30', $csv);
            $this->assertStringContainsString('"Sales before VAT",62.00', $csv);
            // 67.30 gross less 9.30 VAT, with no expenses.
            $this->assertStringContainsString('"Less VAT",9.30', $csv);
            $this->assertStringContainsString('"Total Deductions",9.30', $csv);
            $this->assertStringContainsString('"Profit B/d",58.00', $csv);
        }
        $csv = $this->actingAs($this->admin)->get('/api/reports/daily/csv?date=2027-03-15')->assertOk()->streamedContent();
        $this->assertStringContainsString('"VAT Total",6.20', $csv);

        $month = $this->report('reports/monthly?month=2027-03');
        $html = view('reports.monthly', ['data' => $month, 'month' => '2027-03'])->render();
        $this->assertStringContainsString('<strong>$9.30</strong>', $html);
        // The PDF's page rather than the PDF: making one takes more memory than the whole suite leaves.
        $day = $this->report('reports/daily?date=2027-03-15');
        $html = view('reports.daily', ['data' => $day, 'date' => '2027-03-15'])->render();
        $this->assertStringContainsString('<strong>$6.20</strong>', $html);
    }

    public function test_with_tax_off_there_is_no_vat(): void
    {
        Setting::set('tax_enabled', 'false');
        $this->sell(self::TODAY, $this->beef, 2);

        $this->assertVat($this->report('reports/dashboard')['vat']['today'], 0, 0, 23.1);
    }
}
