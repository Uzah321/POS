<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\Eloquent\Relations\BelongsTo;

/**
 * One line of a customer's points ledger. points is signed: + credits the
 * customer, − debits them. Written only through App\Services\Loyalty\LoyaltyLedger.
 *
 * A line is never edited or deleted once written — a mistake is put right
 * with a new line (a manual adjustment, a reversal). The one field that does
 * change is remaining_points, the bookkeeping of how much of a credit is still
 * unspent, which is what lets points expire oldest-first.
 */
class LoyaltyTransaction extends Model
{
    /** What caused the line. */
    public const SOURCE_SALE              = 'sale';               // earned on a purchase
    public const SOURCE_REDEMPTION        = 'redemption';         // spent at the till
    public const SOURCE_SALE_REVERSAL     = 'sale_reversal';      // earned points taken back (void / refund)
    public const SOURCE_REDEMPTION_RETURN = 'redemption_return';  // spent points given back (void / refund)
    public const SOURCE_MANUAL            = 'manual';
    public const SOURCE_WELCOME           = 'welcome';
    public const SOURCE_BIRTHDAY          = 'birthday';
    public const SOURCE_EXPIRY            = 'expiry';

    protected $fillable = [
        'customer_id', 'sale_id', 'branch_id', 'user_id', 'refund_id', 'type', 'source', 'reference',
        'points', 'amount', 'balance_before', 'balance_after', 'note',
        'expires_at', 'remaining_points', 'idempotency_key',
    ];

    protected $casts = [
        'points'           => 'integer',
        'balance_before'   => 'integer',
        'balance_after'    => 'integer',
        'remaining_points' => 'integer',
        'amount'           => 'decimal:6',
        'expires_at'       => 'datetime',
    ];

    protected static function booted(): void
    {
        static::updating(function (LoyaltyTransaction $line) {
            $changed = array_diff(array_keys($line->getDirty()), ['remaining_points', 'updated_at']);
            if ($changed) {
                throw new \LogicException('A loyalty ledger line is never edited — record a new adjustment instead.');
            }
        });
        static::deleting(function () {
            throw new \LogicException('A loyalty ledger line is never deleted — record a new adjustment instead.');
        });
    }

    public function customer(): BelongsTo { return $this->belongsTo(Customer::class); }
    public function sale(): BelongsTo { return $this->belongsTo(Sale::class); }
    public function branch(): BelongsTo { return $this->belongsTo(Branch::class); }
    public function user(): BelongsTo { return $this->belongsTo(User::class); }
    public function refund(): BelongsTo { return $this->belongsTo(Refund::class); }
}
