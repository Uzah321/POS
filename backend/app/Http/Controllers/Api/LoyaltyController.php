<?php

namespace App\Http\Controllers\Api;

use App\Models\Customer;
use App\Models\LoyaltyNotification;
use App\Models\LoyaltyTransaction;
use App\Services\Loyalty\LoyaltyCards;
use App\Services\Loyalty\LoyaltyEmailContent;
use App\Services\Loyalty\LoyaltyService;
use App\Services\Loyalty\LoyaltySettings;
use App\Services\Loyalty\PointsCalculator;
use App\Support\WhatsApp\WhatsAppCloud;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Carbon;
use Illuminate\Support\Facades\DB;

/**
 * Loyalty at the till (a customer's points and what they can redeem, joining
 * the programme), on the Customers page (history, manual adjustments), on
 * Settings (a preview of the rules) and on the Loyalty dashboard.
 */
class LoyaltyController extends BaseApiController
{
    public function __construct(private readonly LoyaltyService $loyalty) {}

    // ── The till ─────────────────────────────────────────────────────────

    /** GET /loyalty/customers/{customer}/checkout?total=&branch_id=&card= */
    public function checkout(Request $request, Customer $customer): JsonResponse
    {
        $this->mustServeCustomers($request);
        $this->mustReach($request, $customer);
        $data = $request->validate(['total' => 'required|numeric|min:0', 'branch_id' => 'nullable|integer', 'card' => 'nullable|string|max:60']);
        $branchId = isset($data['branch_id']) ? (int) $data['branch_id'] : ($request->user()->branch_id ?? $customer->branch_id);

        return $this->success($this->loyalty->quote($customer, (float) $data['total'], $branchId, $request->user(), $data['card'] ?? null) + [
            'customer' => $customer->only('id', 'name', 'phone', 'email'),
        ]);
    }

    /**
     * GET /loyalty/cards/{number} — the member holding a card, as the till
     * scans it: who they are, their points (and what they're worth), how
     * often they come, whether it's their birthday, and their last few points.
     */
    public function card(Request $request, string $number): JsonResponse
    {
        $this->mustServeCustomers($request);
        $customer = LoyaltyCards::holder($number);
        if (! $customer) {
            return $this->error('No customer has loyalty card ' . LoyaltyCards::normalize($number) . '.', 404);
        }
        $this->mustReach($request, $customer);
        $this->loyalty->expireDue($customer->id);
        $customer->refresh();

        $settings = $this->loyalty->settings();
        $totals = $this->loyalty->totals($customer);
        $sales = \App\Models\Sale::where('customer_id', $customer->id)->whereIn('status', \App\Models\Sale::REVENUE_STATUSES);
        $lastVisit = (clone $sales)->max('completed_at');
        $born = $customer->date_of_birth ? Carbon::parse($customer->date_of_birth) : null;

        return $this->success($customer->only('id', 'name', 'phone', 'email', 'loyalty_points', 'loyalty_enrolled_at', 'loyalty_card_number') + [
            'member' => $customer->isLoyaltyMember(),
            'programme_name' => $settings->programmeName(),
            'balance_value' => $settings->redemptionEnabled() ? $this->loyalty->calculator()->value((int) $customer->loyalty_points) : null,
            'lifetime_earned' => $totals['lifetime_earned'],
            'lifetime_redeemed' => $totals['lifetime_redeemed'],
            'visits' => (clone $sales)->count(),
            'last_visit' => $lastVisit ? Carbon::parse($lastVisit, 'UTC')->toIso8601String() : null,
            'birthday_today' => $born !== null && $born->format('m-d') === \App\Support\ShopTime::now()->format('m-d'),
            'next_milestone' => collect($settings->milestones())->first(fn ($m) => $m > $customer->loyalty_points),
            'recent' => LoyaltyTransaction::where('customer_id', $customer->id)->orderByDesc('id')->limit(5)
                ->get(['id', 'source', 'points', 'balance_after', 'reference', 'note', 'created_at']),
        ]);
    }

    /** GET /loyalty/cards/new — a card number no one holds, for a card the store will print. */
    public function newCard(Request $request): JsonResponse
    {
        $this->mustServeCustomers($request);

        return $this->success(['number' => LoyaltyCards::issue()]);
    }

