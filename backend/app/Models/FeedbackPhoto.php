<?php

namespace App\Models;

use App\Models\Concerns\ServesImageByUrl;
use Illuminate\Database\Eloquent\Builder;
use Illuminate\Database\Eloquent\Model;

/** A photo on the "Scan to rate us" page — see App\Support\Feedback. `image` reads as its link. */
class FeedbackPhoto extends Model
{
    use ServesImageByUrl;

    protected $fillable = ['image', 'sort_order'];

    protected $casts = ['sort_order' => 'integer'];

    protected function imageRouteSegment(): string
    {
        return 'feedback/photos';
    }

    /** The order they show in: the first is the one behind the heading. */
    public function scopeInOrder(Builder $query): Builder
    {
        return $query->orderBy('sort_order')->orderBy('id');
    }
}
