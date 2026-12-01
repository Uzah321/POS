<?php

namespace App\Services\Loyalty;

use App\Models\Customer;
use App\Models\LoyaltyNotification;
use App\Models\LoyaltyTransaction;
use App\Models\Refund;
use App\Models\Sale;
use App\Models\User;
use Illuminate\Support\Carbon;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Str;

/**
 * The loyalty programme: who's a member, what a sale earns, paying with
 * points, putting points back when a sale is voided or refunded, manual
 * adjustments, bonuses and expiry. Every change of balance goes through
 * LoyaltyLedger; every email through LoyaltyNotifier.
 */
class LoyaltyService
{
    private ?LoyaltySettings $settings = null;

    public function __construct(private readonly LoyaltyLedger $ledger) {}

    public function settings(): LoyaltySettings
    {
        return $this->settings ??= LoyaltySettings::load();
    }

    public function calculator(): PointsCalculator
    {
        return new PointsCalculator($this->settings());
    }

    public function notifier(): LoyaltyNotifier
    {
        return new LoyaltyNotifier($this->settings());
    }

    public function userMayRedeem(?User $user): bool
    {
        return (bool) $user && ($user->hasRole('admin') || $user->can('redeem_loyalty'));
    }

    // ── Membership ───────────────────────────────────────────────────────

    /** Makes the customer a member (once), with the welcome bonus if there is one. */
    public function enrol(Customer $customer, ?User $by = null, ?int $branchId = null): Customer
    {
        return DB::transaction(function () use ($customer, $by, $branchId) {
            $locked = $this->ledger->lock($customer->id);
            $this->enrolLocked($locked, $by, $branchId ?? $locked->branch_id);

            return $locked->fresh();
        });
    }

    private function enrolLocked(Customer $customer, ?User $by, ?int $branchId): void
    {
        if ($customer->isLoyaltyMember()) {
            return;
        }
        $customer->loyalty_enrolled_at = now();
        $customer->save();

        $points = $this->settings()->enabled() ? $this->settings()->welcomePoints() : 0;
        $line = $points > 0 ? $this->ledger->post($customer, $points, [
            'type' => 'earned', 'source' => LoyaltyTransaction::SOURCE_WELCOME, 'key' => "customer:{$customer->id}:welcome",
            'branch_id' => $branchId, 'user_id' => $by?->id, 'note' => 'Welcome bonus',
            'expires_at' => $this->settings()->expiryFor(now()),
        ]) : null;

        $this->notifier()->record($customer, LoyaltyNotification::EVENT_WELCOME, "customer:{$customer->id}:welcome", [
            'points' => $points, 'balance_after' => (int) $customer->loyalty_points,
        ], $line?->id);
        if ($line) {
            $this->milestones($customer, $line);
        }
    }

    // ── At the till ──────────────────────────────────────────────────────

    /**
     * What the till shows for a customer on a sale of this total: their points
     * and what they can redeem — and, when redeeming needs the member's card,
     * whether the card the till scanned ($card) is theirs.
     */
    public function quote(Customer $customer, float $saleTotal, ?int $branchId, ?User $user, ?string $card = null): array
    {
        $s = $this->settings();
        if ($s->enabled() && $customer->isLoyaltyMember()) {
            DB::transaction(fn () => $this->expireLocked($this->ledger->lock($customer->id)));
            $customer->refresh();
        }

        $balance = (int) $customer->loyalty_points;
        $calc = $this->calculator();
        $branchOk = $s->branchEligible($branchId);
        $canRedeem = $s->redemptionEnabled() && $branchOk && $customer->isLoyaltyMember() && $this->userMayRedeem($user);
        $max = $canRedeem ? $calc->maxRedeemable($balance, $saleTotal) : 0;

        $message = match (true) {
            ! $s->enabled()                    => 'The loyalty programme is switched off.',
            ! $customer->isLoyaltyMember()     => 'Not a member yet.',
            ! $branchOk                        => 'Points aren\'t earned or redeemed at this branch.',
            ! $s->redemptionEnabled()          => 'Points can\'t be redeemed yet.',
            ! $this->userMayRedeem($user)      => 'You aren\'t allowed to take points as payment.',
            $max === 0 && $balance > 0 && $balance < $s->minRedeemPoints() => 'Needs ' . number_format($s->minRedeemPoints()) . ' points to redeem.',
            $max === 0                          => 'No points to redeem on this sale.',
            default                             => null,
        };

        return [
            'enabled'            => $s->enabled(),
            'programme_name'     => $s->programmeName(),
            'member'             => $customer->isLoyaltyMember(),
            'balance'            => $balance,
            'balance_value'      => $s->redemptionEnabled() ? $calc->value($balance) : 0.0,
            'point_value'        => $s->pointValue(),
            'branch_eligible'    => $branchOk,
            'can_redeem'         => $canRedeem && $max > 0,
            'min_redeem_points'  => $s->minRedeemPoints(),
            'max_redeem_points'  => $max,
            'max_redeem_value'   => $calc->value($max),
            'message'            => $message,
            'card_required'      => $s->cardRequired(),
            'has_card'           => $customer->loyalty_card_number !== null,
            'card_ok'            => $this->cardMatches($customer, $card),
        ];
    }

