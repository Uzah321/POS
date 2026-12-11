<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Model;

/**
 * What selling a Made on Order item took out of ingredient stock (or a void
 * or refund put back: quantity below 0). Written by Product::useIngredients();
 * read by the Kitchen Ingredients report. Not in the audit log, nor on the
 * ingredient's Stock History: every sale adds one per ingredient.
 */
class IngredientUsage extends Model
{
    public const UPDATED_AT = null;

    protected $fillable = ['ingredient_id', 'warehouse_id', 'product_id', 'sale_id', 'kind', 'quantity'];

    protected $casts = ['quantity' => 'decimal:3'];
}
