<?php

namespace Tests\Feature;

use App\Models\AuditLog;
use App\Models\Branch;
use App\Models\Currency;
use App\Models\ShiftEnd;
use App\Models\User;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\Hash;
use Spatie\Permission\Models\Permission;
use Spatie\Permission\Models\Role;
use Spatie\Permission\PermissionRegistrar;
use Tests\TestCase;

/**
 * A cashier's cash-up is opened by a manager typing their password on the
 * cashier's till: without that it doesn't go in, and the manager who opened
 * it is kept with it.
 */
class CashUpManagerPasswordTest extends TestCase
{
    use RefreshDatabase;

    private Branch $branch;
    private User $cashier;
    private User $manager;

    protected function setUp(): void
    {
        parent::setUp();

        $this->branch = Branch::create(['name' => 'Main', 'code' => 'MAIN', 'currency' => 'USD', 'is_active' => true, 'is_main' => true]);
        Currency::updateOrCreate(['code' => 'USD'], ['name' => 'US Dollar', 'symbol' => '$', 'exchange_rate' => 1, 'is_default' => true, 'is_active' => true]);
        foreach (['create_sales', 'approve_cash_ups'] as $name) {
            Permission::firstOrCreate(['name' => $name, 'guard_name' => 'web']);
        }
        Role::firstOrCreate(['name' => 'cashier', 'guard_name' => 'web'])->syncPermissions(['create_sales']);
        Role::firstOrCreate(['name' => 'manager', 'guard_name' => 'web'])->syncPermissions(['create_sales', 'approve_cash_ups']);
        Role::firstOrCreate(['name' => 'supervisor', 'guard_name' => 'web'])->syncPermissions(['create_sales', 'approve_cash_ups']);
        app(PermissionRegistrar::class)->forgetCachedPermissions();

        $this->cashier = $this->user('Tendai', 'cashier', 'Till-pass1');
        $this->manager = $this->user('Rudo', 'manager', 'Rudo-1234');
    }

    private function user(string $name, string $role, string $password, array $extra = []): User
    {
        return tap(User::factory()->create(['branch_id' => $this->branch->id, 'name' => $name, 'password' => Hash::make($password)] + $extra))->assignRole($role);
    }

    private function open(string $password, ?User $as = null)
    {
        return $this->actingAs($as ?? $this->cashier, 'sanctum')->postJson('/api/shift-end/open', ['password' => $password]);
    }

    private function cashUp(?string $pass, ?User $as = null)
    {
        return $this->actingAs($as ?? $this->cashier, 'sanctum')->postJson('/api/shift-end', array_filter(['counts' => ['USD' => 0], 'manager_pass' => $pass]));
    }

    public function test_a_cashiers_cash_up_needs_a_manager_to_open_it(): void
    {
        $this->cashUp(null)->assertForbidden()->assertJsonPath('message', 'A manager needs to enter their password to open your cash-up.');
        $this->cashUp('made-up')->assertForbidden();

        $opened = $this->open('Rudo-1234')->assertOk()->assertJsonPath('data.manager.name', 'Rudo');
        $id = $this->cashUp($opened->json('data.pass'))->assertCreated()->json('data.id');

        $this->assertSame($this->manager->id, ShiftEnd::find($id)->opened_by);
        $listed = $this->actingAs($this->manager, 'sanctum')->getJson('/api/shift-end')->assertOk()->json('data.data');
        $this->assertSame('Rudo', collect($listed)->firstWhere('id', $id)['opened_by']['name']);

        $log = AuditLog::where('event', 'cash_up_opened')->sole();
        $this->assertSame($this->cashier->id, $log->user_id);
        $this->assertSame("Cash-up opened with Rudo's password", $log->description);
    }

    public function test_only_a_managers_password_opens_it(): void
    {
        $this->open('wrong')->assertUnprocessable()->assertJsonValidationErrors('password');
        // The cashier's own password, another cashier's, and a manager who has left don't either.
        $this->open('Till-pass1')->assertUnprocessable();
        $this->user('Farai', 'cashier', 'Farai-777');
        $this->open('Farai-777')->assertUnprocessable();
        $this->user('Gone', 'manager', 'Gone-999', ['is_active' => false]);
        $this->open('Gone-999')->assertUnprocessable();
        $this->assertSame(4, AuditLog::where('event', 'cash_up_refused')->count());

        // Anyone given approve_cash_ups can, whatever their role is called.
        $this->user('Nyasha', 'supervisor', 'Nyasha-55');
        $this->open('Nyasha-55')->assertOk()->assertJsonPath('data.manager.name', 'Nyasha');
    }

    public function test_one_opening_is_good_for_one_cash_up(): void
    {
        $pass = $this->open('Rudo-1234')->json('data.pass');
        $this->cashUp($pass)->assertCreated();
        $this->cashUp($pass)->assertForbidden();

        // Not for another cashier either.
        $farai = $this->user('Farai', 'cashier', 'Farai-777');
        $this->cashUp($this->open('Rudo-1234')->json('data.pass'), $farai)->assertForbidden();

        $this->cashUp($this->open('Rudo-1234')->json('data.pass'))->assertCreated();
    }

    public function test_an_opening_lasts_twelve_hours(): void
    {
        $pass = $this->open('Rudo-1234')->json('data.pass');
        $this->travel(13)->hours();
        $this->cashUp($pass)->assertForbidden();
    }

    public function test_a_manager_left_since_can_no_longer_have_opened_it(): void
    {
        $pass = $this->open('Rudo-1234')->json('data.pass');
        $this->manager->update(['is_active' => false]);
        $this->cashUp($pass)->assertForbidden();
    }

    public function test_a_managers_own_cash_up_needs_no_password(): void
    {
        $id = $this->cashUp(null, $this->manager)->assertCreated()->json('data.id');
        $this->assertNull(ShiftEnd::find($id)->opened_by);
    }
}