    /**
     * POST /loyalty/customers — a new customer, joined to the programme, with
     * the phone number their messages go to (WhatsApp), their date of birth
     * (birthday wishes) and their loyalty card — scanned, or a new number
     * issued (issue_card). A customer in the branch with the same phone
     * number or email is never made twice: the answer is 409 with that
     * customer, to use instead.
     */
    public function register(Request $request): JsonResponse
    {
        $this->mustServeCustomers($request);
        $user = $request->user();
        $branchId = ($user->hasRole('admin') && $request->filled('branch_id')) ? (int) $request->branch_id : $user->branch_id;
        $data = $request->validate([
            'name'                => 'required|string|max:255',
            'phone'               => 'nullable|string|max:20|required_without:email',
            'email'               => 'nullable|email|max:255|required_without:phone',
            'date_of_birth'       => 'nullable|date|before:today|after:1900-01-01',
            'loyalty_emails'      => 'boolean',
            'loyalty_whatsapp'    => 'boolean',
            'loyalty_card_number' => 'nullable|string|max:60',
            'issue_card'          => 'boolean',
        ]);

        if ($existing = $this->findExisting($branchId, $data['phone'] ?? null, $data['email'] ?? null)) {
            return response()->json([
                'success' => false,
                'message' => "{$existing->name} is already a customer with this " . ($this->samePhone($existing->phone, $data['phone'] ?? null) ? 'phone number' : 'email') . ' — use their account.',
                'data'    => $existing->only('id', 'name', 'phone', 'email', 'loyalty_points', 'loyalty_enrolled_at'),
            ], 409);
        }
        if ($problem = $this->memberDetailsProblem($data['phone'] ?? null, $data['date_of_birth'] ?? null)) {
            return $this->error(reset($problem), 422, array_map(fn ($m) => [$m], $problem));
        }
        [$card, $cardProblem] = $this->cardFrom($data);
        if ($cardProblem) {
            return $this->error($cardProblem, 422, ['loyalty_card_number' => [$cardProblem]]);
        }

        $customer = DB::transaction(function () use ($data, $branchId, $user, $card) {
            $customer = Customer::create([
                'name' => $data['name'], 'phone' => $data['phone'] ?? null, 'email' => $data['email'] ?? null,
                'date_of_birth' => $data['date_of_birth'] ?? null, 'loyalty_emails' => $data['loyalty_emails'] ?? true,
                'loyalty_whatsapp' => $data['loyalty_whatsapp'] ?? true, 'loyalty_card_number' => $card,
                'branch_id' => $branchId, 'is_active' => true,
            ]);
            $this->loyalty->enrol($customer, $user, $branchId);

            return $customer->fresh();
        });

        return $this->success($customer, "{$customer->name} has joined " . $this->loyalty->settings()->programmeName(), 201);
    }

    /**
     * POST /loyalty/customers/{customer}/enrol — an existing customer joins.
     * Whatever of the member's details is sent (phone, date of birth, card…)
     * is saved first; a phone number and date of birth are needed to join.
     */
    public function enrol(Request $request, Customer $customer): JsonResponse
    {
        $this->mustServeCustomers($request);
        $this->mustReach($request, $customer);
        if (! $this->loyalty->settings()->enabled()) {
            return $this->error('The loyalty programme is switched off (Settings > Loyalty).', 422);
        }
        if ($customer->isLoyaltyMember()) {
            return $this->success($customer, "{$customer->name} is already a member");
        }

        $data = $request->validate([
            'phone'               => 'nullable|string|max:20',
            'email'               => 'nullable|email|max:255',
            'date_of_birth'       => 'nullable|date|before:today|after:1900-01-01',
            'loyalty_emails'      => 'boolean',
            'loyalty_whatsapp'    => 'boolean',
            'loyalty_card_number' => 'nullable|string|max:60',
            'issue_card'          => 'boolean',
        ]);
        $details = array_filter(
            array_intersect_key($data, array_flip(['phone', 'email', 'date_of_birth', 'loyalty_emails', 'loyalty_whatsapp'])),
            fn ($v) => $v !== null && $v !== '',
        );
        $phone = $details['phone'] ?? $customer->phone;
        $dob = $details['date_of_birth'] ?? $customer->date_of_birth?->toDateString();
        if ($problem = $this->memberDetailsProblem($phone, $dob, $customer->name)) {
            return $this->error(reset($problem), 422, array_map(fn ($m) => [$m], $problem));
        }
        [$card, $cardProblem] = $this->cardFrom($data, $customer->id);
        if ($cardProblem) {
            return $this->error($cardProblem, 422, ['loyalty_card_number' => [$cardProblem]]);
        }
        if ($card !== null) {
            $details['loyalty_card_number'] = $card;
        }

        $customer = DB::transaction(function () use ($customer, $details, $request) {
            if ($details) {
                $customer->update($details);
            }

            return $this->loyalty->enrol($customer, $request->user(), $request->user()->branch_id ?? $customer->branch_id);
        });

        return $this->success($customer->fresh(), "{$customer->name} has joined " . $this->loyalty->settings()->programmeName());
    }

