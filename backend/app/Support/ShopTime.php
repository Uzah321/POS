<?php

namespace App\Support;

use Illuminate\Support\Carbon;
use DateTimeInterface;
use DateTimeZone;
use Illuminate\Support\Facades\DB;

/**
 * The shop's own clock. Times are kept in UTC (config app.timezone); what's
 * printed or sent on — receipts, ZIMRA's receipt and fiscal-day times,
 * report headers — is the shop's local time, in config
 * app.business_timezone (BUSINESS_TIMEZONE, Harare by default).
 *
 * The shop's day runs from midnight to midnight on that clock too: the
 * dashboard, the reports and Day End all take their days from here (or
 * whereShopDays() on a query). By UTC days they turned over at 2am in Harare.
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

    /** The shop's date now, 'Y-m-d'. */
    public static function today(): string
    {
        return self::now()->toDateString();
    }

    /** The moment (UTC) a shop day starts: 22:00 the evening before, in Harare. */
    public static function dayStart(string $date): Carbon
    {
        return Carbon::parse($date, self::zone())->setTimezone(self::zone())->startOfDay()->utc();
    }

    /** The moment (UTC) a shop day is over: the next one's start, itself not part of the day. */
    public static function dayOver(string $date): Carbon
    {
        return Carbon::parse($date, self::zone())->setTimezone(self::zone())->startOfDay()->addDay()->utc();
    }

    /**
     * SQL for the shop's calendar date of a UTC timestamp column, to group by.
     * The offset is an integer built into the SQL, because it's grouped on as
     * well as selected; it's today's unless given (Harare's never changes).
     */
    public static function dateSql(string $column, ?int $offsetMinutes = null): string
    {
        $minutes = $offsetMinutes ?? self::now()->utcOffset();

        return match (DB::connection()->getDriverName()) {
            'pgsql'            => "DATE({$column} + INTERVAL '{$minutes} minutes')",
            'mysql', 'mariadb' => "DATE(DATE_ADD({$column}, INTERVAL {$minutes} MINUTE))",
            'sqlsrv'           => "CAST(DATEADD(minute, {$minutes}, {$column}) AS date)",
            default            => "DATE({$column}, '" . ($minutes >= 0 ? '+' : '') . "{$minutes} minutes')",
        };
    }
}
