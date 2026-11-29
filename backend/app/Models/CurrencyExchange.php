<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\Eloquent\Relations\BelongsTo;

/**
 * Cash changed from one currency to another — e.g. ZAR 1,850 handed in for
 * USD 100. It moves cash between currencies in a drawer (or the branch's
 * safe) and is never a sale. A record is kept as it was: a mistake is voided
 * (with a reason), not edited or deleted.
 */
class CurrencyExchange extends Model
{
    protected $fillable = [
        'reference', 'branch_id', 'user_id', 'cashier_id', 'from_currency', 'from_amount', 'to_currency', 'to_amount',
        'rate', 'system_rate', 'notes', 'exchanged_at', 'voided_at', 'voided_by', 'void_reason',
    ];

    protected $casts = [
        'from_amount'  => 'decimal:2',
        'to_amount'    => 'decimal:2',
        'rate'         => 'decimal:6',
        'system_rate'  => 'decimal:6',
        'exchanged_at' => 'datetime',
        'voided_at'    => 'datetime',
    ];

    private const VOID_FIELDS = ['voided_at', 'voided_by', 'void_reason', 'updated_at'];

    protected static function booted(): void
    {
        static::updating(function (self $exchange) {
            if (array_diff(array_keys($exchange->getDirty()), self::VOID_FIELDS)) {
                throw new \LogicException('A currency exchange is kept as it was; void it and record it again.');
            }
        });
        static::deleting(function () {
            throw new \LogicException('A currency exchange is kept for the record; void it instead.');
        });
    }

    /** Exchanges that count (not voided). */
    public function scopeStanding($query)
    {
        return $query->whereNull('voided_at');
    }

    public function branch(): BelongsTo { return $this->belongsTo(Branch::class); }
    public function user(): BelongsTo { return $this->belongsTo(User::class); }
    public function cashier(): BelongsTo { return $this->belongsTo(User::class, 'cashier_id'); }
    public function voider(): BelongsTo { return $this->belongsTo(User::class, 'voided_by'); }
}
