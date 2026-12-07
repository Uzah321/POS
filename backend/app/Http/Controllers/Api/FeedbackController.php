<?php

namespace App\Http\Controllers\Api;

use App\Models\CustomerFeedback;
use App\Models\Product;
use App\Models\Setting;
use App\Support\Feedback;
use App\Support\ShopTime;
use Illuminate\Database\UniqueConstraintViolationException;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Validation\Rule;

/**
 * The "Scan to rate us" page (public) and what customers said on it
 * (Reports > Customer Feedback). See App\Support\Feedback.
 */
class FeedbackController extends BaseApiController
{
    private const CLOSED = 'Ratings are not open at the moment.';
    private const ALREADY_RATED = 'This receipt has already been rated. Thank you!';

    /** GET /feedback/page?ref=&t= — public: what the rating page shows. */
    public function page(Request $request): JsonResponse
    {
        if (! Feedback::enabled()) {
            return $this->error(self::CLOSED, 404);
        }
        $sale = Feedback::saleFor($request->query('ref'), $request->query('t'));
        $branch = $sale?->branch;
        $s = Setting::whereIn('key', [
            'company_name', 'company_logo', 'company_address', 'company_phone', 'currency_symbol',
            'feedback_heading', 'feedback_intro', 'feedback_accent',
        ])->pluck('value', 'key');
        $text = fn (string $key) => trim((string) ($s[$key] ?? '')) ?: null;
        $logo = $text('company_logo');

        return $this->success([
            'business' => [
                'name' => $text('company_name') ?? config('app.name'),
                'logo' => $logo && str_starts_with($logo, 'data:image/') ? $logo : null,
                'branch' => $branch?->name,
                'address' => $text('company_address') ?? ($branch?->address ?: null),
                'phone' => $text('company_phone') ?? ($branch?->phone ?: null),
            ],
            'heading' => $text('feedback_heading') ?? Feedback::DEFAULT_HEADING,
            'intro' => $text('feedback_intro'),
            'accent' => $text('feedback_accent') ?? Feedback::DEFAULT_ACCENT,
            'tags' => Feedback::TAGS,
            'currency_symbol' => $text('currency_symbol') ?? '$',
            'products' => Feedback::products($sale?->branch_id),
            'receipt' => $sale ? [
                'date' => ShopTime::local($sale->completed_at ?? $sale->created_at)->toDateString(),
                'rated' => CustomerFeedback::where('sale_id', $sale->id)->exists(),
            ] : null,
        ]);
    }

    /** POST /feedback — public: a customer's rating. One per receipt. */
    public function store(Request $request): JsonResponse
    {
        if (! Feedback::enabled()) {
            return $this->error(self::CLOSED, 404);
        }
        $data = $request->validate([
            'ref' => 'nullable|string|max:64',
            't' => 'nullable|string|max:20',
            'rating' => 'required|integer|between:1,5',
            'tags' => 'nullable|array|max:' . count(Feedback::TAGS),
            'tags.*' => ['string', Rule::in(Feedback::TAGS)],
            'comment' => 'nullable|string|max:1000',
            'name' => 'nullable|string|max:80',
            'phone' => 'nullable|string|max:30',
            'products' => 'nullable|array|max:' . Feedback::MAX_PRODUCTS,
            'products.*.id' => 'required|integer',
            'products.*.rating' => 'required|integer|between:1,5',
        ]);

        $sale = Feedback::saleFor($data['ref'] ?? null, $data['t'] ?? null);
        if ($sale && CustomerFeedback::where('sale_id', $sale->id)->exists()) {
            return $this->error(self::ALREADY_RATED, 409);
        }

        // Stars for products that exist, with the name they had then.
        $stars = collect($data['products'] ?? [])->mapWithKeys(fn ($p) => [(int) $p['id'] => (int) $p['rating']]);
        $productRatings = $stars->isEmpty() ? [] : Product::whereIn('id', $stars->keys())->pluck('name', 'id')
            ->map(fn ($name, $id) => ['product_id' => (int) $id, 'name' => $name, 'rating' => $stars[(int) $id]])
            ->values()->all();
        $clean = fn ($value) => ($value = trim((string) $value)) === '' ? null : $value;

        try {
            CustomerFeedback::create([
                'branch_id' => $sale?->branch_id,
                'sale_id' => $sale?->id,
                'rating' => $data['rating'],
                'tags' => array_values(array_unique($data['tags'] ?? [])) ?: null,
                'comment' => $clean($data['comment'] ?? null),
                'name' => $clean($data['name'] ?? null),
                'phone' => $clean($data['phone'] ?? null),
                'product_ratings' => $productRatings ?: null,
                'ip_hash' => hash_hmac('sha256', (string) $request->ip(), (string) config('app.key')),
            ]);
        } catch (UniqueConstraintViolationException) {
            return $this->error(self::ALREADY_RATED, 409);
        }

        return $this->success(null, 'Thank you for your feedback!', 201);
    }

