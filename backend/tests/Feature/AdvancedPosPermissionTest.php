<?php

namespace Tests\Feature;

use App\Models\Branch;
use App\Models\User;
use Database\Seeders\DatabaseSeeder;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Spatie\Permission\Models\Permission;
use Spatie\Permission\Models\Role;
use Spatie\Permission\PermissionRegistrar;
use Tests\TestCase;

/**
 * The restaurant till (Advanced POS and Tables) is for cashiers and waiters:
 * the use_advanced_pos permission, which admins don't get by default.
 */
class AdvancedPosPermissionTest extends TestCase
{
    use RefreshDatabase;

    public function test_live_sites_give_the_till_to_cashiers_and_waiters_only(): void
    {
        // A site as it is before the update: the roles exist, the permission doesn't.
        Permission::where('name', 'use_advanced_pos')->delete();
        foreach (['admin', 'manager', 'cashier', 'waiter'] as $name) {
            Role::firstOrCreate(['name' => $name, 'guard_name' => 'web']);
        }
        app(PermissionRegistrar::class)->forgetCachedPermissions();

        (require database_path('migrations/2026_12_01_000002_add_use_advanced_pos_permission.php'))->up();

        $has = fn (string $role) => Role::findByName($role)->hasPermissionTo('use_advanced_pos');
        $this->assertTrue($has('cashier'));
        $this->assertTrue($has('waiter'));
        $this->assertFalse($has('admin'));
        $this->assertFalse($has('manager'));

        $branch = Branch::create(['name' => 'Main', 'code' => 'MAIN', 'currency' => 'USD', 'is_active' => true, 'is_main' => true]);
        $cashier = tap(User::factory()->create(['branch_id' => $branch->id]))->assignRole('cashier');
        $admin = tap(User::factory()->create(['branch_id' => $branch->id]))->assignRole('admin');
        $this->assertContains('use_advanced_pos', $this->actingAs($cashier, 'sanctum')->getJson('/api/auth/me')->assertOk()->json('data.permissions'));
        $this->assertNotContains('use_advanced_pos', $this->actingAs($admin, 'sanctum')->getJson('/api/auth/me')->assertOk()->json('data.permissions') ?? []);
    }

    public function test_a_new_site_gives_admins_everything_but_the_till(): void
    {
        $this->seed(DatabaseSeeder::class);

        $admin = Role::findByName('admin');
        $this->assertFalse($admin->hasPermissionTo('use_advanced_pos'));
        $this->assertTrue($admin->hasPermissionTo('manage_settings'));
        $this->assertTrue(Role::findByName('cashier')->hasPermissionTo('use_advanced_pos'));
        $this->assertTrue(Role::findByName('waiter')->hasPermissionTo('use_advanced_pos'));
        $this->assertFalse(Role::findByName('manager')->hasPermissionTo('use_advanced_pos'));
    }
}
