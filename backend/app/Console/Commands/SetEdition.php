<?php

namespace App\Console\Commands;

use App\Support\Edition;
use Illuminate\Console\Command;

/**
 * Shows or changes which version this site runs — Core (everything) or Nexa
 * (the lighter one). Only from the server, so a shop can't move itself up.
 * Nothing is deleted either way.
 *
 *   php artisan edition          which one it is
 *   php artisan edition nexa     move to Nexa
 *   php artisan edition core     move to Core
 */
class SetEdition extends Command
{
    protected $signature = 'edition {edition? : core or nexa}';
    protected $description = 'Show or change which version this site runs: core (everything) or nexa (the lighter one)';

    public function handle(): int
    {
        $wanted = $this->argument('edition');
        if ($wanted === null) {
            $this->info('This site runs ' . Edition::name() . '.');
            return self::SUCCESS;
        }

        $wanted = strtolower(trim($wanted));
        if (! array_key_exists($wanted, Edition::NAMES)) {
            $this->error('Choose core or nexa.');
            return self::INVALID;
        }

        $before = Edition::name();
        Edition::set($wanted);
        $this->info($before === Edition::name()
            ? 'This site already runs ' . Edition::name() . '.'
            : "Moved from {$before} to " . Edition::name() . '. Open screens pick it up when they next load.');

        return self::SUCCESS;
    }
}
