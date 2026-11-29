<?php

use App\Models\ExpenseCategory;
use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

/**
 * Recording an expense failed every time: the form asked for a payment method
 * and notes the table had nowhere to keep, and a site with no expense
 * categories couldn't save one at all (a category is required). The amount
 * now keeps 6 decimals, as sales do — it is stored in the base currency, and
 * at 2 decimals an expense typed in another currency drifted (ZiG 100 came
 * back as ZiG 99.96).
 */
return new class extends Migration
{
    public function up(): void
    {
        Schema::table('expenses', function (Blueprint $table) {
            $table->decimal('amount', 18, 6)->change();
            $table->string('payment_method', 30)->nullable()->after('expense_date');
            $table->text('notes')->nullable()->after('payment_method');
        });

        // Updates don't run the seeders: give a site with no categories the usual ones.
        if (! ExpenseCategory::where('is_active', true)->exists()) {
            foreach (['Rent', 'Utilities', 'Salaries', 'Marketing', 'Maintenance', 'Transport', 'Office Supplies', 'Miscellaneous'] as $name) {
                ExpenseCategory::updateOrCreate(['name' => $name], ['is_active' => true]);
            }
        }
    }

    public function down(): void
    {
        Schema::table('expenses', function (Blueprint $table) {
            $table->dropColumn(['payment_method', 'notes']);
            $table->decimal('amount', 15, 2)->change();
        });
        // The categories stay — expenses may use them.
    }
};
