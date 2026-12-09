<?php

namespace App\Support;

use App\Models\Product;
use App\Models\Sale;
use App\Models\Setting;
use Illuminate\Support\Facades\DB;

/**
 * "Scan to rate us": a QR code at the bottom of each receipt (Settings >
 * Customer Feedback) opens the shop's rating page (/rate on the site), where
 * the customer gives stars, picks what stood out, rates the shop's best
 * products and leaves a comment.
 *
 * The receipt's link carries its sale reference and a short code made from
 * it with the app key ({@see token()}), so a rating is tied to the receipt it
 * came from — once per receipt — and nobody can rate receipts by guessing
 * references (they're time-based).
 */
final class Feedback
{
    public const DEFAULT_HEADING = 'How was your shopping experience?';
    public const DEFAULT_CTA = 'Scan to rate us.';
    public const DEFAULT_ACCENT = '#dc2626';

    /** What the customer can say stood out (or should be better). */
    public const TAGS = ['Quality', 'Value for money', 'Friendly staff', 'Quick service', 'Clean shop'];

    /** The most products the page shows. */
    public const MAX_PRODUCTS = 8;

    /** The most photos of the shop the page shows (Settings > Customer Feedback). */
    public const MAX_PHOTOS = 6;

    /** Switched on in Settings > Customer Feedback, on a site that has it (Core — see Edition). */
    public static function enabled(): bool
    {
        return filter_var(Setting::get('feedback_enabled', false), FILTER_VALIDATE_BOOLEAN) && Edition::allows('feedback');
    }

    /** The receipt's code: the link to rate it carries this beside its reference. */
    public static function token(string $reference): string
    {
        return substr(hash_hmac('sha256', "feedback|{$reference}", (string) config('app.key')), 0, 10);
    }

    /** The sale a rating link names, when its code is right. */
    public static function saleFor(?string $reference, ?string $token): ?Sale
    {
        if (! $reference || ! $token || ! hash_equals(self::token($reference), $token)) {
            return null;
        }

        return Sale::where('reference', $reference)->first();
    }

    /** Products picked in Settings, in their order; none means the best sellers. */
    public static function chosenProductIds(): array
    {
        $ids = json_decode((string) Setting::get('feedback_products', '[]'), true);

        return is_array($ids) ? array_values(array_filter(array_map('intval', $ids))) : [];
    }

    /**
     * The products on the rating page: those picked in Settings, or else the
     * branch's best sellers of the last 60 days, those with a picture first
     * (or, in a shop with no sales yet, the newest with a picture).
     *
     * @return list<array{id:int,name:string,image:?string,price:float,per_kg:bool,category:?string}>
     */
    public static function products(?int $branchId): array
    {
        $shown = fn () => Product::query()
            ->where('is_active', true)
            ->when($branchId, fn ($q) => $q->where(fn ($q) => $q->where('branch_id', $branchId)->orWhereNull('branch_id')));
        $withPicture = fn () => $shown()->whereNotNull('image')->where('image', '!=', '');

        $chosen = self::chosenProductIds();
        if ($chosen) {
            $ids = $shown()->whereIn('id', $chosen)->pluck('id')->all();
            $ids = array_values(array_filter($chosen, fn ($id) => in_array($id, $ids, true)));
        } else {
            $best = DB::table('sale_items')
                ->join('sales', 'sales.id', '=', 'sale_items.sale_id')
                ->whereIn('sales.status', Sale::REVENUE_STATUSES)
                ->where('sales.created_at', '>=', now()->subDays(60))
                ->when($branchId, fn ($q) => $q->where('sales.branch_id', $branchId))
                ->groupBy('sale_items.product_id')
                ->orderByRaw('COUNT(*) DESC')
                ->limit(60)
                ->pluck('sale_items.product_id')
                ->map(fn ($id) => (int) $id)
                ->all();
            // Only the ids: each picture is stored inline and can be large.
            $shownIds = $shown()->whereIn('id', $best)->pluck('id')->map(fn ($id) => (int) $id)->all();
            $pictured = $withPicture()->whereIn('id', $best)->pluck('id')->map(fn ($id) => (int) $id)->all();
            // Those with a picture first; the rest still get rated (they show without one).
            $ids = [
                ...array_filter($best, fn ($id) => in_array($id, $pictured, true)),
                ...array_filter($best, fn ($id) => in_array($id, $shownIds, true) && ! in_array($id, $pictured, true)),
            ];
            if (! $ids) {
                $ids = $withPicture()->latest('id')->limit(self::MAX_PRODUCTS)->pluck('id')->map(fn ($id) => (int) $id)->all();
            }
        }
        $ids = array_slice($ids, 0, self::MAX_PRODUCTS);
        if (! $ids) {
            return [];
        }

        $products = Product::with('category:id,name')->whereIn('id', $ids)->get()->keyBy('id');

        return array_values(array_filter(array_map(function (int $id) use ($products) {
            $p = $products->get($id);
            return $p ? [
                'id' => $p->id,
                'name' => $p->name,
                'image' => $p->image ?: null,
                'price' => round((float) $p->selling_price, 2),
                'per_kg' => (bool) $p->sold_by_weight,
                'category' => $p->category?->name,
            ] : null;
        }, $ids)));
    }

    /**
     * Settings > Customer Feedback as they'll be saved, or why they can't be:
     * the colour a hex code, the products a list of ids, the texts short.
     *
     * @return array{0: array<string, mixed>, 1: ?string}
     */
    public static function normalize(array $changes): array
    {
        if (array_key_exists('feedback_enabled', $changes)) {
            $changes['feedback_enabled'] = filter_var($changes['feedback_enabled'], FILTER_VALIDATE_BOOLEAN) ? 'true' : 'false';
        }
        if (array_key_exists('feedback_accent', $changes)) {
            $accent = trim((string) $changes['feedback_accent']);
            if ($accent !== '' && ! preg_match('/^#[0-9a-fA-F]{6}$/', $accent)) {
                return [$changes, 'The page colour must be a colour code like #dc2626.'];
            }
            $changes['feedback_accent'] = strtolower($accent);
        }
        // The online site's address, for a till on a local server (its own address is no use to a customer's phone).
        if (array_key_exists('feedback_site', $changes)) {
            $site = rtrim(trim((string) $changes['feedback_site']), '/');
            if ($site !== '' && (! preg_match('#^https?://[^\s/?\#]+$#i', $site) || strlen($site) > 100)) {
                return [$changes, 'The page address must be a web address like https://yourshop.mycorre.com.'];
            }
            $changes['feedback_site'] = $site;
        }
        foreach (['feedback_heading' => 60, 'feedback_cta' => 30, 'feedback_intro' => 200] as $key => $max) {
            if (array_key_exists($key, $changes)) {
                $text = trim((string) $changes[$key]);
                if (mb_strlen($text) > $max) {
                    return [$changes, "Keep that text to {$max} characters or fewer."];
                }
                $changes[$key] = $text;
            }
        }
        if (array_key_exists('feedback_products', $changes)) {
            $ids = is_array($changes['feedback_products']) ? $changes['feedback_products'] : json_decode((string) $changes['feedback_products'], true);
            if (! is_array($ids) && trim((string) $changes['feedback_products']) !== '') {
                return [$changes, 'The products to show could not be read.'];
            }
            $ids = array_values(array_unique(array_filter(array_map('intval', $ids ?? []))));
            if (count($ids) > self::MAX_PRODUCTS) {
                return [$changes, 'Pick up to ' . self::MAX_PRODUCTS . ' products.'];
            }
            $changes['feedback_products'] = json_encode($ids);
        }

        return [$changes, null];
    }
}
