<?php

namespace App\Services\Loyalty;

use App\Models\Customer;
use App\Models\LoyaltyTransaction;
use Illuminate\Support\Facades\DB;

/**
 * The only way a points balance changes: each change is a ledger line,
 * written in the same database transaction as the new balance, with the
 * customer's row locked so two tills can't both spend the same points.
 *
 * Every line carries an idempotency key naming what caused it ("sale:12:earn",
 * "refund:7:sale-reversal", …). Posting a key that's already in the ledger
 * changes nothing and returns that line, so a resent request, a retried job or
 * a double press never credits or debits twice. The unique index on the key
 * backs this up.
 *
 * Credits keep how many of their points are unspent (remaining_points);
 * debits spend them soonest-to-expire first, so expiry takes only what's left.
 */
final class LoyaltyLedger
{
    /** The customer's row, locked until the transaction ends. */
    public function lock(int $customerId): Customer
    {
        $this->assertInTransaction();

        return Customer::whereKey($customerId)->lockForUpdate()->firstOrFail();
    }

    public function find(string $key): ?LoyaltyTransaction
    {
        return LoyaltyTransaction::where('idempotency_key', $key)->first();
    }

    /**
     * Credits (+) or debits (−) the customer and writes the line. The customer
     * must come from lock(). A debit larger than the balance is refused.
     *
     * @param array{type: string, source: string, key: string, sale_id?: ?int, branch_id?: ?int, user_id?: ?int,
     *              refund_id?: ?int, reference?: ?string, amount?: ?float, note?: ?string,
     *              expires_at?: ?\DateTimeInterface, spend_first?: ?int} $line
     */
    public function post(Customer $customer, int $points, array $line): LoyaltyTransaction
    {
        $this->assertInTransaction();
        if ($existing = $this->find($line['key'])) {
            return $existing;
        }
        if ($points === 0) {
            throw new \InvalidArgumentException('A ledger line moves at least one point.');
        }

        $before = (int) $customer->loyalty_points;
        $after = $before + $points;
        if ($after < 0) {
            throw new \RuntimeException("The customer has {$before} points — not enough to take " . abs($points) . '.');
        }

        if ($points < 0) {
            $this->spend($customer->id, -$points, $line['spend_first'] ?? null);
        }

        $transaction = LoyaltyTransaction::create([
            'customer_id'      => $customer->id,
            'sale_id'          => $line['sale_id'] ?? null,
            'branch_id'        => $line['branch_id'] ?? null,
            'user_id'          => $line['user_id'] ?? null,
            'refund_id'        => $line['refund_id'] ?? null,
            'type'             => $line['type'],
            'source'           => $line['source'],
            'reference'        => $line['reference'] ?? null,
            'points'           => $points,
            'amount'           => $line['amount'] ?? null,
            'balance_before'   => $before,
            'balance_after'    => $after,
            'note'             => $line['note'] ?? null,
            'expires_at'       => $points > 0 ? ($line['expires_at'] ?? null) : null,
            'remaining_points' => $points > 0 ? $points : null,
            'idempotency_key'  => $line['key'],
        ]);

        // The ledger line is the audit record of this change.
        $customer->loyalty_points = $after;
        $customer->saveQuietly();

        return $transaction;
    }

    /**
     * Marks $points as spent across the customer's unspent credits — the one
     * named first (a sale's own earning, when that sale is refunded), then the
     * soonest to expire, then the oldest. Points from before the ledger kept
     * track (no unspent count) cover whatever's left.
     */
    private function spend(int $customerId, int $points, ?int $first): void
    {
        $credits = LoyaltyTransaction::where('customer_id', $customerId)
            ->where('remaining_points', '>', 0)
            ->orderByRaw('CASE WHEN id = ? THEN 0 ELSE 1 END', [$first ?? 0])
            ->orderByRaw('CASE WHEN expires_at IS NULL THEN 1 ELSE 0 END')
            ->orderBy('expires_at')
            ->orderBy('id')
            ->lockForUpdate()
            ->get();

        foreach ($credits as $credit) {
            if ($points <= 0) {
                break;
            }
            $take = min($points, (int) $credit->remaining_points);
            $credit->remaining_points = (int) $credit->remaining_points - $take;
            $credit->saveQuietly(); // bookkeeping only: the debit line is the record
            $points -= $take;
        }
    }

    private function assertInTransaction(): void
    {
        if (DB::transactionLevel() < 1) {
            throw new \LogicException('Loyalty points move only inside a database transaction.');
        }
    }
}