    /**
     * What's missing or wrong in a new member's details, keyed by field —
     * their messages go to the phone (WhatsApp) and birthday wishes need the
     * date of birth.
     *
     * @return array<string, string>
     */
    private function memberDetailsProblem(?string $phone, ?string $dob, ?string $name = null): array
    {
        $whose = $name ? "{$name}'s" : "the customer's";
        $errors = [];
        if (trim((string) $phone) === '') {
            $errors['phone'] = "Enter {$whose} phone number — loyalty messages go to it on WhatsApp.";
        } elseif (WhatsAppCloud::normalizePhone($phone) === null) {
            $errors['phone'] = "That phone number isn't complete — enter it with all its digits, like 077 123 4567.";
        }
        if (trim((string) $dob) === '') {
            $errors['date_of_birth'] = "Enter {$whose} date of birth — for their birthday wishes.";
        }

        return $errors;
    }

    /**
     * The card a new member gets: the number scanned or typed, or a new one
     * when issue_card is asked for. [number or null, what's wrong or null]
     *
     * @return array{0: ?string, 1: ?string}
     */
    private function cardFrom(array $data, ?int $customerId = null): array
    {
        $card = LoyaltyCards::normalize($data['loyalty_card_number'] ?? null);
        if ($card === null) {
            return [! empty($data['issue_card']) ? LoyaltyCards::issue() : null, null];
        }
        if ($problem = LoyaltyCards::problem($card)) {
            return [null, $problem];
        }
        if ($holder = LoyaltyCards::holder($card, $customerId)) {
            return [null, "Loyalty card {$card} already belongs to {$holder->name}."];
        }

        return [$card, null];
    }

    // ── A customer's points ──────────────────────────────────────────────

    /** GET /loyalty/customers/{customer} — balance, totals, the ledger and emails. */
    public function show(Request $request, Customer $customer): JsonResponse
    {
        $this->mustAny($request, ['view_customers', 'view_loyalty', 'manage_customers']);
        $this->mustReach($request, $customer);
        $this->loyalty->expireDue($customer->id);
        $customer->refresh();

        $ledger = LoyaltyTransaction::with('user:id,name', 'branch:id,name')
            ->where('customer_id', $customer->id)
            ->orderByDesc('id')
            ->paginate(min(100, (int) ($request->per_page ?? 25)));

        return response()->json([
            'success' => true,
            'data' => [
                'customer' => $customer->only('id', 'name', 'phone', 'email', 'date_of_birth', 'loyalty_emails', 'loyalty_whatsapp', 'loyalty_card_number', 'loyalty_enrolled_at', 'branch_id'),
                'member' => $customer->isLoyaltyMember(),
                'totals' => $this->loyalty->totals($customer),
                'balance_value' => $this->loyalty->settings()->redemptionEnabled() ? $this->loyalty->calculator()->value((int) $customer->loyalty_points) : null,
                'next_milestone' => collect($this->loyalty->settings()->milestones())->first(fn ($m) => $m > $customer->loyalty_points),
                'expiring' => LoyaltyTransaction::where('customer_id', $customer->id)->where('remaining_points', '>', 0)
                    ->whereNotNull('expires_at')->orderBy('expires_at')->limit(5)->get(['remaining_points', 'expires_at']),
                'notifications' => LoyaltyNotification::where('customer_id', $customer->id)->latest('id')->limit(20)
                    ->get(['id', 'event', 'channel', 'status', 'reason', 'email', 'phone', 'sent_at', 'delivered_at', 'read_at', 'created_at']),
                'ledger' => $ledger,
            ],
        ]);
    }

