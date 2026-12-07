<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

/**
 * A cashier's cash-up is opened by a manager entering their password: the
 * manager who did is kept with it. Null for a cash-up from before, and for a
 * manager's own.
 */
return new class extends Migration
{
    public function up(): void
    {
        Schema::table('shift_ends', function (Blueprint $table) {
            $table->foreignId('opened_by')->nullable()->after('user_id')->constrained('users')->nullOnDelete();
        });
    }

    public function down(): void
    {
        Schema::table('shift_ends', fn (Blueprint $table) => $table->dropConstrainedForeignId('opened_by'));
    }
};
