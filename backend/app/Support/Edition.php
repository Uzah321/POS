<?php

namespace App\Support;

use App\Models\Setting;

/**
 * Which version of the system this site runs:
 *  - Core: everything;
 *  - Nexa: the lighter, cheaper one — selling, cash-up, End Day, products
 *    and stock levels, expenses and the everyday reports, without the
 *    parts listed in CORE_ONLY.
 *
 * Kept in the `edition` setting, which only the server command changes
 * (`php artisan edition nexa`) — the Settings page can't, so a shop can't
 * move itself up. No setting means Core, so every site that was running
 * before Nexa existed carries on unchanged. Nothing is deleted when a site
 * moves to Nexa: those parts are only closed, and come back as they were
 * if it moves back.
 */
final class Edition
{
    public const CORE = 'core';
    public const NEXA = 'nexa';

    public const SETTING = 'edition';

    /** What each version is called, on screen and on paper. */
    public const NAMES = [self::CORE => 'Core', self::NEXA => 'Nexa'];

    /**
     * The parts only Core has. The same names are used by the routes
     * (`edition:<part>` middleware) and the web app (lib/edition.ts).
     */
    public const CORE_ONLY = [
        'production',        // Production runs, Break Bulk (case units)
        'ingredients',       // Ingredients and product recipes
        'stocktake',         // Stocktake and Stock Reconciliation
        'stock_issues',      // Issue Stock, and products marked Not for sale
        'transfers',         // Stock transfers between warehouses and branches
        'purchases',         // Purchase orders and suppliers
        'layby',
        'quotations',
        'loyalty',
        'feedback',          // "Scan to rate us" on receipts, the rating page, Customer Feedback
        'whatsapp',
        'email',             // Settings > Email and scheduled reports
        'finance',           // Financial Report, Balance Sheet, Cashflow, Salaries, Rentals, Commissions
        'attendance',
        'kitchen_display',   // Kitchen and Queue Display screens
        'customer_display',  // The screen facing the customer
        'currency_exchange',
        'ecocash',           // EcoCash agent transactions
        'branches',          // More than one branch, and comparing them
        'roles',             // Changing what each role may do
        'webhooks',
        'backups',
        'audit_log',
        'advanced_reports',  // Every report tab but Nexa's six (see lib/edition.ts)
        'scales',            // Weighing-scale barcodes and the Weighing Scales report
    ];

    /**
     * Read each time (one small query): a value kept in a static would outlive
     * a test, or a change. A database not set up yet (a new install before its
     * migrations) is Core, like any site without the setting.
     */
    public static function current(): string
    {
        try {
            return Setting::get(self::SETTING) === self::NEXA ? self::NEXA : self::CORE;
        } catch (\Illuminate\Database\QueryException) {
            return self::CORE;
        }
    }

    public static function isNexa(): bool
    {
        return self::current() === self::NEXA;
    }

    public static function name(): string
    {
        return self::NAMES[self::current()];
    }

    /** Whether this site has $part. Throws on a name that isn't one, so a typo in a route can't quietly open it. */
    public static function allows(string $part): bool
    {
        if (! in_array($part, self::CORE_ONLY, true)) {
            throw new \InvalidArgumentException("Unknown edition part: {$part}");
        }

        return ! self::isNexa();
    }

    public static function set(string $edition): void
    {
        if (! array_key_exists($edition, self::NAMES)) {
            throw new \InvalidArgumentException("Unknown edition: {$edition}");
        }
        Setting::set(self::SETTING, $edition, 'system');
    }

    /** What a refused request is told. */
    public static function refusal(): array
    {
        return [
            'success' => false,
            'code'    => 'NOT_IN_EDITION',
            'message' => 'This is not part of Nexa. It comes with Core, the full system.',
        ];
    }
}
