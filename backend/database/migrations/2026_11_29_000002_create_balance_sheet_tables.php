<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;
use Spatie\Permission\Models\Permission;
use Spatie\Permission\Models\Role;
use Spatie\Permission\PermissionRegistrar;

/**
 * The balance sheet. The system works out the figures it records itself
 * (stock, unpaid salaries, layby deposits, ...); balance_sheet_items holds
 * what only the owner knows — bank balances, equipment, loans, capital put in.
 * balance_sheet_snapshots keeps a dated copy of a whole sheet, because stock
 * values can't be worked out again for a past date.
 */
return new class extends Migration
{
    public function up(): void
    {
        Schema::create('balance_sheet_items', function (Blueprint $table) {
            $table->id();
            // Null: belongs to the whole business (a loan in the company's name).
            $table->foreignId('branch_id')->nullable()->constrained()->cascadeOnDelete();
            $table->string('section', 40);
            $table->string('name', 120);
            // Base currency (USD), like every other amount.
            $table->decimal('amount', 18, 6)->default(0);
            $table->text('notes')->nullable();
            $table->foreignId('created_by')->nullable()->constrained('users')->nullOnDelete();
            $table->foreignId('updated_by')->nullable()->constrained('users')->nullOnDelete();
            $table->timestamps();
            $table->index(['branch_id', 'section']);
        });

        Schema::create('balance_sheet_snapshots', function (Blueprint $table) {
            $table->id();
            // Null: the whole business (every branch together).
            $table->foreignId('branch_id')->nullable()->constrained()->cascadeOnDelete();
            $table->string('label', 120);
            // 'YYYY-MM' on the copy saved automatically at the end of a month.
            $table->string('period', 7)->nullable();
            $table->timestamp('as_at');
            $table->decimal('total_assets', 18, 6)->default(0);
            $table->decimal('total_liabilities', 18, 6)->default(0);
            $table->decimal('net_assets', 18, 6)->default(0);
            $table->json('data');
            // Null: saved automatically.
            $table->foreignId('created_by')->nullable()->constrained('users')->nullOnDelete();
            $table->timestamps();
            $table->index(['branch_id', 'as_at']);
        });

        // Updates don't run DatabaseSeeder, so the permission comes from here.
        $manage = Permission::firstOrCreate(['name' => 'manage_balance_sheet', 'guard_name' => 'web']);
        Role::where('name', 'accountant')->where('guard_name', 'web')->first()?->givePermissionTo($manage);
        Role::where('name', 'admin')->where('guard_name', 'web')->first()?->syncPermissions(Permission::all());
        app(PermissionRegistrar::class)->forgetCachedPermissions();
    }

    public function down(): void
    {
        Schema::dropIfExists('balance_sheet_snapshots');
        Schema::dropIfExists('balance_sheet_items');
        // The permission stays — staff may already hold it.
    }
};
