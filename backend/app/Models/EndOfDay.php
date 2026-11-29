<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\Eloquent\Relations\BelongsTo;

class EndOfDay extends Model
{
    protected $table = 'end_of_day';

    protected $fillable = [
        'branch_id', 'user_id', 'report_date', 'opening_cash', 'cash_sales', 'card_sales',
        'mobile_money_sales', 'other_sales', 'points_sales', 'total_sales', 'total_transactions', 'total_refunds', 'total_expenses',
        'total_salaries', 'total_rent_paid',
        'expected_cash', 'actual_cash', 'difference', 'currency_counts', 'notes', 'status', 'last_sale_id',
    ];

    // Amounts are in the base currency (USD), to 6 decimals so a count typed in another currency comes back as typed.
    protected $casts = [
        'report_date'        => 'date:Y-m-d',
        'opening_cash'       => 'decimal:6',
        'cash_sales'         => 'decimal:6',
        'card_sales'         => 'decimal:6',
        'mobile_money_sales' => 'decimal:6',
        'other_sales'        => 'decimal:6',
        'points_sales'       => 'decimal:6',
        'total_sales'        => 'decimal:6',
        'total_transactions' => 'integer',
        'total_refunds'      => 'decimal:6',
        'total_expenses'     => 'decimal:6',
        'total_salaries'     => 'decimal:6',
        'total_rent_paid'    => 'decimal:6',
        'expected_cash'      => 'decimal:6',
        'actual_cash'        => 'decimal:6',
        'difference'         => 'decimal:6',
        // Each currency: expected, counted, variance (in that currency) and the rate used to add them up in USD.
        'currency_counts'    => 'array',
    ];

    public function branch(): BelongsTo { return $this->belongsTo(Branch::class); }
    public function user(): BelongsTo { return $this->belongsTo(User::class); }
}
