<?php

namespace App\Support;

use Carbon\Carbon;
use DateTimeInterface;
use DateTimeZone;

/**
 * The shop's own clock. Times are kept in UTC (config app.timezone); what's
 * printed or sent on — receipts, ZIMRA's receipt and fiscal-day times,
 * report headers — is the shop's local time, in config
 * app.business_timezone (BUSINESS_TIMEZONE, Harare by default).
 */
final class ShopTime
{
    public const DEFAULT_ZONE = 'Africa/Harare';

    /** The shop's time zone; a mistyped BUSINESS_TIMEZONE falls back to Harare rather than breaking a sale. */
    public static function zone(): string
    {
        $zone = (string) config('app.business_timezone', self::DEFAULT_ZONE);

        return in_array($zone, DateTimeZone::listIdentifiers(), true) ? $zone : self::DEFAULT_ZONE;
    }

    /** $at as the shop's clock read it then. */
    public static function local(DateTimeInterface $at): Carbon
    {
        return Carbon::instance($at)->setTimezone(self::zone());
    }

    /** The shop's clock now. */
    public static function now(): Carbon
    {
        return now()->setTimezone(self::zone());
    }
}
