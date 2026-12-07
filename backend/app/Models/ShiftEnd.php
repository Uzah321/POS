<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\Eloquent\Relations\BelongsTo;

class ShiftEnd extends Model
{
    protected $table = 'shift_ends';

    protected $fillable = [
        'branch_id', 'user_id', 'opened_by', 'shift_start', 'shift_end',
        'total_sales', 'cash_sales', 'card_sales', 'mobile_money_sales', 'other_sales',
        'total_transactions', 'declared_cash', 'expected_cash', 'variance', 'currency_counts',
        'notes', 'status', 'approved_by', 'approved_at', 'reopened_by', 'reopened_at', 'reopen_reason',
    ];

    protected $casts = [
        'shift_start'    => 'datetime',
        'shift_end'      => 'datetime',
        // Base currency (USD), to 6 decimals like sales.
        'total_sales'        => 'decimal:6',
        'cash_sales'         => 'decimal:6',
        'card_sales'         => 'decimal:6',
        'mobile_money_sales' => 'decimal:6',
        'other_sales'        => 'decimal:6',
        'declared_cash'      => 'decimal:6',
        'expected_cash'      => 'decimal:6',
        'variance'           => 'decimal:6',
        // Each currency: expected, counted, variance (in that currency) and the rate used to add them up in USD.
        'currency_counts'    => 'array',
        'approved_at'        => 'datetime',
        'reopened_at'        => 'datetime',
    ];

    public function reopenedBy(): BelongsTo { return $this->belongsTo(User::class, 'reopened_by'); }
    /** The manager whose password opened a cashier's cash-up. */
    public function openedBy(): BelongsTo { return $this->belongsTo(User::class, 'opened_by'); }

    public function branch(): BelongsTo { return $this->belongsTo(Branch::class); }
    public function user(): BelongsTo   { return $this->belongsTo(User::class); }
    public function approvedBy(): BelongsTo { return $this->belongsTo(User::class, 'approved_by'); }
}