    /** POST /loyalty/customers/{customer}/adjust — points by hand, with a reason. */
    public function adjust(Request $request, Customer $customer): JsonResponse
    {
        $this->mustAny($request, ['adjust_loyalty']);
        $this->mustReach($request, $customer);
        $data = $request->validate([
            'points'      => 'required|integer|not_in:0|between:-10000000,10000000',
            'reason'      => 'required|string|min:3|max:255',
            'request_key' => 'nullable|string|max:64',
        ]);
        if (! $customer->isLoyaltyMember()) {
            return $this->error("{$customer->name} isn't a loyalty member — enrol them first.", 422);
        }

        try {
            $line = $this->loyalty->adjust($customer, (int) $data['points'], $data['reason'], $request->user(), $data['request_key'] ?? null);
        } catch (\RuntimeException $e) {
            return $this->error($e->getMessage(), 422);
        }

        return $this->success($line->load('user:id,name'), 'Points ' . ($line->points > 0 ? 'added' : 'taken away'));
    }

    // ── Settings ─────────────────────────────────────────────────────────

    /**
     * POST /loyalty/preview — what a purchase would earn under these rules
     * (the saved ones with the page's unsaved changes over them), worked out
     * exactly as a sale is.
     */
    public function preview(Request $request): JsonResponse
    {
        $data = $request->validate(['amount' => 'required|numeric|min:0|max:100000000', 'settings' => 'nullable|array']);
        $saved = \App\Models\Setting::where('key', 'like', 'loyalty_%')->pluck('value', 'key')->all();
        $changes = LoyaltySettings::normalize(array_filter($data['settings'] ?? [], fn ($v, $k) => LoyaltySettings::isLoyaltyKey((string) $k), ARRAY_FILTER_USE_BOTH));
        $settings = LoyaltySettings::fromArray(array_merge($saved, $changes));
        $calc = new PointsCalculator($settings);

        $amount = (float) $data['amount'];
        $points = $calc->pointsFor($amount);
        $value = $calc->value($points);

        return $this->success([
            'amount'         => $amount,
            'points'         => $points,
            'value'          => $value,
            'reward_percent' => $amount > 0 ? round($value / $amount * 100, 2) : 0,
            'qualifies'      => PointsCalculator::cents($amount) >= PointsCalculator::cents($settings->minPurchase()),
            'how_to_redeem'  => LoyaltyEmailContent::howToRedeem($settings, $calc),
            'errors'         => LoyaltySettings::validate(array_merge($saved, $changes)),
        ]);
    }

    // ── Dashboard ────────────────────────────────────────────────────────