    /**
     * What these points take off a sale, checked against every rule —
     * before the sale is saved, so its payments add up. Checked again, with
     * the customer locked, when the points are taken (processSale).
     */
    public function priceRedemption(?int $customerId, int $points, float $saleTotal, ?int $branchId, ?User $user, ?string $card = null): float
    {
        $customer = $customerId ? Customer::find($customerId) : null;
        $this->assertRedeemable($customer, $points, $saleTotal, $branchId, $user);

        // The card is shown at the till: checked here, where the till's request is.
        if ($this->settings()->cardRequired() && ! $this->cardMatches($customer, $card)) {
            throw new \RuntimeException($customer->loyalty_card_number === null
                ? "{$customer->name} has no loyalty card yet — give them one (Customers page) before paying with points."
                : "Scan {$customer->name}'s loyalty card to pay with points.");
        }

        return $this->calculator()->value($points);
    }

    /** Whether this card number (as scanned or typed) is the customer's. */
    public function cardMatches(Customer $customer, ?string $card): bool
    {
        $card = LoyaltyCards::normalize($card);

        return $card !== null && $customer->loyalty_card_number !== null && hash_equals($customer->loyalty_card_number, $card);
    }

    private function assertRedeemable(?Customer $customer, int $points, float $saleTotal, ?int $branchId, ?User $user): void
    {
        $s = $this->settings();
        $fail = fn (string $why) => throw new \RuntimeException($why);

        if ($points < 1) $fail('Say how many points to redeem.');
        if (! $customer) $fail('Pick the customer whose points pay for this sale.');
        if (! $s->redemptionEnabled()) $fail('Paying with loyalty points is switched off (Settings > Loyalty).');
        if (! $this->userMayRedeem($user)) $fail('You aren\'t allowed to take loyalty points as payment (Users & Roles: redeem_loyalty).');
        if (! $s->branchEligible($branchId)) $fail('Loyalty points can\'t be redeemed at this branch.');
        if (! $customer->isLoyaltyMember()) $fail("{$customer->name} isn't a loyalty member.");
        if ($points > (int) $customer->loyalty_points) $fail("{$customer->name} has " . number_format((int) $customer->loyalty_points) . ' points — not enough to redeem ' . number_format($points) . '.');
        if ($s->minRedeemPoints() > 0 && $points < $s->minRedeemPoints()) $fail('At least ' . number_format($s->minRedeemPoints()) . ' points must be redeemed at a time.');
        if ($s->maxRedeemPoints() > 0 && $points > $s->maxRedeemPoints()) $fail('At most ' . number_format($s->maxRedeemPoints()) . ' points can be redeemed on one sale.');

        $max = $this->calculator()->maxRedeemable((int) $customer->loyalty_points, $saleTotal);
        if ($points > $max) {
            $fail($max > 0
                ? 'At most ' . number_format($max) . ' points can be redeemed on this sale.'
                : 'Points can\'t be redeemed on this sale.');
        }
    }

