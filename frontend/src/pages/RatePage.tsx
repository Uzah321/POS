import { useEffect, useState, type CSSProperties, type ReactNode } from 'react';
import { useParams } from 'react-router-dom';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Check, Loader2, MapPin, Phone, Share2, Star } from 'lucide-react';
import toast from 'react-hot-toast';
import { feedbackApi, type FeedbackPage, type FeedbackProduct } from '../api';

/**
 * "Scan to rate us" — the page the QR code at the bottom of a receipt opens,
 * on the customer's own phone (/rate, or /rate/<receipt>/<code>). Stars for
 * the visit, what stood out, stars for the shop's best products, a comment.
 * No sign-in. The shop sets it up in Settings > Customer Feedback and reads
 * it in Reports > Customer Feedback.
 */

const LABELS = ['', 'Poor', 'Fair', 'Good', 'Very good', 'Excellent!'];

function rgb(hex: string): [number, number, number] {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  const n = m ? parseInt(m[1], 16) : 0xdc2626;
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
const rgba = (hex: string, alpha: number) => `rgba(${rgb(hex).join(', ')}, ${alpha})`;
const darker = (hex: string, by = 0.38) => `rgb(${rgb(hex).map((c) => Math.round(c * (1 - by))).join(', ')})`;
/** Dark text on a light page colour, white on the rest. */
const textOn = (hex: string) => {
  const [r, g, b] = rgb(hex);
  return 0.299 * r + 0.587 * g + 0.114 * b > 170 ? '#1c1917' : '#ffffff';
};

function visitDay(date: string): string {
  const at = new Date(`${date}T12:00:00`);
  return Number.isNaN(at.getTime()) ? date : at.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'long' });
}

function Stars({ value, onChange, size, label, small }: { value: number; onChange: (n: number) => void; size: number; label: string; small?: boolean }) {
  const [hover, setHover] = useState(0);
  const shown = hover || value;
  return (
    <div role="radiogroup" aria-label={label} className={`flex ${small ? '-ml-1 justify-start' : 'justify-center'}`} onMouseLeave={() => setHover(0)}>
      {[1, 2, 3, 4, 5].map((n) => (
        <button
          key={n}
          type="button"
          role="radio"
          aria-checked={value === n}
          aria-label={`${n} star${n > 1 ? 's' : ''}`}
          onClick={() => onChange(n)}
          onMouseEnter={() => setHover(n)}
          className={`${small ? 'p-0.5' : 'p-1'} transition-transform duration-150 hover:scale-110 active:scale-90 touch-manipulation`}
        >
          <Star
            size={size}
            strokeWidth={1.6}
            className={n <= shown ? 'text-amber-400 fill-amber-400' : small ? 'text-stone-300' : 'text-stone-300 fill-stone-100'}
          />
        </button>
      ))}
    </div>
  );
}

/**
 * The band across the top: the shop's photos, one after another, under a
 * shade that runs into the page colour — or, with no photos, the page colour.
 */
