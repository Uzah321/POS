<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

/**
 * Day End and cash-up figures are stored in the base currency (USD) and shown
 * in the till's. At 2 decimals a count typed in another currency came back
 * different (ZiG 1,000 at 26.8 is $37.313432, kept as $37.31, shown as
 * ZiG 999.91) — they now keep 6 decimals, as sales do. A closed day also
 * keeps how many sales it had and what was paid with loyalty points (until
 * now counted in with "other" payments, though points aren't money taken).
 */
return new class extends Migration
{
    private const DAY_END = ['opening_cash', 'cash_sales', 'card_sales', 'mobile_money_sales', 'other_sales', 'total_sales',
        'total_refunds', 'total_expenses', 'total_salaries', 'total_rent_paid', 'expected_cash', 'actual_cash', 'difference'];
    private const CASH_UP = ['total_sales', 'cash_sales', 'card_sales', 'mobile_money_sales', 'other_sales',
        'declared_cash', 'expected_cash', 'variance'];

    public function up(): void
    {
        Schema::table('end_of_day', function (Blueprint $table) {
            foreach (self::DAY_END as $column) {
                $table->decimal($column, 18, 6)->default(0)->change();
            }
            $table->decimal('points_sales', 18, 6)->default(0)->after('other_sales');
            $table->unsignedInteger('total_transactions')->nullable()->after('total_sales');
        });

        Schema::table('shift_ends', function (Blueprint $table) {
            foreach (self::CASH_UP as $column) {
                $table->decimal($column, 18, 6)->default(0)->change();
            }
        });
    }

    public function down(): void
    {
        Schema::table('end_of_day', function (Blueprint $table) {
            $table->dropColumn(['points_sales', 'total_transactions']);
            foreach (self::DAY_END as $column) {
                $table->decimal($column, 15, 2)->default(0)->change();
            }
        });

        Schema::table('shift_ends', function (Blueprint $table) {
            foreach (self::CASH_UP as $column) {
                $table->decimal($column, 15, 2)->default(0)->change();
            }
        });
    }
};