    /** GET /loyalty/dashboard?date_from=&date_to=&branch_id= */
    public function dashboard(Request $request): JsonResponse
    {
        $this->mustAny($request, ['view_loyalty']);
        [$branchId, $from, $to] = $this->period($request);
        $settings = $this->loyalty->settings();
        $calc = $this->loyalty->calculator();

        $period = fn () => LoyaltyTransaction::query()
            ->when($branchId, fn ($q) => $q->where('branch_id', $branchId))
            ->whereBetween('created_at', [$from, $to]);
        $bySource = $period()->selectRaw('source, SUM(CASE WHEN points > 0 THEN points ELSE 0 END) AS credits, SUM(points) AS net, COUNT(*) AS lines')
            ->groupBy('source')->get()->keyBy('source');
        $net = fn (string $source) => (int) ($bySource[$source]->net ?? 0);

        $members = Customer::whereNotNull('loyalty_enrolled_at')->when($branchId, fn ($q) => $q->where('branch_id', $branchId));
        $outstanding = (int) (clone $members)->sum('loyalty_points');

        // Members close to their next milestone: within a fifth of it.
        $milestones = $settings->milestones();
        $approaching = collect();
        if ($milestones) {
            (clone $members)->where('loyalty_points', '<', max($milestones))->where('loyalty_points', '>', 0)
                ->orderByDesc('loyalty_points')->limit(2000)->get(['id', 'name', 'phone', 'email', 'loyalty_points'])
                ->each(function ($c) use ($milestones, &$approaching) {
                    $next = collect($milestones)->first(fn ($m) => $m > $c->loyalty_points);
                    if ($next !== null && $next - $c->loyalty_points <= max(10, (int) ceil($next * 0.2))) {
                        $approaching->push(['id' => $c->id, 'name' => $c->name, 'phone' => $c->phone, 'email' => $c->email,
                            'balance' => (int) $c->loyalty_points, 'next_milestone' => $next, 'points_needed' => $next - $c->loyalty_points]);
                    }
                });
        }

        $earnedBy = $period()->where('source', LoyaltyTransaction::SOURCE_SALE)
            ->selectRaw('customer_id, SUM(points) AS points, COUNT(*) AS purchases, SUM(amount) AS spend')
            ->groupBy('customer_id')->orderByDesc('points')->limit(10)->get();
        $names = Customer::whereIn('id', $earnedBy->pluck('customer_id'))->get(['id', 'name', 'phone', 'loyalty_points'])->keyBy('id');

        $shopDay = \App\Support\ShopTime::dateSql('created_at');
        $daily = $period()->selectRaw("{$shopDay} AS day,
                SUM(CASE WHEN points > 0 AND source IN ('sale','welcome','birthday','manual') THEN points ELSE 0 END) AS issued,
                SUM(CASE WHEN source = 'redemption' THEN -points ELSE 0 END) AS redeemed")
            ->groupByRaw($shopDay)->orderBy('day')->get()
            ->map(fn ($r) => ['date' => (string) $r->day, 'issued' => (int) $r->issued, 'redeemed' => (int) $r->redeemed]);

        $emails = LoyaltyNotification::whereBetween('created_at', [$from, $to])
            ->when($branchId, fn ($q) => $q->whereHas('customer', fn ($c) => $c->where('branch_id', $branchId)))
            ->selectRaw('status, COUNT(*) AS n')->groupBy('status')->pluck('n', 'status');

        return $this->success([
            'from' => $from->toDateString(),
            'to' => $to->toDateString(),
            'settings' => $settings->toArray(),
            'summary' => [
                'members'            => (clone $members)->count(),
                'new_members'        => (clone $members)->whereBetween('loyalty_enrolled_at', [$from, $to])->count(),
                'active_members'     => $period()->distinct()->count('customer_id'),
                'points_issued'      => (int) ($bySource['sale']->credits ?? 0) + $net('welcome') + $net('birthday') + (int) ($bySource['manual']->credits ?? 0),
                'points_reversed'    => -$net('sale_reversal'),
                'points_redeemed'    => -$net('redemption') - $net('redemption_return'),
                'points_expired'     => -$net('expiry'),
                'redeemed_value'     => (float) $period()->where('source', 'redemption')->sum('amount') - (float) $period()->where('source', 'redemption_return')->sum('amount'),
                'outstanding_points' => $outstanding,
                'liability_value'    => $calc->value($outstanding),
            ],
            'approaching_milestones' => $approaching->sortBy('points_needed')->take(20)->values(),
            'top_customers' => $earnedBy->map(fn ($r) => [
                'id' => (int) $r->customer_id, 'name' => $names[$r->customer_id]->name ?? '—', 'phone' => $names[$r->customer_id]->phone ?? null,
                'points_earned' => (int) $r->points, 'purchases' => (int) $r->purchases, 'spend' => (float) $r->spend,
                'balance' => (int) ($names[$r->customer_id]->loyalty_points ?? 0),
            ])->values(),
            'top_balances' => (clone $members)->where('loyalty_points', '>', 0)->orderByDesc('loyalty_points')->limit(10)
                ->get(['id', 'name', 'phone', 'loyalty_points']),
            'daily' => $daily,
            'emails' => $emails,
        ]);
    }

    /** GET /loyalty/activity — the ledger, newest first, for the dashboard's table and its export. */
    public function activity(Request $request): JsonResponse
    {
        $this->mustAny($request, ['view_loyalty']);
        [$branchId, $from, $to] = $this->period($request);
        $search = trim((string) $request->search);

        $query = LoyaltyTransaction::with('customer:id,name,phone', 'user:id,name', 'branch:id,name')
            ->when($branchId, fn ($q) => $q->where('branch_id', $branchId))
            ->whereBetween('created_at', [$from, $to])
            ->when($request->source, fn ($q) => $q->where('source', $request->source))
            ->when($search !== '', fn ($q) => $q->where(fn ($w) => $w
                ->whereRaw('LOWER(reference) LIKE ?', ['%' . mb_strtolower($search) . '%'])
                ->orWhereHas('customer', fn ($c) => $c->whereRaw('LOWER(name) LIKE ?', ['%' . mb_strtolower($search) . '%'])
                    ->orWhereRaw('LOWER(phone) LIKE ?', ['%' . mb_strtolower($search) . '%']))))
            ->orderByDesc('id');

        return $this->paginated($query->paginate(min(5000, (int) ($request->per_page ?? 25))));
    }

    /** GET /loyalty/notifications?status=&channel= — the messages (WhatsApp and email), with what became of each. */
    public function notifications(Request $request): JsonResponse
    {
        $this->mustAny($request, ['view_loyalty']);
        [$branchId, $from, $to] = $this->period($request);

        return $this->paginated(LoyaltyNotification::with('customer:id,name')
            ->when($branchId, fn ($q) => $q->whereHas('customer', fn ($c) => $c->where('branch_id', $branchId)))
            ->whereBetween('created_at', [$from, $to])
            ->when($request->status, fn ($q) => $q->where('status', $request->status))
            ->when($request->channel, fn ($q) => $q->where('channel', $request->channel))
            ->orderByDesc('id')
            ->paginate(min(200, (int) ($request->per_page ?? 25))));
    }

    /** POST /loyalty/notifications/{notification}/retry — send a failed email again now. */
    public function retry(Request $request, LoyaltyNotification $notification): JsonResponse
    {
        $this->mustAny($request, ['view_loyalty']);
        if ($notification->status !== LoyaltyNotification::STATUS_FAILED) {
            return $this->error('Only a message that failed can be sent again.', 422);
        }
        $sent = $this->loyalty->notifier()->send($notification->load('customer'));

        return $sent
            ? $this->success($notification->fresh(), $notification->channel === LoyaltyNotification::CHANNEL_WHATSAPP ? 'WhatsApp message sent' : 'Email sent')
            : $this->error('It failed again: ' . $notification->fresh()->reason, 422);
    }

    // ── Helpers ──────────────────────────────────────────────────────────

    /** @return array{0: ?int, 1: Carbon, 2: Carbon} branch, start of the first day, end of the last */
    private function period(Request $request): array
    {
        $tz = in_array($request->query('tz'), \DateTimeZone::listIdentifiers(), true) ? $request->query('tz') : config('app.timezone');
        $from = $request->date_from ? Carbon::parse($request->date_from, $tz) : now($tz)->subDays(29);
        $to = $request->date_to ? Carbon::parse($request->date_to, $tz) : now($tz);

        return [$this->effectiveBranchId($request), $from->startOfDay()->utc(), $to->endOfDay()->utc()];
    }

    /** Ringing up sales or managing customers: the till's loyalty actions. */
    private function mustServeCustomers(Request $request): void
    {
        $this->mustAny($request, ['create_sales', 'manage_customers']);
    }

    private function mustAny(Request $request, array $permissions): void
    {
        $user = $request->user();
        if (! $user->hasRole('admin') && ! collect($permissions)->contains(fn ($p) => $user->can($p))) {
            abort(403, 'You do not have permission to do this.');
        }
    }

    /** A customer of another branch is out of reach for anyone but an admin. */
    private function mustReach(Request $request, Customer $customer): void
    {
        $user = $request->user();
        if (! $user->hasRole('admin') && $user->branch_id && $customer->branch_id && (int) $customer->branch_id !== (int) $user->branch_id) {
            abort(403, 'This customer belongs to another branch.');
        }
    }

    private function findExisting(?int $branchId, ?string $phone, ?string $email): ?Customer
    {
        $digits = preg_replace('/\D+/', '', (string) $phone);
        $candidates = Customer::query()
            ->when($branchId, fn ($q) => $q->where('branch_id', $branchId))
            ->where(function ($q) use ($digits, $email) {
                if ($email) {
                    $q->orWhereRaw('LOWER(email) = ?', [mb_strtolower(trim($email))]);
                }
                if (strlen($digits) >= 6) {
                    // Ending in the same two digits narrows it down; samePhone() decides.
                    $q->orWhere('phone', 'like', '%' . substr($digits, -2));
                }
            })
            ->limit(5000)->get(['id', 'name', 'phone', 'email', 'loyalty_points', 'loyalty_enrolled_at']);

        return $candidates->first(fn ($c) => $email && mb_strtolower((string) $c->email) === mb_strtolower(trim($email)))
            ?? $candidates->first(fn ($c) => $this->samePhone($c->phone, $phone));
    }

    /** Two phone numbers are the same when their last 9 digits match (so 077…, +26377… and 26377… agree). */
    private function samePhone(?string $a, ?string $b): bool
    {
        $a = preg_replace('/\D+/', '', (string) $a);
        $b = preg_replace('/\D+/', '', (string) $b);
        if (strlen($a) < 6 || strlen($b) < 6) {
            return false;
        }
        $n = min(9, strlen($a), strlen($b));

        return substr($a, -$n) === substr($b, -$n);
    }
}
