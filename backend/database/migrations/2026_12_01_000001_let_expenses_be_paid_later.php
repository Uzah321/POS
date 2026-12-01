<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Schema;

/**
 * An expense can be recorded before it is paid (a bill that has come in) and
 * marked paid later, saying where the money came from:
 *  - till:      a drawer's cash — that cash-up and the day's Day End expect
 *               that much less, in the currency it was paid in
 *  - account:   one of the balance sheet's money lines (bank, safe) — its
 *               amount goes down by the expense
 *  - elsewhere: money the system doesn't hold
 * It comes off profit when it is paid, as salaries do. A paid expense also
 * shows on the Cashflow page, and a rent expense linked to a lease shows on
 * the Rentals page as that lease's payment (counted once, as the expense).
 *
 * Expenses recorded before this always counted as paid on their own date, so
 * that's what they become — nothing already reported moves. Where their money
 * came from wasn't recorded, so paid_from stays empty and no drawer or
 * balance sheet line changes.
 */
return new class extends Migration
{
    public function up(): void
    {
        Schema::table('expenses', function (Blueprint $table) {
            $table->date('paid_on')->nullable();
            $table->timestamp('paid_at')->nullable();
            $table->foreignId('paid_by')->nullable()->constrained('users')->nullOnDelete();
            $table->string('paid_from', 20)->nullable();
            $table->foreignId('balance_sheet_item_id')->nullable()->constrained()->nullOnDelete();
            // Whose drawer the cash came out of, when paid from a till.
            $table->foreignId('drawer_user_id')->nullable()->constrained('users')->nullOnDelete();
            // The currency it was paid in (units per 1 USD), when paid from a till.
            $table->string('paid_currency', 10)->nullable();
            $table->decimal('paid_rate', 18, 6)->nullable();
            $table->foreignId('rental_id')->nullable()->constrained()->nullOnDelete();
            $table->index(['branch_id', 'paid_on']);
        });

        DB::table('expenses')->whereNull('paid_on')->update([
            'paid_on' => DB::raw('expense_date'),
            'paid_at' => DB::raw('created_at'),
        ]);

        Schema::table('rental_payments', function (Blueprint $table) {
            $table->foreignId('expense_id')->nullable()->unique()->constrained()->cascadeOnDelete();
        });

        Schema::table('cashflow_entries', function (Blueprint $table) {
            $table->foreignId('expense_id')->nullable()->unique()->constrained()->cascadeOnDelete();
        });
    }

    public function down(): void
    {
        Schema::table('cashflow_entries', function (Blueprint $table) {
            $table->dropConstrainedForeignId('expense_id');
        });

        Schema::table('rental_payments', function (Blueprint $table) {
            $table->dropConstrainedForeignId('expense_id');
        });

        Schema::table('expenses', function (Blueprint $table) {
            $table->dropIndex(['branch_id', 'paid_on']);
            $table->dropConstrainedForeignId('rental_id');
            $table->dropConstrainedForeignId('drawer_user_id');
            $table->dropConstrainedForeignId('balance_sheet_item_id');
            $table->dropConstrainedForeignId('paid_by');
            $table->dropColumn(['paid_on', 'paid_at', 'paid_from', 'paid_currency', 'paid_rate']);
        });
    }
};
