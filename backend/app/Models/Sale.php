<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\Eloquent\Relations\BelongsTo;
use Illuminate\Database\Eloquent\Relations\HasMany;
use Illuminate\Database\Eloquent\Relations\HasOne;
use Illuminate\Database\Eloquent\SoftDeletes;

class Sale extends Model
{
    use SoftDeletes;

    /**
     * Statuses that represent a real, finalized transaction for revenue/
     * transaction-count reporting — a sale keeps counting even after a later
     * (partial) refund, since the transaction did happen and sales.total is
     * never reduced by a refund (refunds are reported as their own separate
     * line, never netted out). Only 'draft' (never finalized) and 'voided'
     * (cancelled before/without a real transaction) are excluded. Every
     * report that aggregates sales revenue/transactions must use this same
     * set — otherwise a refunded sale silently vanishes from reports like
     * Cashier Performance while still showing (at full value) on Sales
     * History / My Sales, which never filter by status.
     */
    const REVENUE_STATUSES = ['completed', 'refunded', 'partially_refunded'];

    protected $fillable = [
        'reference', 'branch_id', 'business_type', 'warehouse_id', 'register_id', 'customer_id', 'user_id', 'status', 'kds_status',
        // The currency the till took the sale in and its rate (units per 1 USD); amounts stay in USD.
        'currency_code', 'exchange_rate',
        'subtotal', 'discount_amount', 'tax_amount', 'total', 'amount_paid', 'change_due',
        'discount_type', 'discount_value', 'coupon_code', 'notes', 'is_offline', 'completed_at',
        'table_number', 'order_type', 'table_id', 'waiter_id',
        'voided_by', 'voided_at', 'void_reason', 'client_ref',
    ];

    protected $casts = [
        'subtotal' => 'decimal:6',
        'discount_amount' => 'decimal:6',
        'tax_amount' => 'decimal:6',
        'total' => 'decimal:6',
        'amount_paid' => 'decimal:6',
        'change_due' => 'decimal:6',
        'discount_value' => 'decimal:6',
        'is_offline' => 'boolean',
        'order_number' => 'integer',
        'completed_at' => 'datetime',
        'voided_at' => 'datetime',
    ];

    /** The code the receipt's "Scan to rate us" link carries beside its reference — see App\Support\Feedback. */
    protected $appends = ['feedback_token'];

    public function getFeedbackTokenAttribute(): ?string
    {
        // From the attributes: a query that selected only some columns has no reference.
        $reference = $this->attributes['reference'] ?? null;

        return $reference ? \App\Support\Feedback::token((string) $reference) : null;
    }

    protected static function booted(): void
    {
        static::creating(function (Sale $sale) {
            if (! $sale->reference) {
                $sale->reference = 'SALE-' . strtoupper(uniqid());
            }
            if ($sale->order_number === null && $sale->branch_id) {
                $sale->order_number = static::nextOrderNumber((int) $sale->branch_id);
            }
        });
    }

    /**
     * The branch's next order number — the short number a customer is called
     * by. Counts up from 1 and starts again after each Day End run for the
     * branch. Locks the branch row so two tills ringing up at once can't take
     * the same number; inside the sale's transaction (as the creating hook
     * is) the lock holds until the sale is saved. Without $lock it only
     * looks — for the till to show the number coming up.
     */
    public static function nextOrderNumber(int $branchId, bool $lock = true): int
    {
        if ($lock) {
            Branch::whereKey($branchId)->lockForUpdate()->first();
        }

        return (int) static::where('branch_id', $branchId)->sinceDayEnd($branchId)->max('order_number') + 1;
    }

    /**
     * Sales rung up since their branch's last Day End — the day that's still
     * open, which order numbers count and Sales History shows. A branch that
     * has never run Day End: all of its sales. With $branchId, only that
     * branch's Day End is looked up.
     */
    public function scopeSinceDayEnd($query, ?int $branchId = null)
    {
        $dayEnds = EndOfDay::whereIn('id', EndOfDay::query()
                ->when($branchId, fn ($q) => $q->where('branch_id', $branchId))
                ->groupBy('branch_id')->selectRaw('MAX(id)'))
            ->get(['branch_id', 'created_at', 'last_sale_id']);

        return $query->where(function ($q) use ($dayEnds) {
            foreach ($dayEnds as $dayEnd) {
                $q->orWhere(function ($q) use ($dayEnd) {
                    $q->where('sales.branch_id', $dayEnd->branch_id);
                    if ($dayEnd->last_sale_id !== null) {
                        $q->where('sales.id', '>', $dayEnd->last_sale_id); // past the last sale it saw
                    } else {
                        $q->where('sales.created_at', '>=', $dayEnd->created_at); // a Day End from before it recorded that
                    }
                });
            }
            $q->orWhereNotIn('sales.branch_id', $dayEnds->pluck('branch_id'));
        });
    }

    /** Sales that count toward revenue/transaction reporting — see REVENUE_STATUSES. */
    public function scopeRevenueCounted($query)
    {
        return $query->whereIn('status', self::REVENUE_STATUSES);
    }

    public function branch(): BelongsTo { return $this->belongsTo(Branch::class); }
    public function warehouse(): BelongsTo { return $this->belongsTo(Warehouse::class); }
    public function register(): BelongsTo { return $this->belongsTo(Register::class); }
    public function customer(): BelongsTo { return $this->belongsTo(Customer::class); }
    public function cashier(): BelongsTo { return $this->belongsTo(User::class, 'user_id'); }
    public function voidedBy(): BelongsTo { return $this->belongsTo(User::class, 'voided_by'); }
    public function table(): BelongsTo { return $this->belongsTo(RestaurantTable::class, 'table_id'); }
    public function waiter(): BelongsTo { return $this->belongsTo(User::class, 'waiter_id'); }
    public function items(): HasMany { return $this->hasMany(SaleItem::class); }
    public function payments(): HasMany { return $this->hasMany(SalePayment::class); }
    public function refunds(): HasMany { return $this->hasMany(Refund::class); }
    public function fiscalReceipt(): HasOne { return $this->hasOne(FiscalReceipt::class); }
    public function goFiscalReceipt(): HasOne { return $this->hasOne(GoFiscalReceipt::class); }
}
