<?php

namespace App\Services\Loyalty;

use App\Models\Customer;

/**
 * Loyalty card numbers. A card is either pre-printed (its number is scanned or
 * typed when the member signs up) or issued here — ten digits, printed on a
 * card from the Customers page. Whichever it is, no two customers hold it.
 */
final class LoyaltyCards
{
    /** How a card number is kept and compared: capitals, no spaces or dashes; null when there's none. */
    public static function normalize(mixed $number): ?string
    {
        $clean = strtoupper(preg_replace('/[\s\-]+/', '', trim((string) $number)) ?? '');

        return $clean === '' ? null : $clean;
    }

    /** What's wrong with a card number as typed or scanned, or null when it will do. */
    public static function problem(mixed $number): ?string
    {
        $clean = self::normalize($number);

        return $clean !== null && ! preg_match('/^[A-Z0-9]{4,40}$/', $clean)
            ? 'A card number is 4 to 40 letters and digits.'
            : null;
    }

    /** The customer (not deleted) holding this card, if any. */
    public static function holder(mixed $number, ?int $except = null): ?Customer
    {
        $clean = self::normalize($number);

        return $clean === null ? null : Customer::where('loyalty_card_number', $clean)
            ->when($except, fn ($q) => $q->whereKeyNot($except))
            ->first();
    }

    /** A new card number no one holds (nor held). */
    public static function issue(): string
    {
        do {
            $number = random_int(1, 9) . str_pad((string) random_int(0, 999999999), 9, '0', STR_PAD_LEFT);
        } while (Customer::withTrashed()->where('loyalty_card_number', $number)->exists());

        return $number;
    }
}
