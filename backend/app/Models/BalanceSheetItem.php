<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\Eloquent\Relations\BelongsTo;

/** A balance sheet line the owner enters: a bank balance, equipment, a loan, capital put in. Amount in base currency. */
class BalanceSheetItem extends Model
{
    public const SECTIONS = [
        'current_assets'        => 'Current assets',
        'fixed_assets'          => 'Fixed assets',
        'current_liabilities'   => 'Current liabilities',
        'long_term_liabilities' => 'Long-term liabilities',
        'equity'                => "Owner's equity",
    ];

    protected $fillable = ['branch_id', 'section', 'name', 'amount', 'notes', 'created_by', 'updated_by'];

    protected $casts = ['amount' => 'decimal:6'];

    public function branch(): BelongsTo { return $this->belongsTo(Branch::class); }
    public function creator(): BelongsTo { return $this->belongsTo(User::class, 'created_by'); }
    public function updater(): BelongsTo { return $this->belongsTo(User::class, 'updated_by'); }
}