    /**
     * GET /feedback?days=&rating=&page= — Reports > Customer Feedback: the
     * average, how many gave each number of stars, what stood out, each
     * product's stars, and the ratings themselves, newest first.
     */
    public function index(Request $request): JsonResponse
    {
        $data = $request->validate([
            'days' => 'nullable|integer|min:1|max:3650',
            'rating' => 'nullable|integer|between:1,5',
            'page' => 'nullable|integer|min:1',
        ]);
        $branchId = $this->effectiveBranchId($request);
        // A rating from the page without a receipt has no branch: every branch sees it.
        $scope = fn () => CustomerFeedback::query()
            ->when($data['days'] ?? null, fn ($q, $days) => $q->where('created_at', '>=', now()->subDays((int) $days)))
            ->when($branchId, fn ($q) => $q->where(fn ($q) => $q->where('branch_id', $branchId)->orWhereNull('branch_id')));

        $all = $scope()->get(['rating', 'tags', 'product_ratings']);
        $count = $all->count();
        $tags = [];
        foreach (Feedback::TAGS as $tag) {
            $with = $all->filter(fn ($f) => in_array($tag, $f->tags ?? [], true));
            $tags[] = ['tag' => $tag, 'liked' => $with->where('rating', '>=', 4)->count(), 'improve' => $with->where('rating', '<=', 3)->count()];
        }
        $products = $all->flatMap(fn ($f) => $f->product_ratings ?? [])
            ->groupBy('product_id')
            ->map(fn ($rows, $id) => [
                'product_id' => (int) $id,
                'name' => $rows->last()['name'] ?? '',
                'average' => round($rows->avg('rating'), 2),
                'count' => $rows->count(),
            ])
            ->sortByDesc('count')->values()->all();

        $page = $scope()
            ->when($data['rating'] ?? null, fn ($q, $rating) => $q->where('rating', $rating))
            ->with(['sale:id,reference,order_number,completed_at', 'branch:id,name'])
            ->latest('id')
            ->paginate(20);

        return $this->success([
            'summary' => [
                'count' => $count,
                'average' => $count ? round($all->avg('rating'), 2) : null,
                'stars' => collect([5, 4, 3, 2, 1])->map(fn ($n) => ['stars' => $n, 'count' => $all->where('rating', $n)->count()])->all(),
                'tags' => $tags,
                'products' => $products,
            ],
            'items' => $page->items(),
            'meta' => ['current_page' => $page->currentPage(), 'last_page' => $page->lastPage(), 'total' => $page->total()],
        ]);
    }

    /** DELETE /feedback/{feedback} — take away a rating (spam, a test). */
    public function destroy(CustomerFeedback $feedback): JsonResponse
    {
        $feedback->delete();

        return $this->success(null, 'Rating deleted');
    }
}
