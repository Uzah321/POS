<?php

use Illuminate\Database\Migrations\Migration;
use Spatie\Permission\Models\Permission;
use Spatie\Permission\Models\Role;
use Spatie\Permission\PermissionRegistrar;

/**
 * The restaurant till — the Advanced POS and its Tables screen — is for the
 * staff who punch orders: cashiers and waiters. It gets its own permission,
 * "use_advanced_pos", which the sidebar and the till check strictly: unlike
 * everything else, an admin doesn't pass without it ticked. Roles & Permissions
 * shows it as "Advanced POS"; tick it there for any other role that should
 * have the till (a manager who also takes orders, say).
 *
 * Updates don't run the seeders, so the live sites get it here.
 */
return new class extends Migration
{
    public function up(): void
    {
        $permission = Permission::firstOrCreate(['name' => 'use_advanced_pos', 'guard_name' => 'web']);

        foreach (['cashier', 'waiter'] as $name) {
            Role::where('name', $name)->where('guard_name', 'web')->first()?->givePermissionTo($permission);
        }

        app(PermissionRegistrar::class)->forgetCachedPermissions();
    }

    public function down(): void
    {
        Permission::where('name', 'use_advanced_pos')->where('guard_name', 'web')->delete();
        app(PermissionRegistrar::class)->forgetCachedPermissions();
    }
};