function Hero({ page, children, tall }: { page: FeedbackPage; children: ReactNode; tall?: boolean }) {
  const photos = page.photos;
  const [shown, setShown] = useState(0);
  useEffect(() => {
    if (photos.length < 2) return;
    const timer = setInterval(() => setShown((i) => (i + 1) % photos.length), 5000);
    return () => clearInterval(timer);
  }, [photos.length]);
  const size = tall ? 'pt-14 pb-24' : photos.length ? 'pt-12 pb-24' : 'pt-9 pb-20';

  if (photos.length) {
    const [r, g, b] = rgb(page.accent).map((c) => Math.round(c * 0.55));
    return (
      <header className={`relative overflow-hidden px-6 text-center text-white ${size}`}>
        {photos.map((src, i) => (
          <img
            key={src}
            src={src}
            alt=""
            aria-hidden
            className="absolute inset-0 h-full w-full object-cover"
            style={{ opacity: i === shown ? 1 : 0, transform: i === shown ? 'scale(1.08)' : 'scale(1)', transition: 'opacity 1.2s ease, transform 6s ease-out' }}
          />
        ))}
        <div className="absolute inset-0" style={{ background: `linear-gradient(180deg, rgba(0,0,0,0.28) 0%, rgba(0,0,0,0.5) 55%, rgba(${r}, ${g}, ${b}, 0.94) 100%)` }} />
        <div className="relative [text-shadow:0_1px_10px_rgba(0,0,0,0.45)]">{children}</div>
      </header>
    );
  }

  const style: CSSProperties = {
    background: `linear-gradient(150deg, ${page.accent} 0%, ${darker(page.accent)} 100%)`,
    color: textOn(page.accent),
  };
  return (
    <header style={style} className={`relative overflow-hidden px-6 text-center ${size}`}>
      <Star aria-hidden size={180} strokeWidth={1} className="absolute -right-10 -top-8 rotate-12 opacity-10" />
      <Star aria-hidden size={110} strokeWidth={1} className="absolute -left-8 bottom-2 -rotate-12 opacity-10" />
      <div className="relative">{children}</div>
    </header>
  );
}

/** The shop's photos to swipe through. */
function PhotoStrip({ photos }: { photos: string[] }) {
  return (
    <Card className="px-0 pb-4">
      <h2 className="px-5 text-lg font-black text-stone-900">Fresh from our counter</h2>
      <div className="mt-3 flex snap-x snap-mandatory gap-3 overflow-x-auto px-5 pb-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        {photos.map((src) => (
          <img key={src} src={src} alt="" loading="lazy" className="aspect-[3/2] w-[82%] flex-none snap-center bg-stone-100 object-cover" />
        ))}
      </div>
    </Card>
  );
}

function Logo({ page }: { page: FeedbackPage }) {
  const { logo, name } = page.business;
  return logo ? (
    <img src={logo} alt={name} className="mx-auto h-20 w-20 bg-white object-contain p-1.5 shadow-lg shadow-black/20" />
  ) : (
    <div className="mx-auto flex h-16 w-16 items-center justify-center bg-white/20 text-3xl font-black">{name.trim().charAt(0).toUpperCase()}</div>
  );
}

function Card({ children, className = '' }: { children: ReactNode; className?: string }) {
  return <section className={`bg-white p-5 shadow-xl shadow-stone-900/5 ${className}`}>{children}</section>;
}

function PoweredBy() {
  return <p className="py-8 text-center text-[11px] tracking-wide text-stone-400">Powered by Core POS</p>;
}

function ProductCard({ product, symbol, accent, stars, onRate }: { product: FeedbackProduct; symbol: string; accent: string; stars: number; onRate: (n: number) => void }) {
  return (
    <article className="flex flex-col overflow-hidden bg-stone-50">
      <div className="flex aspect-[4/3] items-center justify-center overflow-hidden bg-white">
        {product.image ? (
          <img src={product.image} alt={product.name} loading="lazy" className="h-full w-full object-contain p-1" />
        ) : (
          <span className="text-4xl font-black" style={{ color: rgba(accent, 0.35) }}>{product.name.trim().charAt(0).toUpperCase()}</span>
        )}
      </div>
      <div className="flex flex-1 flex-col p-2.5">
        <p className="line-clamp-2 text-sm font-bold leading-snug text-stone-900">{product.name}</p>
        <p className="mt-0.5 text-sm font-black" style={{ color: accent }}>
          {symbol}{product.price.toFixed(2)}
          {product.per_kg && <span className="text-xs font-semibold text-stone-500">/kg</span>}
        </p>
        <div className="mt-auto pt-1.5">
          <Stars value={stars} onChange={onRate} size={18} label={`Rate ${product.name}`} small />
        </div>
      </div>
    </article>
  );
}

type Done = { kind: 'thanks' | 'already'; name?: string; rating?: number };

