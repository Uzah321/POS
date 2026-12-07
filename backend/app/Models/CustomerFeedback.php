<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\Eloquent\Relations\BelongsTo;

/** A customer's rating from the "Scan to rate us" page — see App\Support\Feedback. */
class CustomerFeedback extends Model
{
    protected $table = 'customer_feedback';

    protected $fillable = ['branch_id', 'sale_id', 'rating', 'tags', 'comment', 'name', 'phone', 'product_ratings', 'ip_hash'];

    protected $hidden = ['ip_hash'];

    protected $casts = [
        'rating' => 'integer',
        'tags' => 'array',
        'product_ratings' => 'array',
    ];

    public function branch(): BelongsTo { return $this->belongsTo(Branch::class); }
    public function sale(): BelongsTo { return $this->belongsTo(Sale::class); }
}
