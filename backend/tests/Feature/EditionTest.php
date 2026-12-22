<?php

namespace Tests\Feature;

use App\Models\Branch;
use App\Models\Setting;
use App\Models\User;
use App\Services\Loyalty\LoyaltySettings;
use App\Support\Edition;
use App\Support\Feedback;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\Route;
use Spatie\Permission\Models\Permission;
use Spatie\Permission\Models\Role;
use Spatie\Permission\PermissionRegistrar;
use Tests\TestCase;

/**
 * Core (everything) and Nexa (the lighter one): a Nexa site refuses Core's
 * own parts even to an admin, keeps the everyday ones, reports loyalty and
 * "Scan to rate us" as off, and only the server command moves it.
 */
class EditionTest extends TestCase
{
    use RefreshDatabase;

    private User $admin;

    protected function setUp(): void
    {
        parent::setUp();

        $branch = Branch::create(['name' => 'Main', 'code' => 'MAIN', 'currency' => 'USD', 'is_active' => true, 'is_main' => true]);
        foreach (['view_reports', 'view_financial_reports', 'manage_settings', 'manage_stocktake', 'view_expenses', 'view_inventory', 'convert_currency'] as $name) {
            Permission::firstOrCreate(['name' => $name, 'guard_name' => 'web']);
        }
        Role::firstOrCreate(['name' => 'admin', 'guard_name' => 'web']);
        app(PermissionRegistrar::class)->forgetCachedPermissions();
        $this->admin = tap(User::factory()->create(['branch_id' => $branch->id]))->assignRole('admin');
    }

    /** Core-only places, as [method, address]. */
    private const CORE_ONLY = [
        ['GET', '/api/loyalty/dashboard'],
        ['GET', '/api/balance-sheet'],
        ['GET', '/api/production/plan'],
        ['GET', '/api/ingredients'],
        ['GET', '/api/reports/profit-loss'],
        ['GET', '/api/reports/stock-movement'],
        ['GET', '/api/reports/supplier-movement'],
        ['GET', '/api/reports/grv'],
        ['GET', '/api/reports/tenders'],
        ['GET', '/api/reports/ingredient-movement'],
        ['GET', '/api/reports/production'],
        ['GET', '/api/reports/stock-issues'],
        ['GET', '/api/inventory/issue-options'],
        ['POST', '/api/inventory/issue'],
        ['GET', '/api/reports/branch-consolidation'],
        ['GET', '/api/stocktakes'],
        ['GET', '/api/stock-reconciliation'],
        ['GET', '/api/laybys'],
        ['GET', '/api/quotations'],
        ['GET', '/api/purchase-orders'],
        ['GET', '/api/suppliers'],
        ['GET', '/api/stock-transfers'],
        ['GET', '/api/cashflow'],
        ['GET', '/api/salaries'],
        ['GET', '/api/currency-exchanges'],
        ['GET', '/api/ecocash'],
        ['GET', '/api/audit-logs'],
        ['GET', '/api/roles'],
        ['GET', '/api/backups'],
        ['GET', '/api/webhooks'],
        ['GET', '/api/feedback'],
        ['POST', '/api/branches'],
    ];

    /** What Nexa keeps. */
    private const EVERYDAY = [
        '/api/products',
        '/api/reports/sales',
        '/api/reports/payments',
        '/api/reports/daily',
        '/api/reports/inventory',
        '/api/reports/stock-valuation',
        '/api/reports/low-stock',
        '/api/expenses',
        '/api/expenses/payment-options',
        '/api/shift-end',
        '/api/branches',
        '/api/customers',
        '/api/settings',
    ];

    public function test_a_site_runs_core_until_it_is_moved(): void
    {
        $this->getJson('/api/edition')->assertOk()->assertExactJson(['edition' => 'core', 'name' => 'Core']);
        $this->actingAs($this->admin)->getJson('/api/settings')->assertOk()->assertJsonPath('data.edition', 'core');

        foreach (self::CORE_ONLY as [$method, $uri]) {
            $response = $this->actingAs($this->admin)->json($method, $uri);
            $this->assertNotSame('NOT_IN_EDITION', $response->json('code'), "{$method} {$uri} is open on Core");
        }
    }

    public function test_nexa_refuses_cores_own_parts_even_to_an_admin(): void
    {
        Edition::set(Edition::NEXA);
        $this->getJson('/api/edition')->assertOk()->assertExactJson(['edition' => 'nexa', 'name' => 'Nexa']);

        foreach (self::CORE_ONLY as [$method, $uri]) {
            $this->actingAs($this->admin)->json($method, $uri)
                ->assertStatus(403)
                ->assertJsonPath('code', 'NOT_IN_EDITION');
        }
        // The public "Scan to rate us" page too.
        $this->getJson('/api/feedback/page')->assertStatus(403);
    }

