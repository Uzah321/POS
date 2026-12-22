<?php

namespace Tests\Feature;

use App\Models\Branch;
use App\Models\Sale;
use App\Models\SalePayment;
use App\Models\User;
use App\Models\Warehouse;
use App\Support\ShopTime;
use Database\Seeders\DatabaseSeeder;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Carbon;
use Tests\TestCase;

/**
 * Receipts by Tender: each receipt under the tender it was paid with
 * (USD Cash, ZWG Swipe…), in the tendered currency and in USD.
 */
class TenderReportTest extends TestCase
{
    use RefreshDatabase;

    private User $admin;
    private Branch $branch;
    private Warehouse $store;

    protected function setUp(): void
    {
        parent::setUp();
        $this->seed(DatabaseSeeder::class);
        $this->admin = User::where('username', 'admin')->firstOrFail();
        $this->branch = Branch::where('code', 'MAIN')->firstOrFail();
        $this->store = Warehouse::defaultForBranch($this->branch->id);
        // A quiet day, after the demo sales: 10:00 in Harare.
        $this->travelTo(Carbon::parse('2027-02-10 08:00', 'UTC'));
    }

    /** A sale paid as given: [method, USD amount, currency|null, rate]. */
    private function sale(string $reference, float $total, array $payments, float $change = 0, string $status = 'completed'): Sale
    {
        $sale = Sale::create([
            'reference' => $reference, 'branch_id' => $this->branch->id, 'warehouse_id' => $this->store->id, 'user_id' => $this->admin->id,
            'status' => $status, 'subtotal' => $total, 'total' => $total, 'amount_paid' => $total + $change, 'change_due' => $change,
            'completed_at' => now(),
        ]);
        foreach ($payments as [$method, $usd, $currency, $rate]) {
            SalePayment::create(['sale_id' => $sale->id, 'method' => $method, 'amount' => $usd, 'currency_code' => $currency, 'exchange_rate' => $rate]);
        }
        return $sale;
    }

    private function report(string $from, string $to): array
    {
        return $this->actingAs($this->admin)->getJson("/api/reports/tenders?date_from={$from}&date_to={$to}")->assertOk()->json('data');
    }

    public function test_each_receipt_is_under_its_tender_in_both_currencies(): void
    {
        $this->sale('SALE-CASH', 7.5, [['cash', 10, 'USD', 1]], change: 2.5);          // $10 handed over, $2.50 back
        $this->sale('SALE-ZWG', 3.83, [['card', 3.83, 'ZWG', 30]]);                     // ZWG 114.90 swiped
        $this->sale('SALE-SPLIT', 20, [['cash', 5, 'USD', 1], ['card', 15, 'ZWG', 30]]); // half cash, the rest ZWG swipe
        $this->sale('SALE-OLD', 4, [['cash', 4, null, null]]);                          // before tills kept the currency
        $this->sale('SALE-VOID', 9, [['card', 9, 'USD', 1]], status: 'voided');

        $today = ShopTime::today();
        $data = $this->report($today, $today);
        $rows = collect($data['rows']);

        $this->assertSame(4, $data['receipts']);
        $this->assertFalse($rows->contains('receipt', 'SALE-VOID'));

        $cash = $rows->firstWhere('receipt', 'SALE-CASH');
        $this->assertSame(['cash|USD', 'USD', 7.5, 7.5, false], [$cash['tender'], $cash['currency'], (float) $cash['amount'], (float) $cash['usd'], $cash['split']]);

        $zwg = $rows->firstWhere('receipt', 'SALE-ZWG');
        $this->assertSame(['card|ZWG', 'ZWG', 114.9, 3.83], [$zwg['tender'], $zwg['currency'], $zwg['amount'], (float) $zwg['usd']]);

        $split = $rows->where('receipt', 'SALE-SPLIT')->keyBy('tender');
        $this->assertCount(2, $split);
        $this->assertSame([5.0, 450.0], [(float) $split['cash|USD']['amount'], (float) $split['card|ZWG']['amount']]);
        $this->assertTrue($split['card|ZWG']['split'] && $split['cash|USD']['split']);

        $this->assertSame('cash|USD', $rows->firstWhere('receipt', 'SALE-OLD')['tender']);

        $tenders = collect($data['tenders'])->keyBy('tender');
        $this->assertSame([3, 16.5], [$tenders['cash|USD']['receipts'], (float) $tenders['cash|USD']['usd']]);
        $this->assertSame([2, 564.9, 18.83], [$tenders['card|ZWG']['receipts'], (float) $tenders['card|ZWG']['amount'], (float) $tenders['card|ZWG']['usd']]);
        $this->assertEqualsWithDelta(35.33, $data['usd'], 0.0001);  // what was taken: 7.5 + 3.83 + 20 + 4
    }

    public function test_only_the_chosen_days_are_listed(): void
    {
        $this->sale('SALE-TODAY', 2, [['cash', 2, 'USD', 1]]);
        $this->travel(1)->days();
        $this->sale('SALE-TOMORROW', 3, [['cash', 3, 'USD', 1]]);

        $tomorrow = ShopTime::today();
        $this->assertSame(['SALE-TOMORROW'], collect($this->report($tomorrow, $tomorrow)['rows'])->pluck('receipt')->all());
        $this->assertCount(2, $this->report(Carbon::parse($tomorrow)->subDay()->toDateString(), $tomorrow)['rows']);
    }
}
