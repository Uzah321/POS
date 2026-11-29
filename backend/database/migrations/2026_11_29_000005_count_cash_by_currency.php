<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;
use Spatie\Permission\Models\Permission;
use Spatie\Permission\Models\Role;
use Spatie\Permission\PermissionRegistrar;

/**
 * Cash kept and counted per currency.
 *
 *  - Each payment records the currency the till took it in, and the rate
 *    (units per 1 USD) — the amount itself stays in the base currency, as
 *    before. Payments made before this have none: they count as USD.
 *  - currency_exchanges: money changed from one currency to another (ZAR
 *    handed in, USD taken out). Not a sale: it moves cash between currencies.
 *  - A cash-up and a Day End keep each currency's expected, counted and
 *    variance, with the rate used to add them up in USD.
 *  - A cash-up records when it was approved, and who reopened it and why.
 */
return new class extends Migration
{
    public function up(): void
    {
        Schema::table('sale_payments', function (Blueprint $table) {
            $table->string('currency_code', 10)->nullable()->after('amount');
            $table->decimal('exchange_rate', 18, 6)->nullable()->after('currency_code');
        });

        Schema::create('currency_exchanges', function (Blueprint $table) {
            $table->id();
            $table->string('reference', 32)->unique();
            $table->foreignId('branch_id')->constrained();
            // Who recorded it, and whose drawer the cash moved in (null: the branch's safe).
            $table->foreignId('user_id')->constrained();
            $table->foreignId('cashier_id')->nullable()->constrained('users')->nullOnDelete();
            $table->string('from_currency', 10);
            $table->decimal('from_amount', 18, 2);
            $table->string('to_currency', 10);
            $table->decimal('to_amount', 18, 2);
            // Units of the non-base currency per 1 base currency, as agreed for this exchange.
            $table->decimal('rate', 18, 6);
            // The system's own rate for that currency at the time — the gain or loss is measured against it.
            $table->decimal('system_rate', 18, 6);
            $table->text('notes')->nullable();
            $table->timestamp('exchanged_at');
            $table->timestamp('voided_at')->nullable();
            $table->foreignId('voided_by')->nullable()->constrained('users')->nullOnDelete();
            $table->text('void_reason')->nullable();
            $table->timestamps();
            $table->index(['branch_id', 'exchanged_at']);
            $table->index(['cashier_id', 'exchanged_at']);
        });

        Schema::table('shift_ends', function (Blueprint $table) {
            $table->json('currency_counts')->nullable()->after('variance');
            $table->timestamp('approved_at')->nullable()->after('approved_by');
            $table->foreignId('reopened_by')->nullable()->after('approved_at')->constrained('users')->nullOnDelete();
            $table->timestamp('reopened_at')->nullable()->after('reopened_by');
            $table->text('reopen_reason')->nullable()->after('reopened_at');
        });

        Schema::table('end_of_day', function (Blueprint $table) {
            $table->json('currency_counts')->nullable()->after('difference');
        });

        // Updates don't run DatabaseSeeder, so the permissions come from here.
        $convert = Permission::firstOrCreate(['name' => 'convert_currency', 'guard_name' => 'web']);
        $approve = Permission::firstOrCreate(['name' => 'approve_cash_ups', 'guard_name' => 'web']);
        Role::where('name', 'manager')->where('guard_name', 'web')->first()?->givePermissionTo([$convert, $approve]);
        Role::where('name', 'admin')->where('guard_name', 'web')->first()?->syncPermissions(Permission::all());
        app(PermissionRegistrar::class)->forgetCachedPermissions();
    }

    public function down(): void
    {
        Schema::table('end_of_day', fn (Blueprint $table) => $table->dropColumn('currency_counts'));
        Schema::table('shift_ends', function (Blueprint $table) {
            $table->dropConstrainedForeignId('reopened_by');
            $table->dropColumn(['currency_counts', 'approved_at', 'reopened_at', 'reopen_reason']);
        });
        Schema::dropIfExists('currency_exchanges');
        Schema::table('sale_payments', fn (Blueprint $table) => $table->dropColumn(['currency_code', 'exchange_rate']));
        // The permissions stay — staff may already hold them.
    }
};
