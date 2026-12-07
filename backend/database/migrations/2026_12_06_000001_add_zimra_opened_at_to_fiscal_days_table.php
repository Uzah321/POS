<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

/**
 * openDay now sends ZIMRA the shop's local time instead of UTC. The time it
 * sent is kept here, because the closing signature must carry the same date:
 * a day opened before this change (null here) still closes with its UTC date.
 */
return new class extends Migration {
    public function up(): void
    {
        Schema::table('fiscal_days', function (Blueprint $table) {
            $table->string('zimra_opened_at', 19)->nullable()->after('opened_remotely_at');
        });
    }

    public function down(): void
    {
        Schema::table('fiscal_days', function (Blueprint $table) {
            $table->dropColumn('zimra_opened_at');
        });
    }
};