    /**
     * A sale's loyalty, inside the sale's own transaction: the points paid
     * with (if any) come off, then the sale's points go on. Rolled back with
     * the sale if anything fails, so points are only ever taken for a sale
     * that was saved.
     */
    public function processSale(Sale $sale, int $redeemPoints, ?User $user): void
    {
        if (! $sale->customer_id) {
            if ($redeemPoints > 0) {
                throw new \RuntimeException('Pick the customer whose points pay for this sale.');
            }
            return;
        }

        $s = $this->settings();
        if (! $s->enabled() && $redeemPoints === 0) {
            return;
        }

        $customer = $this->ledger->lock($sale->customer_id);
        $this->expireLocked($customer);
        $branch = $sale->branch?->name;

        $redemption = null;
        if ($redeemPoints > 0) {
            $this->assertRedeemable($customer, $redeemPoints, (float) $sale->total, $sale->branch_id, $user);
            $redemption = $this->ledger->post($customer, -$redeemPoints, [
                'type' => 'redeemed', 'source' => LoyaltyTransaction::SOURCE_REDEMPTION, 'key' => "sale:{$sale->id}:redeem",
                'sale_id' => $sale->id, 'branch_id' => $sale->branch_id, 'user_id' => $user?->id, 'reference' => $sale->reference,
                'amount' => $this->calculator()->value($redeemPoints), 'note' => 'Paid with points',
            ]);
        }

        $earn = null;
        if ($s->enabled() && $s->branchEligible($sale->branch_id)) {
            if (! $customer->isLoyaltyMember() && $s->autoEnrol()) {
                $this->enrolLocked($customer, $user, $sale->branch_id);
            }
            if ($customer->isLoyaltyMember()) {
                $eligible = $this->eligibleAmount($sale, (float) ($redemption?->amount ?? 0));
                $points = $this->calculator()->pointsFor($eligible);
                if ($points > 0) {
                    $earn = $this->ledger->post($customer, $points, [
                        'type' => 'earned', 'source' => LoyaltyTransaction::SOURCE_SALE, 'key' => "sale:{$sale->id}:earn",
                        'sale_id' => $sale->id, 'branch_id' => $sale->branch_id, 'user_id' => $user?->id, 'reference' => $sale->reference,
                        'amount' => round($eligible, 6), 'expires_at' => $s->expiryFor(now()),
                    ]);
                }
            }
        }

        // One message per sale each way: the points earned (mentioning any
        // spent), or the points spent where the earned one isn't sent.
        $notifier = $this->notifier();
        if ($earn) {
            $notifier->record($customer, LoyaltyNotification::EVENT_EARNED, "sale:{$sale->id}:earned", [
                'points' => $earn->points, 'balance_before' => $earn->balance_before, 'balance_after' => $earn->balance_after,
                'reference' => $sale->reference, 'purchase_amount' => (float) $sale->total, 'branch' => $branch,
                'redeemed_points' => $redemption ? -$redemption->points : 0, 'redeemed_value' => (float) ($redemption?->amount ?? 0),
            ], $earn->id, $sale->id);
        }
        if ($redemption) {
            $notifier->record($customer, LoyaltyNotification::EVENT_REDEEMED, "sale:{$sale->id}:redeemed", [
                'points' => -$redemption->points, 'value' => (float) $redemption->amount,
                'balance_before' => $redemption->balance_before, 'balance_after' => $redemption->balance_after,
                'reference' => $sale->reference, 'branch' => $branch,
            ], $redemption->id, $sale->id, array_diff(LoyaltyNotification::CHANNELS, $earn ? $s->channels(LoyaltyNotification::EVENT_EARNED) : []));
        }
        if ($earn) {
            $this->milestones($customer, $earn);
        }
    }

    /**
     * The part of a sale that earns points: the eligible items' totals after
     * their own discounts and their share of a whole-sale discount, less their
     * VAT when the programme leaves tax out, and less the share paid with
     * points unless points are earned on that too.
     */
    public function eligibleAmount(Sale $sale, float $redeemedValue = 0.0): float
    {
        $items = $sale->items()->with('product:id,category_id,brand_id')->get();
        $linesTotal = (float) $items->sum('total');
        $saleTotal = (float) $sale->total;
        if ($linesTotal <= 0 || $saleTotal <= 0) {
            return 0.0;
        }

        $s = $this->settings();
        $share = min(1.0, $saleTotal / $linesTotal);
        $eligible = $items->filter(fn ($item) => $s->productEligible($item->product));
        $amount = (float) $eligible->sum('total') * $share;
        if ($s->excludeTax()) {
            $amount -= (float) $eligible->sum('tax_amount') * $share;
        }
        if (! $s->earnOnPointsPaid() && $redeemedValue > 0) {
            $amount *= max(0.0, 1 - $redeemedValue / $saleTotal);
        }

        return max(0.0, $amount);
    }

