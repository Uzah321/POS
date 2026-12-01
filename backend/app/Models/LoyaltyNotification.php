<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\Eloquent\Relations\BelongsTo;

/**
 * A loyalty message the POS decided to send — by email or WhatsApp (channel) —
 * and what became of it. The unique_key names the event it's for (this sale's
 * points, this milestone on this credit, this lot about to expire), so the
 * same message never goes twice the same way. A WhatsApp message keeps Meta's
 * id for it, which Meta's delivery reports name (delivered_at, read_at).
 */
class LoyaltyNotification extends Model
{
    public const EVENT_EARNED    = 'earned';
    public const EVENT_MILESTONE = 'milestone';
    public const EVENT_REDEEMED  = 'redeemed';
    public const EVENT_EXPIRY    = 'expiry_warning';
    public const EVENT_WELCOME   = 'welcome';
    public const EVENT_BIRTHDAY  = 'birthday';

    public const CHANNEL_EMAIL    = 'email';
    public const CHANNEL_WHATSAPP = 'whatsapp';
    public const CHANNELS = [self::CHANNEL_WHATSAPP, self::CHANNEL_EMAIL];

    public const STATUS_PENDING = 'pending';
    public const STATUS_SENT    = 'sent';
    public const STATUS_SKIPPED = 'skipped';
    public const STATUS_FAILED  = 'failed';

    protected $fillable = [
        'customer_id', 'loyalty_transaction_id', 'sale_id', 'event', 'channel', 'unique_key', 'email', 'phone',
        'provider_message_id', 'status', 'reason', 'attempts', 'data', 'sent_at', 'delivered_at', 'read_at',
    ];

    protected $casts = [
        'data'     => 'array',
        'attempts' => 'integer',
        'sent_at'  => 'datetime',
        'delivered_at' => 'datetime',
        'read_at'  => 'datetime',
    ];

    public function customer(): BelongsTo { return $this->belongsTo(Customer::class); }
    public function transaction(): BelongsTo { return $this->belongsTo(LoyaltyTransaction::class, 'loyalty_transaction_id'); }
    public function sale(): BelongsTo { return $this->belongsTo(Sale::class); }
}
