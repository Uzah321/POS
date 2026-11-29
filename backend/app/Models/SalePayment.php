<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\Eloquent\Relations\BelongsTo;

class SalePayment extends Model
{
    // amount is in the base currency (USD); currency_code / exchange_rate say what the till took it in.
    protected $fillable = ['sale_id', 'method', 'amount', 'currency_code', 'exchange_rate', 'reference', 'note'];
    protected $casts = ['amount' => 'decimal:6', 'exchange_rate' => 'decimal:6'];

    public function sale(): BelongsTo { return $this->belongsTo(Sale::class); }
}
