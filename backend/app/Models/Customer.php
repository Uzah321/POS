<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\Eloquent\Relations\HasMany;
use Illuminate\Database\Eloquent\SoftDeletes;

class Customer extends Model
{
    use SoftDeletes;

    protected $fillable = [
        'name', 'branch_id', 'email', 'phone', 'address', 'city', 'id_number', 'date_of_birth',
        // loyalty_points changes only through App\Services\Loyalty\LoyaltyLedger,
        // which writes the ledger line for it; never set it from a request.
        'balance', 'credit_limit', 'loyalty_points', 'loyalty_enrolled_at', 'loyalty_emails', 'is_active', 'notes',
    ];

    protected $casts = [
        'is_active' => 'boolean',
        'balance' => 'decimal:2',
        'credit_limit' => 'decimal:2',
        'loyalty_points' => 'integer',
        'loyalty_enrolled_at' => 'datetime',
        'loyalty_emails' => 'boolean',
        'date_of_birth' => 'date:Y-m-d',
    ];

    public function isLoyaltyMember(): bool
    {
        return $this->loyalty_enrolled_at !== null;
    }

    public function branch(): \Illuminate\Database\Eloquent\Relations\BelongsTo { return $this->belongsTo(Branch::class); }
    public function sales(): HasMany { return $this->hasMany(Sale::class); }
    public function loyaltyTransactions(): HasMany { return $this->hasMany(LoyaltyTransaction::class); }
    public function loyaltyNotifications(): HasMany { return $this->hasMany(LoyaltyNotification::class); }
    public function creditTransactions(): HasMany { return $this->hasMany(CustomerCreditTransaction::class); }
}
