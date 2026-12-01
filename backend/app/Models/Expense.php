<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\Eloquent\Relations\BelongsTo;
use Illuminate\Database\Eloquent\Relations\HasOne;

/**
 * An expense: recorded when the bill comes in, counted against profit once it
 * is paid (paid_on). Where its money came from is in paid_from — see
 * App\Services\Finance\ExpensePayments.
 */
class Expense extends Model
{
    /** Where a paid expense's money came from. */
    public const SOURCES = [
        'till'      => "A till's cash",
        'account'   => 'A balance sheet money line',
        'elsewhere' => 'Somewhere else',
    ];

    protected $fillable = [
        'reference', 'branch_id', 'expense_category_id', 'user_id', 'approved_by',
        'description', 'amount', 'expense_date', 'payment_method', 'notes', 'receipt_image', 'status',
        'paid_on', 'paid_at', 'paid_by', 'paid_from', 'balance_sheet_item_id', 'drawer_user_id',
        'paid_currency', 'paid_rate', 'rental_id',
    ];

    // amount is in the base currency (USD), to 6 decimals like sales.
    protected $casts = [
        'expense_date' => 'date:Y-m-d',
        'paid_on'      => 'date:Y-m-d',
        'paid_at'      => 'datetime',
        'amount'       => 'decimal:6',
        'paid_rate'    => 'decimal:6',
    ];

    protected static function booted(): void
    {
        static::creating(function (Expense $e) {
            if (! $e->reference) {
                $e->reference = 'EXP-' . strtoupper(uniqid());
            }
        });
    }

    public function isPaid(): bool
    {
        return $this->paid_on !== null;
    }

    /** What was paid, in the currency it was paid in (a till payment), else in the base currency. */
    public function paidAmount(): float
    {
        return round((float) $this->amount * (float) ($this->paid_rate ?: 1), 2);
    }

    public function scopePaid($query)
    {
        return $query->whereNotNull('paid_on');
    }

    public function scopeUnpaid($query)
    {
        return $query->whereNull('paid_on');
    }

    public function branch(): BelongsTo { return $this->belongsTo(Branch::class); }
    public function category(): BelongsTo { return $this->belongsTo(ExpenseCategory::class, 'expense_category_id'); }
    public function user(): BelongsTo { return $this->belongsTo(User::class); }
    public function approver(): BelongsTo { return $this->belongsTo(User::class, 'approved_by'); }
    public function payer(): BelongsTo { return $this->belongsTo(User::class, 'paid_by'); }
    public function drawerUser(): BelongsTo { return $this->belongsTo(User::class, 'drawer_user_id'); }
    public function balanceSheetItem(): BelongsTo { return $this->belongsTo(BalanceSheetItem::class); }
    public function rental(): BelongsTo { return $this->belongsTo(Rental::class); }
    public function rentalPayment(): HasOne { return $this->hasOne(RentalPayment::class); }
    public function cashflowEntry(): HasOne { return $this->hasOne(CashflowEntry::class); }
}
