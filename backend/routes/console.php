<?php

use App\Services\Finance\BalanceSheet;
use App\Services\Loyalty\LoyaltyService;
use Illuminate\Foundation\Inspiring;
use Illuminate\Support\Facades\Artisan;
use Illuminate\Support\Facades\Schedule;

Artisan::command('inspire', function () {
    $this->comment(Inspiring::quote());
})->purpose('Display an inspiring quote');

// Loyalty, once a day: points past their expiry date expire, members whose
// points expire soon are told, and today's birthdays get their bonus and
// birthday message. Each is safe to run again — nothing is expired, warned
// about, awarded or wished twice.
Artisan::command('loyalty:daily', function (LoyaltyService $loyalty) {
    $this->info('Points expired: ' . $loyalty->expireDue());
    $this->info('Expiry warnings: ' . $loyalty->sendExpiryWarnings());
    $this->info('Birthdays: ' . $loyalty->awardBirthdays());
})->purpose('Expire loyalty points, warn before they expire, and send birthday bonuses and wishes');

// Loyalty messages (WhatsApp and email) are sent as soon as the sale is
// answered; this catches any that couldn't be (mail server or WhatsApp down,
// a dropped connection) and tries again. The name stays for the cron already set up.
Artisan::command('loyalty:send-emails', function (LoyaltyService $loyalty) {
    $this->info('Loyalty messages sent: ' . $loyalty->notifier()->sendWaiting());
})->purpose('Send loyalty WhatsApp messages and emails that are waiting or failed');

// A copy of the balance sheet as the month closed, for the whole business and
// each branch — stock can't be valued again for a past date, so it is kept.
// Safe to run again: a month already saved is skipped.
Artisan::command('balance-sheet:month-end', function (BalanceSheet $sheet) {
    $this->info('Balance sheets saved: ' . $sheet->saveMonthEnd(now()->subMonthNoOverflow()->endOfMonth()));
})->purpose('Save the balance sheets for the month just ended');

// Run by the server's cron (`schedule:run` every minute — update.sh installs it).
Schedule::command('loyalty:daily')->dailyAt('06:00')->withoutOverlapping();
Schedule::command('loyalty:send-emails')->everyFiveMinutes()->withoutOverlapping();
// 00:05 UTC on the 1st (02:05 in Zimbabwe and South Africa), after the last day's trading.
Schedule::command('balance-sheet:month-end')->monthlyOn(1, '00:05')->withoutOverlapping();
