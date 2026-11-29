<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\Eloquent\Relations\BelongsTo;

/** A dated copy of a whole balance sheet, kept as it was. Never edited; it may be deleted. */
class BalanceSheetSnapshot extends Model
{
    protected $fillable = ['branch_id', 'label', 'period', 'as_at', 'total_assets', 'total_liabilities', 'net_assets', 'data', 'created_by'];

    protected $casts = [
        'as_at'             => 'datetime',
        'total_assets'      => 'decimal:6',
        'total_liabilities' => 'decimal:6',
        'net_assets'        => 'decimal:6',
        'data'              => 'array',
    ];

    protected static function booted(): void
    {
        static::updating(function () {
            throw new \LogicException('A saved balance sheet is kept as it was; save a new one instead.');
        });
    }

    public function branch(): BelongsTo { return $this->belongsTo(Branch::class); }
    public function creator(): BelongsTo { return $this->belongsTo(User::class, 'created_by'); }
}