    /** The sale's loyalty for its receipt: points earned and spent on it, and the balance now. */
    public function saleSummary(Sale $sale): ?array
    {
        if (! $sale->customer_id) {
            return null;
        }
        $lines = LoyaltyTransaction::where('sale_id', $sale->id)->get(['source', 'points']);
        if ($lines->isEmpty() && ! $this->settings()->enabled()) {
            return null;
        }
        $customer = $sale->relationLoaded('customer') ? $sale->customer : Customer::find($sale->customer_id);

        return [
            'programme_name' => $this->settings()->programmeName(),
            'member'         => (bool) $customer?->isLoyaltyMember(),
            'earned'         => (int) $lines->where('source', LoyaltyTransaction::SOURCE_SALE)->sum('points'),
            'redeemed'       => (int) -$lines->where('source', LoyaltyTransaction::SOURCE_REDEMPTION)->sum('points'),
            'balance'        => (int) Customer::whereKey($sale->customer_id)->value('loyalty_points'),
        ];
    }

    // ── Voids and refunds ────────────────────────────────────────────────

    public function reverseForVoid(Sale $sale, ?User $user): array
    {
        return $this->reverse($sale, 1.0, "void:{$sale->id}", null, $user, 'Sale voided');
    }

    /**
     * After a refund: the points the sale earned come back off, and points it
     * was paid with go back on, in proportion to how much of the sale has now
     * been refunded (all of them once it's fully refunded).
     */
    public function reverseForRefund(Refund $refund, Sale $sale, ?User $user): array
    {
        $refunded = (float) Refund::where('sale_id', $sale->id)->where('status', 'completed')->sum('amount');
        $fraction = $sale->status === 'refunded' || (float) $sale->total <= 0 ? 1.0 : min(1.0, $refunded / (float) $sale->total);

        return $this->reverse($sale, $fraction, "refund:{$refund->id}", $refund->id, $user, 'Refund ' . ($refund->reference ?? "#{$refund->id}"));
    }

    /** @return array{points_returned: int, value_returned: float, points_taken_back: int, points_not_taken_back: int} */
    private function reverse(Sale $sale, float $fraction, string $keyPrefix, ?int $refundId, ?User $user, string $why): array
    {
        $result = ['points_returned' => 0, 'value_returned' => 0.0, 'points_taken_back' => 0, 'points_not_taken_back' => 0];
        if (! $sale->customer_id || ! LoyaltyTransaction::where('sale_id', $sale->id)->exists()) {
            return $result;
        }

        $customer = $this->ledger->lock($sale->customer_id);
        $lines = LoyaltyTransaction::where('sale_id', $sale->id)->get();
        $sum = fn (string $source) => (int) $lines->where('source', $source)->sum('points');
        $target = fn (int $total) => $fraction >= 1 ? $total : (int) round($total * $fraction);
        $common = ['sale_id' => $sale->id, 'branch_id' => $sale->branch_id, 'user_id' => $user?->id, 'refund_id' => $refundId, 'reference' => $sale->reference];

        // Points the sale was paid with go back first, so the customer has
        // them to cover taking back what the sale earned.
        $redeemed = -$sum(LoyaltyTransaction::SOURCE_REDEMPTION);
        $giveBack = max(0, $target($redeemed) - $sum(LoyaltyTransaction::SOURCE_REDEMPTION_RETURN));
        if ($giveBack > 0) {
            $line = $this->ledger->post($customer, $giveBack, $common + [
                'type' => 'adjusted', 'source' => LoyaltyTransaction::SOURCE_REDEMPTION_RETURN, 'key' => "{$keyPrefix}:redemption-return",
                'amount' => $this->calculator()->value($giveBack), 'note' => "{$why} — points paid with returned",
                'expires_at' => $this->settings()->expiryFor(now()),
            ]);
            $result['points_returned'] = $line->points;
            $result['value_returned'] = (float) $line->amount;
        }

        $earned = $sum(LoyaltyTransaction::SOURCE_SALE);
        $takeBack = max(0, $target($earned) + $sum(LoyaltyTransaction::SOURCE_SALE_REVERSAL));
        $possible = min($takeBack, (int) $customer->loyalty_points);
        if ($possible > 0) {
            $earnLine = $lines->firstWhere('source', LoyaltyTransaction::SOURCE_SALE);
            $short = $takeBack - $possible;
            $this->ledger->post($customer, -$possible, $common + [
                'type' => 'adjusted', 'source' => LoyaltyTransaction::SOURCE_SALE_REVERSAL, 'key' => "{$keyPrefix}:sale-reversal",
                'note' => "{$why} — points earned taken back" . ($short > 0 ? " ({$short} already spent, so not taken back)" : ''),
                'spend_first' => $earnLine?->id,
            ]);
        }
        $result['points_taken_back'] = $possible;
        $result['points_not_taken_back'] = $takeBack - $possible;

        return $result;
    }

