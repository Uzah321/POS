<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

/**
 * Dates the Stock Movement report puts stock changes on:
 *  - a transfer's dispatch (stock leaves the source) and, if it's cancelled
 *    on the way, its cancellation (stock goes back);
 *  - a stocktake's completion, which now also records what it changed as a
 *    correction adjustment.
 * Transfers and stocktakes from before this have none of them: the report
 * takes such a transfer as dispatched when it was created (and leaves out a
 * cancelled one: its stock went and came back), and works out an older
 * stocktake's change from its counts (counted less expected).
 */
return new class extends Migration {
    public function up(): void
    {
        Schema::table('stock_transfers', function (Blueprint $table) {
            $table->timestamp('dispatched_at')->nullable()->after('approved_at');
            $table->timestamp('cancelled_at')->nullable()->after('received_at');
        });
        Schema::table('stocktakes', function (Blueprint $table) {
            $table->timestamp('completed_at')->nullable()->after('status');
        });
    }

    public function down(): void
    {
        Schema::table('stock_transfers', function (Blueprint $table) {
            $table->dropColumn(['dispatched_at', 'cancelled_at']);
        });
        Schema::table('stocktakes', function (Blueprint $table) {
            $table->dropColumn('completed_at');
        });
    }
};