export default function RatePage() {
  const { ref, token } = useParams();
  const query = useQuery({
    queryKey: ['feedback-page', ref ?? '', token ?? ''],
    queryFn: () => feedbackApi.page({ ref, t: token }).then((r) => r.data.data as FeedbackPage),
    retry: 1,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  });
  const page = query.data;

  const [rating, setRating] = useState(0);
  const [tags, setTags] = useState<string[]>([]);
  const [productStars, setProductStars] = useState<Record<number, number>>({});
  const [comment, setComment] = useState('');
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [done, setDone] = useState<Done | null>(null);

  // The tab's title and the phone's bar colour follow the shop.
  useEffect(() => {
    if (!page) return;
    document.title = `Rate ${page.business.name}`;
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', page.accent);
  }, [page]);

  const send = useMutation({
    mutationFn: () => feedbackApi.submit({
      ref, t: token, rating, tags,
      comment: comment.trim() || undefined,
      name: name.trim() || undefined,
      phone: phone.trim() || undefined,
      products: Object.entries(productStars).filter(([, n]) => n > 0).map(([id, n]) => ({ id: Number(id), rating: n })),
    }),
    onSuccess: () => {
      setDone({ kind: 'thanks', name: name.trim().split(/\s+/)[0] || undefined, rating });
      window.scrollTo({ top: 0 });
    },
    onError: (err: unknown) => {
      const response = (err as { response?: { status?: number; data?: { message?: string } } })?.response;
      if (response?.status === 409) {
        setDone({ kind: 'already' });
        window.scrollTo({ top: 0 });
        return;
      }
      toast.error(response?.data?.message ?? "Couldn't send it. Check your connection and try again.");
    },
  });

  if (query.isPending) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-stone-50">
        <Loader2 size={30} className="animate-spin text-stone-400" />
      </div>
    );
  }

  if (!page) {
    const closed = (query.error as { response?: { status?: number } } | null)?.response?.status === 404;
    return (
      <div className="flex min-h-screen flex-col items-center justify-center bg-stone-50 px-6 text-center">
        <Star size={40} className="text-stone-300" />
        <h1 className="mt-4 text-xl font-black text-stone-900">{closed ? "Ratings aren't open right now" : "We couldn't open this page"}</h1>
        <p className="mt-2 max-w-xs text-sm text-stone-500">
          {closed ? 'Thank you for wanting to tell us how we did. Please try again another time.' : 'Check your internet connection and try again.'}
        </p>
        {!closed && (
          <button type="button" onClick={() => query.refetch()} className="mt-6 bg-stone-900 px-6 py-3 text-sm font-bold text-white">
            Try again
          </button>
        )}
      </div>
    );
  }

  const { business, accent } = page;
  const onAccent = textOn(accent);
  const finished = done ?? (page.receipt?.rated ? { kind: 'already' as const } : null);

  if (finished) {
    const share = async () => {
      const url = `${window.location.origin}/rate`;
      try {
        if (navigator.share) await navigator.share({ title: business.name, text: `I just rated ${business.name}`, url });
        else {
          await navigator.clipboard.writeText(url);
          toast.success('Link copied');
        }
      } catch { /* closed the share sheet */ }
    };
    return (
      <div className="min-h-screen bg-stone-100">
        <Hero page={page} tall>
          <div className="mx-auto flex h-20 w-20 items-center justify-center bg-white shadow-lg shadow-black/20">
            <Check size={46} strokeWidth={3} style={{ color: accent }} />
          </div>
          <h1 className="mt-6 text-3xl font-black leading-tight">
            {finished.kind === 'already' ? 'Already rated' : `Thank you${finished.name ? `, ${finished.name}` : ''}!`}
          </h1>
          <p className="mx-auto mt-2 max-w-xs text-[15px] opacity-90">
            {finished.kind === 'already'
              ? 'This receipt has already been rated. Thank you for your feedback!'
              : `Your feedback helps ${business.name} serve you better.`}
          </p>
        </Hero>
        <main className="relative mx-auto -mt-12 max-w-lg space-y-4 px-4">
          {finished.kind === 'thanks' && (finished.rating ?? 0) >= 4 && (
            <Card className="text-center">
              <div className="flex justify-center gap-1">
                {[1, 2, 3, 4, 5].map((n) => <Star key={n} size={22} className={n <= (finished.rating ?? 0) ? 'text-amber-400 fill-amber-400' : 'text-stone-200'} />)}
              </div>
              <p className="mt-3 font-bold text-stone-900">Enjoyed your visit?</p>
              <p className="mt-1 text-sm text-stone-500">Tell a friend about {business.name}.</p>
              <button type="button" onClick={share} className="mt-4 inline-flex items-center gap-2 px-6 py-3 text-sm font-black" style={{ backgroundColor: accent, color: onAccent }}>
                <Share2 size={16} /> Share
              </button>
            </Card>
          )}
          {(business.address || business.phone) && (
            <Card>
              <p className="text-xs font-bold uppercase tracking-[0.18em] text-stone-400">Visit us again</p>
              <p className="mt-2 text-lg font-black text-stone-900">{business.name}</p>
              {business.branch && <p className="text-sm text-stone-500">{business.branch}</p>}
              {business.address && (
                <p className="mt-3 flex gap-2.5 text-sm text-stone-700">
                  <MapPin size={17} className="mt-0.5 flex-shrink-0" style={{ color: accent }} /> {business.address}
                </p>
              )}
              {business.phone && (
                <a href={`tel:${business.phone.replace(/[^\d+]/g, '')}`} className="mt-2 flex gap-2.5 text-sm font-semibold text-stone-900">
                  <Phone size={17} className="mt-0.5 flex-shrink-0" style={{ color: accent }} /> {business.phone}
                </a>
              )}
            </Card>
          )}
        </main>
        <PoweredBy />
      </div>
    );
  }

  const toggleTag = (tag: string) => setTags((t) => (t.includes(tag) ? t.filter((x) => x !== tag) : [...t, tag]));
  const rateProduct = (id: number, n: number) => setProductStars((s) => ({ ...s, [id]: s[id] === n ? 0 : n }));
  const visit = page.receipt ? visitDay(page.receipt.date) : null;
  // Products with a picture as cards; the rest (a shop that hasn't added pictures) as a list.
  const pictured = page.products.filter((p) => p.image);
  const plain = page.products.filter((p) => !p.image);
  const input = 'w-full bg-stone-50 px-4 py-3 text-base text-stone-900 placeholder:text-stone-400 focus:outline-none';

  return (
    <div className="min-h-screen bg-stone-100 pb-28">
      <Hero page={page}>
        <Logo page={page} />
        <p className="mt-5 text-[11px] font-bold uppercase tracking-[0.22em] opacity-80">We'd love your feedback</p>
        <h1 className="mt-1 text-[26px] font-black leading-tight">{business.name}</h1>
        {(business.branch || visit) && (
          <p className="mt-1 text-sm opacity-90">{[business.branch, visit && `Your visit on ${visit}`].filter(Boolean).join(' · ')}</p>
        )}
      </Hero>

      <main className="relative mx-auto -mt-12 max-w-lg space-y-4 px-4">
        <Card className="px-5 py-7 text-center">
          <h2 className="text-xl font-black leading-snug text-stone-900">{page.heading}</h2>
          {page.intro && <p className="mx-auto mt-2 max-w-sm text-sm text-stone-500">{page.intro}</p>}
          <div className="mt-5">
            <Stars value={rating} onChange={setRating} size={44} label="Your rating" />
          </div>
          <p className="mt-2 h-6 text-base font-black" style={{ color: accent }}>
            {LABELS[rating] || <span className="text-sm font-medium text-stone-400">Tap a star to rate your visit</span>}
          </p>

          {rating > 0 && (
            <div className="mt-5 border-t border-stone-100 pt-5">
              <p className="text-sm font-bold text-stone-700">{rating >= 4 ? 'What did you like?' : 'What could we do better?'}</p>
              <div className="mt-3 flex flex-wrap justify-center gap-2">
                {page.tags.map((tag) => {
                  const on = tags.includes(tag);
                  return (
                    <button
                      key={tag}
                      type="button"
                      aria-pressed={on}
                      onClick={() => toggleTag(tag)}
                      className="px-3.5 py-2 text-sm font-semibold transition-colors touch-manipulation"
                      style={on ? { backgroundColor: accent, color: onAccent } : { backgroundColor: '#f5f5f4', color: '#44403c' }}
                    >
                      {on && <Check size={14} strokeWidth={3} className="-mt-0.5 mr-1 inline" />}
                      {tag}
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </Card>

        {page.photos.length > 1 && <PhotoStrip photos={page.photos} />}

        {page.products.length > 0 && (
          <Card>
            <h2 className="text-lg font-black text-stone-900">Our best sellers</h2>
            <p className="mt-0.5 text-xs text-stone-500">Tried any of these? Tap the stars to rate them.</p>
            {pictured.length > 0 && (
              <div className="mt-4 grid grid-cols-2 gap-3">
                {pictured.map((p) => (
                  <ProductCard
                    key={p.id}
                    product={p}
                    symbol={page.currency_symbol}
                    accent={accent}
                    stars={productStars[p.id] ?? 0}
                    onRate={(n) => rateProduct(p.id, n)}
                  />
                ))}
              </div>
            )}
            {plain.length > 0 && (
              <ul className="mt-3 divide-y divide-stone-100">
                {plain.map((p) => (
                  <li key={p.id} className="flex items-center gap-3 py-3">
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-bold text-stone-900">{p.name}</p>
                      <p className="text-sm font-black" style={{ color: accent }}>
                        {page.currency_symbol}{p.price.toFixed(2)}
                        {p.per_kg && <span className="text-xs font-semibold text-stone-500">/kg</span>}
                      </p>
                    </div>
                    <div className="flex-shrink-0">
                      <Stars value={productStars[p.id] ?? 0} onChange={(n) => rateProduct(p.id, n)} size={21} label={`Rate ${p.name}`} small />
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        )}

        <Card>
          <h2 className="text-lg font-black text-stone-900">Anything else?</h2>
          <textarea
            value={comment}
            onChange={(e) => setComment(e.target.value)}
            rows={4}
            maxLength={1000}
            placeholder="Tell us what you loved, or what we can do better…"
            className={`${input} mt-3 resize-none`}
          />
          <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
            <input value={name} onChange={(e) => setName(e.target.value)} maxLength={80} autoComplete="given-name" placeholder="Your name" aria-label="Your name" className={input} />
            <input value={phone} onChange={(e) => setPhone(e.target.value)} maxLength={30} type="tel" inputMode="tel" autoComplete="tel" placeholder="Phone number" aria-label="Phone number" className={input} />
          </div>
          <p className="mt-2 text-xs text-stone-500">Both optional. Leave your number if you'd like us to get back to you.</p>
        </Card>
      </main>
      <PoweredBy />

      <div className="fixed inset-x-0 bottom-0 z-20 bg-white/95 px-4 pt-3 shadow-[0_-8px_24px_rgba(0,0,0,0.08)] backdrop-blur" style={{ paddingBottom: 'max(0.75rem, env(safe-area-inset-bottom))' }}>
        <div className="mx-auto max-w-lg">
          <button
            type="button"
            disabled={!rating || send.isPending}
            onClick={() => send.mutate()}
            className="flex h-14 w-full items-center justify-center gap-2 text-base font-black tracking-wide transition-opacity disabled:opacity-40 touch-manipulation"
            style={{ backgroundColor: accent, color: onAccent }}
          >
            {send.isPending && <Loader2 size={18} className="animate-spin" />}
            {rating ? 'Send my feedback' : 'Tap a star to start'}
          </button>
        </div>
      </div>
    </div>
  );
}
