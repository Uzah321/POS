<?php

namespace App\Support;

use App\Models\Setting;
use Illuminate\Contracts\Mail\Mailer;
use Illuminate\Support\Facades\Mail;

/**
 * The store's outgoing email, as set on Settings > Email (SMTP server, login,
 * sender). Without one there, the server's own mail settings (.env) are used
 * when they send anywhere real. The password is saved but never sent back to
 * a browser (see SettingController).
 */
final class StoreMailer
{
    public const KEYS = ['mail_host', 'mail_port', 'mail_encryption', 'mail_username', 'mail_password', 'mail_from_address', 'mail_from_name'];
    public const WRITE_ONLY = ['mail_password'];

    private const MAILER = 'store_smtp';

    /** Whether email can go anywhere: an SMTP server on Settings > Email, or a real mailer in .env. */
    public static function configured(): bool
    {
        if (trim((string) Setting::get('mail_host', '')) !== '') {
            return true;
        }

        return ! in_array(config('mail.default'), ['log', 'array', null, ''], true);
    }

    public static function mailer(): Mailer
    {
        $host = trim((string) Setting::get('mail_host', ''));
        if ($host === '') {
            return Mail::mailer();
        }

        $encryption = (string) Setting::get('mail_encryption', 'tls');
        config(['mail.mailers.' . self::MAILER => [
            'transport' => 'smtp',
            // smtps = TLS from the first byte (usually port 465); smtp upgrades with STARTTLS when the server offers it.
            'scheme'    => $encryption === 'ssl' ? 'smtps' : 'smtp',
            'host'      => $host,
            'port'      => (int) (Setting::get('mail_port') ?: ($encryption === 'ssl' ? 465 : 587)),
            'username'  => Setting::get('mail_username') ?: null,
            'password'  => Setting::get('mail_password') ?: null,
            'timeout'   => 15,
        ]]);
        app('mail.manager')->purge(self::MAILER);

        return Mail::mailer(self::MAILER);
    }

    /** @return array{0: string, 1: string} sender address and name */
    public static function from(): array
    {
        $address = trim((string) (Setting::get('mail_from_address') ?: Setting::get('company_email') ?: config('mail.from.address')));
        $name = trim((string) (Setting::get('mail_from_name') ?: Setting::get('company_name') ?: config('mail.from.name')));

        return [$address, $name];
    }

    /** What's wrong with these Settings > Email values, keyed by setting. */
    public static function validate(array $changes): array
    {
        $errors = [];
        if (array_key_exists('mail_port', $changes) && $changes['mail_port'] !== ''
            && (! preg_match('/^\d+$/', (string) $changes['mail_port']) || (int) $changes['mail_port'] < 1 || (int) $changes['mail_port'] > 65535)) {
            $errors['mail_port'] = 'Port must be a number from 1 to 65535, like 587.';
        }
        if (array_key_exists('mail_encryption', $changes) && ! in_array($changes['mail_encryption'], ['tls', 'ssl', 'none', ''], true)) {
            $errors['mail_encryption'] = 'Encryption must be TLS, SSL or none.';
        }
        if (! empty($changes['mail_from_address']) && ! filter_var($changes['mail_from_address'], FILTER_VALIDATE_EMAIL)) {
            $errors['mail_from_address'] = 'The sender address must be an email address.';
        }

        return $errors;
    }
}
