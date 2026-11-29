<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Schema;
use Spatie\Permission\Models\Permission;
use Spatie\Permission\Models\Role;
use Spatie\Permission\PermissionRegistrar;

/**
 * The loyalty programme, built on the points balance (customers.loyalty_points)
 * and ledger (loyalty_transactions) the POS already had.
 *
 * The ledger gains what an audit needs: where (branch) and by whom (user) each
 * change was made, the balance before it, what caused it (source), the sale
 * reference, and a unique key so the same sale, refund or bonus can never be
 * credited or debited twice. Credits that can expire carry their expiry date
 * and how many of their points are still unspent.
 *
 * points is signed from here on: + credits the customer, − debits them.
 * Before, every row was positive and its type said which way it went; those
 * rows are turned round to match.
 */
return new class extends Migration
{
    public function up(): void
    {
        Schema::table('loyalty_transactions', function (Blueprint $table) {
            $table->foreignId('branch_id')->nullable()->after('sale_id')->constrained()->nullOnDelete();
            $table->foreignId('user_id')->nullable()->after('branch_id')->constrained()->nullOnDelete();
            $table->foreignId('refund_id')->nullable()->after('user_id')->constrained()->nullOnDelete();
            $table->string('source', 30)->nullable()->after('type');
            $table->string('reference', 64)->nullable()->after('source');
            $table->decimal('amount', 15, 6)->nullable()->after('points');
            $table->integer('balance_before')->nullable()->after('amount');
            $table->timestamp('expires_at')->nullable();
            $table->integer('remaining_points')->nullable();
            $table->string('idempotency_key', 150)->nullable()->unique();

            $table->index(['customer_id', 'created_at']);
            $table->index(['source', 'created_at']);
            $table->index('expires_at');
        });

        // Signed points, and a source for the rows already there.
        DB::table('loyalty_transactions')->whereIn('type', ['redeemed', 'expired'])->where('points', '>', 0)
            ->update(['points' => DB::raw('0 - points')]);
        // The only "adjusted" rows the POS ever wrote took a voided sale's points back.
        DB::table('loyalty_transactions')->where('type', 'adjusted')->where('points', '>', 0)
            ->update(['points' => DB::raw('0 - points'), 'source' => 'sale_reversal']);
        DB::table('loyalty_transactions')->where('type', 'earned')->whereNotNull('sale_id')->update(['source' => 'sale']);
        DB::table('loyalty_transactions')->where('type', 'redeemed')->update(['source' => 'redemption']);
        DB::table('loyalty_transactions')->where('type', 'expired')->update(['source' => 'expiry']);
        DB::table('loyalty_transactions')->whereNull('source')->update(['source' => 'legacy']);
        DB::table('loyalty_transactions')->update(['balance_before' => DB::raw('balance_after - points')]);

        Schema::table('customers', function (Blueprint $table) {
            $table->timestamp('loyalty_enrolled_at')->nullable()->after('loyalty_points');
            $table->date('date_of_birth')->nullable()->after('id_number');
            // The customer's own choice: false stops every loyalty email to them.
            $table->boolean('loyalty_emails')->default(true)->after('loyalty_enrolled_at');
            $table->index('loyalty_enrolled_at');
        });

        // Customers who already hold points, or have earned any, are members.
        DB::table('customers')
            ->where(fn ($q) => $q->where('loyalty_points', '>', 0)
                ->orWhereIn('id', DB::table('loyalty_transactions')->select('customer_id')))
            ->update(['loyalty_enrolled_at' => DB::raw('created_at')]);

        // Every loyalty email the POS decides to send, and what became of it —
        // sent, skipped (no email address, opted out, email not set up) or
        // failed. The unique key is what stops the same email going twice.
        Schema::create('loyalty_notifications', function (Blueprint $table) {
            $table->id();
            $table->foreignId('customer_id')->constrained()->cascadeOnDelete();
            $table->foreignId('loyalty_transaction_id')->nullable()->constrained()->nullOnDelete();
            $table->foreignId('sale_id')->nullable()->constrained()->nullOnDelete();
            $table->string('event', 30);
            $table->string('unique_key', 150)->unique();
            $table->string('email')->nullable();
            $table->string('status', 20)->default('pending');
            $table->text('reason')->nullable();
            $table->unsignedSmallInteger('attempts')->default(0);
            $table->json('data')->nullable();
            $table->timestamp('sent_at')->nullable();
            $table->timestamps();

            $table->index(['status', 'created_at']);
            $table->index(['customer_id', 'created_at']);
        });

        // Updates don't run DatabaseSeeder, so the new permissions come from here.
        $view   = Permission::firstOrCreate(['name' => 'view_loyalty', 'guard_name' => 'web']);
        $redeem = Permission::firstOrCreate(['name' => 'redeem_loyalty', 'guard_name' => 'web']);
        Permission::firstOrCreate(['name' => 'adjust_loyalty', 'guard_name' => 'web']);
        Role::where('name', 'manager')->where('guard_name', 'web')->first()?->givePermissionTo([$view, $redeem]);
        Role::where('name', 'cashier')->where('guard_name', 'web')->first()?->givePermissionTo($redeem);
        Role::where('name', 'admin')->where('guard_name', 'web')->first()?->syncPermissions(Permission::all());
        app(PermissionRegistrar::class)->forgetCachedPermissions();
    }

    public function down(): void
    {
        Schema::dropIfExists('loyalty_notifications');

        Schema::table('customers', function (Blueprint $table) {
            $table->dropIndex(['loyalty_enrolled_at']);
            $table->dropColumn(['loyalty_enrolled_at', 'date_of_birth', 'loyalty_emails']);
        });

        DB::table('loyalty_transactions')->where('points', '<', 0)->update(['points' => DB::raw('0 - points')]);

        Schema::table('loyalty_transactions', function (Blueprint $table) {
            $table->dropIndex(['customer_id', 'created_at']);
            $table->dropIndex(['source', 'created_at']);
            $table->dropIndex(['expires_at']);
            $table->dropUnique(['idempotency_key']);
            $table->dropConstrainedForeignId('branch_id');
            $table->dropConstrainedForeignId('user_id');
            $table->dropConstrainedForeignId('refund_id');
            $table->dropColumn(['source', 'reference', 'amount', 'balance_before', 'expires_at', 'remaining_points', 'idempotency_key']);
        });
        // The permissions stay — staff may already hold them.
    }
};