    // ── Manual adjustments ───────────────────────────────────────────────

    /** Adds (+) or takes away (−) points by hand, with the reason on the ledger. */
    public function adjust(Customer $customer, int $points, string $reason, User $user, ?string $requestKey = null): LoyaltyTransaction
    {
        if ($points === 0) {
            throw new \RuntimeException('Give a number of points to add or take away.');
        }
        if (trim($reason) === '') {
            throw new \RuntimeException('Say why the points are being adjusted.');
        }

        return DB::transaction(function () use ($customer, $points, $reason, $user, $requestKey) {
            $locked = $this->ledger->lock($customer->id);
            $this->expireLocked($locked);
            if ($points < 0 && -$points > (int) $locked->loyalty_points) {
                throw new \RuntimeException("{$locked->name} has " . number_format((int) $locked->loyalty_points) . ' points — that\'s the most that can be taken away.');
            }
            $line = $this->ledger->post($locked, $points, [
                'type' => 'adjusted', 'source' => LoyaltyTransaction::SOURCE_MANUAL,
                'key' => 'manual:' . ($requestKey ?: (string) Str::uuid()),
                'branch_id' => $user->branch_id ?? $locked->branch_id, 'user_id' => $user->id,
                'note' => trim($reason), 'expires_at' => $points > 0 ? $this->settings()->expiryFor(now()) : null,
            ]);
            if ($points > 0) {
                $this->milestones($locked, $line);
            }

            return $line;
        });
    }

    // ── Expiry, warnings and birthdays (run daily, see routes/console.php) ─

    /** Expires every credit past its date; returns how many points expired. */
    public function expireDue(?int $customerId = null): int
    {
        $customers = LoyaltyTransaction::where('remaining_points', '>', 0)
            ->whereNotNull('expires_at')->where('expires_at', '<=', now())
            ->when($customerId, fn ($q) => $q->where('customer_id', $customerId))
            ->distinct()->pluck('customer_id');

        $expired = 0;
        foreach ($customers as $id) {
            $expired += DB::transaction(fn () => $this->expireLocked($this->ledger->lock($id)));
        }

        return $expired;
    }

    /** Expires the locked customer's credits that are past their date. */
    private function expireLocked(Customer $customer): int
    {
        $lots = LoyaltyTransaction::where('customer_id', $customer->id)
            ->where('remaining_points', '>', 0)->whereNotNull('expires_at')->where('expires_at', '<=', now())
            ->orderBy('expires_at')->orderBy('id')->lockForUpdate()->get();

        $expired = 0;
        foreach ($lots as $lot) {
            $points = min((int) $lot->remaining_points, (int) $customer->loyalty_points);
            if ($points > 0) {
                $this->ledger->post($customer, -$points, [
                    'type' => 'expired', 'source' => LoyaltyTransaction::SOURCE_EXPIRY, 'key' => "lot:{$lot->id}:expire",
                    'branch_id' => $lot->branch_id, 'spend_first' => $lot->id,
                    'note' => 'Expired — earned ' . $lot->created_at?->toDateString(),
                ]);
                $expired += $points;
            }
            $lot->refresh();
            if ($lot->remaining_points > 0) {
                $lot->remaining_points = 0;
                $lot->saveQuietly();
            }
        }

        return $expired;
    }

    /** Warns members whose points expire within the warning period (once per batch of points). */
    public function sendExpiryWarnings(): int
    {
        $days = $this->settings()->expiryWarningDays();
        if (! $this->settings()->channels(LoyaltyNotification::EVENT_EXPIRY) || $days <= 0) {
            return 0;
        }

        $warned = 0;
        LoyaltyTransaction::where('remaining_points', '>', 0)
            ->whereNotNull('expires_at')->whereBetween('expires_at', [now(), now()->addDays($days)])
            ->orderBy('expires_at')->get()
            ->groupBy('customer_id')
            ->each(function ($lots, $customerId) use (&$warned) {
                $customer = Customer::find($customerId);
                $first = $lots->first();
                if ($customer && $this->notifier()->record($customer, LoyaltyNotification::EVENT_EXPIRY, "expiry:{$customerId}:{$first->id}", [
                    'points' => (int) $lots->sum('remaining_points'),
                    'expires_on' => $first->expires_at->toDateString(),
                    'balance_after' => (int) $customer->loyalty_points,
                ])) {
                    $warned++;
                }
            });

        return $warned;
    }