    public function test_nexa_keeps_the_everyday_parts(): void
    {
        Edition::set(Edition::NEXA);

        foreach (self::EVERYDAY as $uri) {
            $response = $this->actingAs($this->admin)->getJson($uri);
            $this->assertNotSame('NOT_IN_EDITION', $response->json('code'), "{$uri} should stay open on Nexa");
            $this->assertLessThan(500, $response->status(), "{$uri} failed on Nexa");
        }
        $this->actingAs($this->admin)->getJson('/api/settings')->assertOk()->assertJsonPath('data.edition', 'nexa');
    }

    public function test_the_settings_page_cannot_change_the_edition(): void
    {
        Edition::set(Edition::NEXA);

        $this->actingAs($this->admin)->postJson('/api/settings', ['edition' => 'core', 'company_name' => 'Spar'])->assertOk();

        $this->assertSame(Edition::NEXA, Edition::current());
        $this->assertSame('Spar', Setting::get('company_name'));
    }

    public function test_loyalty_and_scan_to_rate_read_as_off_on_nexa_and_come_back_on_core(): void
    {
        Setting::set('loyalty_enabled', 'true');
        Setting::set('feedback_enabled', 'true');
        $this->assertTrue(LoyaltySettings::load()->enabled());
        $this->assertTrue(Feedback::enabled());

        Edition::set(Edition::NEXA);
        $this->assertFalse(LoyaltySettings::load()->enabled());
        $this->assertFalse(Feedback::enabled());
        $settings = $this->actingAs($this->admin)->getJson('/api/settings')->assertOk();
        $settings->assertJsonPath('data.loyalty_enabled', 'false')->assertJsonPath('data.feedback_enabled', 'false');
        // Saved as they were.
        $this->assertSame('true', Setting::get('loyalty_enabled'));

        Edition::set(Edition::CORE);
        $this->actingAs($this->admin)->getJson('/api/settings')
            ->assertJsonPath('data.loyalty_enabled', 'true')
            ->assertJsonPath('data.feedback_enabled', 'true');
    }

    public function test_nexa_expenses_offer_no_balance_sheet_accounts_or_leases(): void
    {
        $this->actingAs($this->admin)->getJson('/api/expenses/payment-options')->assertOk()->assertJsonPath('data.can_use_accounts', true);

        Edition::set(Edition::NEXA);
        $this->actingAs($this->admin)->getJson('/api/expenses/payment-options')->assertOk()
            ->assertJsonPath('data.can_use_accounts', false)
            ->assertJsonPath('data.accounts', [])
            ->assertJsonPath('data.leases', []);
    }

    public function test_the_server_command_shows_and_changes_the_edition(): void
    {
        $this->artisan('edition')->expectsOutput('This site runs Core.')->assertSuccessful();
        $this->artisan('edition', ['edition' => 'nexa'])->expectsOutput('Moved from Core to Nexa. Open screens pick it up when they next load.')->assertSuccessful();
        $this->assertSame(Edition::NEXA, Edition::current());
        $this->artisan('edition', ['edition' => 'gold'])->assertExitCode(2);
        $this->assertSame(Edition::NEXA, Edition::current());
        $this->artisan('edition', ['edition' => 'CORE'])->assertSuccessful();
        $this->assertSame(Edition::CORE, Edition::current());
    }

    public function test_the_desktop_shortcut_carries_the_sites_name(): void
    {
        $this->get('/api/download/core-shortcut.url')->assertOk()
            ->assertHeader('Content-Disposition', 'attachment; filename="Core POS.url"');

        Edition::set(Edition::NEXA);
        $this->get('/api/download/core-shortcut.url')->assertOk()
            ->assertHeader('Content-Disposition', 'attachment; filename="Nexa POS.url"');
        $this->get('/api/download/core-shortcut.desktop')->assertOk()
            ->assertSee("Name=Nexa POS\n", false);
    }

    public function test_every_part_a_route_names_is_one_of_cores(): void
    {
        $named = [];
        foreach (Route::getRoutes() as $route) {
            foreach ($route->gatherMiddleware() as $middleware) {
                if (is_string($middleware) && str_starts_with($middleware, 'edition:')) {
                    $named[] = substr($middleware, strlen('edition:'));
                }
            }
        }

        $this->assertNotEmpty($named);
        $this->assertSame([], array_values(array_diff(array_unique($named), Edition::CORE_ONLY)));
    }
}
