<?php

namespace App\Mail;

use App\Models\LoyaltyNotification;
use App\Models\Setting;
use App\Services\Loyalty\LoyaltyEmailContent;
use Illuminate\Mail\Mailable;
use Illuminate\Mail\Mailables\Address;
use Illuminate\Mail\Mailables\Content;
use Illuminate\Mail\Mailables\Envelope;

/** A loyalty email to a customer — HTML with the store's logo, and a plain-text copy. */
class LoyaltyEmail extends Mailable
{
    public LoyaltyEmailContent $body;

    public function __construct(public LoyaltyNotification $notification, private string $fromAddress = '', private string $fromName = '')
    {
        $this->body = LoyaltyEmailContent::for($notification);
    }

    public function envelope(): Envelope
    {
        return new Envelope(
            from: $this->fromAddress !== '' ? new Address($this->fromAddress, $this->fromName ?: null) : null,
            subject: $this->body->subject,
        );
    }

    public function content(): Content
    {
        return new Content(
            view: 'emails.loyalty',
            text: 'emails.loyalty-text',
            with: ['body' => $this->body, 'logo' => $this->logo()],
        );
    }

    /** The company logo (a data URL in Settings) as [bytes, mime], or null. */
    private function logo(): ?array
    {
        $logo = (string) Setting::get('company_logo', '');
        if (! preg_match('#^data:(image/(?:png|jpe?g|gif|webp));base64,(.+)$#s', $logo, $m)) {
            return null;
        }
        $bytes = base64_decode($m[2], true);

        return $bytes === false ? null : [$bytes, $m[1]];
    }
}