    /**
     * Members whose birthday is today (29 Feb counts as 28 Feb in other
     * years) get the birthday bonus, if there is one, and the birthday
     * message — WhatsApp or email, if either is on — with or without a bonus.
     * Returns how many members it was their birthday for.
     */
    public function awardBirthdays(?Carbon $today = null): int
    {
        $today ??= now();
        $points = $this->settings()->birthdayPoints();
        $greet = $this->settings()->channels(LoyaltyNotification::EVENT_BIRTHDAY) !== [];
        if (! $this->settings()->enabled() || ($points <= 0 && ! $greet)) {
            return 0;
        }

        $awarded = 0;
        Customer::whereNotNull('loyalty_enrolled_at')->whereNotNull('date_of_birth')->where('is_active', true)
            ->chunkById(500, function ($customers) use ($today, $points, &$awarded) {
                foreach ($customers as $customer) {
                    $dob = Carbon::parse($customer->date_of_birth);
                    $day = $dob->month === 2 && $dob->day === 29 && ! $today->isLeapYear() ? 28 : $dob->day;
                    if ($dob->month !== $today->month || $day !== $today->day || ! $this->settings()->branchEligible($customer->branch_id)) {
                        continue;
                    }
                    $key = "customer:{$customer->id}:birthday:{$today->year}";
                    if ($points <= 0) {
                        // Just the wishes: the message's own key stops a second one this year.
                        if ($this->notifier()->record($customer, LoyaltyNotification::EVENT_BIRTHDAY, $key, [
                            'points' => 0, 'balance_after' => (int) $customer->loyalty_points,
                        ])) {
                            $awarded++;
                        }
                        continue;
                    }
                    if ($this->ledger->find($key)) {
                        continue;
                    }
                    DB::transaction(function () use ($customer, $points, $key) {
                        $locked = $this->ledger->lock($customer->id);
                        $line = $this->ledger->post($locked, $points, [
                            'type' => 'earned', 'source' => LoyaltyTransaction::SOURCE_BIRTHDAY, 'key' => $key,
                            'branch_id' => $locked->branch_id, 'note' => 'Birthday bonus',
                            'expires_at' => $this->settings()->expiryFor(now()),
                        ]);
                        $this->notifier()->record($locked, LoyaltyNotification::EVENT_BIRTHDAY, $key, [
                            'points' => $line->points, 'balance_after' => $line->balance_after,
                        ], $line->id);
                        $this->milestones($locked, $line);
                    });
                    $awarded++;
                }
            });

        return $awarded;
    }

    // ── Milestones and totals ────────────────────────────────────────────

    /** The highest milestone this credit took the balance up to, if any — an email to say rewards are ready. Points stay. */
    private function milestones(Customer $customer, LoyaltyTransaction $credit): void
    {
        $crossed = array_filter($this->settings()->milestones(), fn ($m) => $credit->balance_before < $m && $credit->balance_after >= $m);
        if (! $crossed) {
            return;
        }
        $milestone = max($crossed);
        $this->notifier()->record($customer, LoyaltyNotification::EVENT_MILESTONE, "milestone:{$credit->id}:{$milestone}", [
            'milestone' => $milestone, 'balance_after' => $credit->balance_after, 'branch' => $credit->branch?->name,
        ], $credit->id, $credit->sale_id);
    }

    /** A customer's points over their membership. */
    public function totals(Customer $customer): array
    {
        $bySource = LoyaltyTransaction::where('customer_id', $customer->id)
            ->selectRaw('source, SUM(CASE WHEN points > 0 THEN points ELSE 0 END) AS credits, SUM(points) AS net')
            ->groupBy('source')->get()->keyBy('source');
        $net = fn (string $source) => (int) ($bySource[$source]->net ?? 0);

        return [
            'balance'            => (int) $customer->loyalty_points,
            'lifetime_earned'    => $net('sale') + $net('welcome') + $net('birthday') + (int) ($bySource['legacy']->credits ?? 0) + $net('sale_reversal'),
            'lifetime_redeemed'  => -$net('redemption') - $net('redemption_return'),
            'expired'            => -$net('expiry'),
            'manual_adjustments' => $net('manual'),
        ];
    }
}
