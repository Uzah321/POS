import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronLeft, ChevronRight, Loader2, MessageSquare, Phone, Receipt, Star, Trash2 } from 'lucide-react';
import toast from 'react-hot-toast';
import { feedbackApi } from '../../api';
import { useAuthStore } from '../../stores/authStore';
import { formatShopDate, formatShopTime, parseServerTime } from '../../lib/clock';

interface FeedbackItem {
  id: number;
  rating: number;
  tags: string[] | null;
  comment: string | null;
  name: string | null;
  phone: string | null;
  product_ratings: { product_id: number; name: string; rating: number }[] | null;
  created_at: string;
  sale: { id: number; reference: string; order_number: number | null } | null;
  branch: { id: number; name: string } | null;
}

interface FeedbackData {
  summary: {
    count: number;
    average: number | null;
    stars: { stars: number; count: number }[];
    tags: { tag: string; liked: number; improve: number }[];
    products: { product_id: number; name: string; average: number; count: number }[];
  };
  items: FeedbackItem[];
  meta: { current_page: number; last_page: number; total: number };
}

const PERIODS = [
  { days: 7, label: '7 days' },
  { days: 30, label: '30 days' },
  { days: 90, label: '90 days' },
  { days: 0, label: 'All time' },
];

function StarRow({ value, size = 14 }: { value: number; size?: number }) {
  return (
    <span className="inline-flex" aria-label={`${value} out of 5 stars`}>
      {[1, 2, 3, 4, 5].map((n) => (
        <Star key={n} size={size} className={n <= Math.round(value) ? 'text-amber-400 fill-amber-400' : 'text-gray-200 fill-gray-200'} />
      ))}
    </span>
  );
}

/**
 * Reports > Customer Feedback: what customers said on the "Scan to rate us"
 * page (the QR code at the bottom of their receipt — Settings > Customer
 * Feedback).
 */
export default function FeedbackReport({ branchId }: { branchId: string }) {
  const qc = useQueryClient();
  const canDelete = useAuthStore((s) => s.hasPermission('manage_settings'));
  const [days, setDays] = useState(30);
  const [rating, setRating] = useState(0);
  const [page, setPage] = useState(1);

  const query = useQuery<FeedbackData>({
    queryKey: ['feedback', days, rating, page, branchId],
    queryFn: () => feedbackApi.list({
      days: days || undefined, rating: rating || undefined, page, branch_id: branchId || undefined,
    }).then((r) => r.data.data),
    placeholderData: (prev) => prev,
  });
  const data = query.data;

  const remove = useMutation({
    mutationFn: (id: number) => feedbackApi.remove(id),
    onSuccess: () => {
      toast.success('Rating deleted');
      qc.invalidateQueries({ queryKey: ['feedback'] });
    },
    onError: () => toast.error('Could not delete it'),
  });

  const pill = (active: boolean) => `px-3 py-1.5 text-xs font-semibold ${active ? 'bg-gray-900 text-white' : 'bg-gray-100 text-gray-600 hover:bg-gray-200'}`;
  const choose = (fn: () => void) => { fn(); setPage(1); };

  if (query.isPending) {
    return <div className="flex justify-center py-16"><Loader2 size={26} className="animate-spin text-blue-500" /></div>;
  }
  if (!data) {
    return (
      <div className="bg-white p-6 shadow-sm text-sm text-gray-600">
        Couldn't load the feedback. <button type="button" onClick={() => query.refetch()} className="font-semibold text-blue-600 underline">Try again</button>
      </div>
    );
  }

  const { summary } = data;
  const most = Math.max(1, ...summary.stars.map((s) => s.count));

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        {PERIODS.map((p) => (
          <button key={p.days} type="button" onClick={() => choose(() => setDays(p.days))} className={pill(days === p.days)}>{p.label}</button>
        ))}
        {query.isFetching && <Loader2 size={14} className="animate-spin text-gray-400" />}
      </div>

      {summary.count === 0 ? (
        <div className="bg-white p-10 text-center shadow-sm">
          <Star size={32} className="mx-auto text-gray-300" />
          <p className="mt-3 font-semibold text-gray-800">No ratings {days ? `in the last ${days} days` : 'yet'}</p>
          <p className="mt-1 text-sm text-gray-500">Customers rate you by scanning the QR code on their receipt. Switch it on in Settings › Feedback.</p>
        </div>
      ) : (
        <>
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
            <div className="bg-white p-5 shadow-sm">
              <p className="text-xs font-bold uppercase tracking-widest text-gray-400">Average rating</p>
              <p className="mt-2 text-4xl font-black text-gray-900">{summary.average?.toFixed(1)}<span className="text-lg font-semibold text-gray-400"> / 5</span></p>
              <div className="mt-1"><StarRow value={summary.average ?? 0} size={18} /></div>
              <p className="mt-2 text-sm text-gray-500">from {summary.count} rating{summary.count === 1 ? '' : 's'}</p>
              <div className="mt-4 space-y-1.5">
                {summary.stars.map((s) => (
                  <button key={s.stars} type="button" onClick={() => choose(() => setRating(rating === s.stars ? 0 : s.stars))} className={`flex w-full items-center gap-2 text-xs ${rating === s.stars ? 'font-bold text-gray-900' : 'text-gray-600'}`} title={`Show ${s.stars}-star ratings`}>
                    <span className="w-6 text-right">{s.stars}★</span>
                    <span className="h-2.5 flex-1 bg-gray-100">
                      <span className="block h-full bg-amber-400" style={{ width: `${(s.count / most) * 100}%` }} />
                    </span>
                    <span className="w-8 text-right tabular-nums">{s.count}</span>
                  </button>
                ))}
              </div>
            </div>

            <div className="bg-white p-5 shadow-sm">
              <p className="text-xs font-bold uppercase tracking-widest text-gray-400">What stood out</p>
              <table className="mt-3 w-full text-sm">
                <thead>
                  <tr className="text-xs">
                    <th className="py-1.5 text-left font-semibold"> </th>
                    <th className="py-1.5 text-right font-semibold">Liked</th>
                    <th className="py-1.5 text-right font-semibold">To improve</th>
                  </tr>
                </thead>
                <tbody>
                  {summary.tags.map((t) => (
                    <tr key={t.tag}>
                      <td className="py-1.5 text-gray-800">{t.tag}</td>
                      <td className="py-1.5 text-right font-semibold tabular-nums text-green-700">{t.liked || '—'}</td>
                      <td className="py-1.5 text-right font-semibold tabular-nums text-red-600">{t.improve || '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <p className="mt-2 text-xs text-gray-400">Liked: picked with 4 or 5 stars. To improve: with 3 or fewer.</p>
            </div>

            <div className="bg-white p-5 shadow-sm">
              <p className="text-xs font-bold uppercase tracking-widest text-gray-400">Products</p>
              {summary.products.length === 0 ? (
                <p className="mt-3 text-sm text-gray-500">No product has been rated yet.</p>
              ) : (
                <ul className="mt-3 space-y-2">
                  {summary.products.slice(0, 10).map((p) => (
                    <li key={p.product_id} className="flex items-center justify-between gap-3 text-sm">
                      <span className="min-w-0 truncate text-gray-800">{p.name}</span>
                      <span className="flex flex-shrink-0 items-center gap-1.5">
                        <StarRow value={p.average} size={12} />
                        <span className="w-16 text-right text-xs tabular-nums text-gray-500">{p.average.toFixed(1)} · {p.count}</span>
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>

          <div className="bg-white shadow-sm">
            <div className="flex flex-wrap items-center justify-between gap-2 px-5 py-3">
              <p className="text-sm font-semibold text-gray-900">
                {rating ? `${rating}-star ratings` : 'All ratings'} <span className="font-normal text-gray-400">· {data.meta.total}</span>
              </p>
              {rating > 0 && <button type="button" onClick={() => choose(() => setRating(0))} className="text-xs font-semibold text-blue-600">Show all</button>}
            </div>
            <ul className="divide-y divide-gray-100">
              {data.items.map((f) => {
                const at = parseServerTime(f.created_at);
                return (
                  <li key={f.id} className="flex gap-4 px-5 py-4">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                        <StarRow value={f.rating} />
                        <span className="text-xs text-gray-500">{at ? `${formatShopDate(at)} ${formatShopTime(at, false)}` : f.created_at}</span>
                        {f.sale && (
                          <span className="inline-flex items-center gap-1 text-xs text-gray-500" title={f.sale.reference}>
                            <Receipt size={12} /> {f.sale.order_number != null ? `Order ${f.sale.order_number}` : f.sale.reference}
                          </span>
                        )}
                        {f.branch && <span className="text-xs text-gray-400">{f.branch.name}</span>}
                      </div>
                      {f.tags && f.tags.length > 0 && (
                        <div className="mt-2 flex flex-wrap gap-1.5">
                          {f.tags.map((t) => (
                            <span key={t} className={`px-2 py-0.5 text-xs font-medium ${f.rating >= 4 ? 'bg-green-50 text-green-700' : 'bg-red-50 text-red-700'}`}>{t}</span>
                          ))}
                        </div>
                      )}
                      {f.comment && (
                        <p className="mt-2 flex gap-2 text-sm text-gray-800">
                          <MessageSquare size={14} className="mt-0.5 flex-shrink-0 text-gray-400" />
                          <span className="whitespace-pre-line break-words">{f.comment}</span>
                        </p>
                      )}
                      {f.product_ratings && f.product_ratings.length > 0 && (
                        <p className="mt-2 text-xs text-gray-500">
                          {f.product_ratings.map((p) => `${p.name} ${p.rating}★`).join(' · ')}
                        </p>
                      )}
                      {(f.name || f.phone) && (
                        <p className="mt-2 flex flex-wrap items-center gap-x-3 text-xs text-gray-600">
                          {f.name && <span className="font-semibold">{f.name}</span>}
                          {f.phone && <a href={`tel:${f.phone.replace(/[^\d+]/g, '')}`} className="inline-flex items-center gap-1 text-blue-600"><Phone size={12} />{f.phone}</a>}
                        </p>
                      )}
                    </div>
                    {canDelete && (
                      <button
                        type="button"
                        title="Delete this rating"
                        aria-label="Delete this rating"
                        disabled={remove.isPending}
                        onClick={() => { if (window.confirm('Delete this rating? It will no longer count in the average.')) remove.mutate(f.id); }}
                        className="self-start p-1.5 text-gray-300 hover:text-red-600"
                      >
                        <Trash2 size={15} />
                      </button>
                    )}
                  </li>
                );
              })}
            </ul>
            {data.meta.last_page > 1 && (
              <div className="flex items-center justify-between px-5 py-3 text-sm">
                <button type="button" disabled={page <= 1} onClick={() => setPage(page - 1)} className="flex items-center gap-1 text-gray-600 disabled:opacity-40"><ChevronLeft size={15} /> Newer</button>
                <span className="text-xs text-gray-400">Page {data.meta.current_page} of {data.meta.last_page}</span>
                <button type="button" disabled={page >= data.meta.last_page} onClick={() => setPage(page + 1)} className="flex items-center gap-1 text-gray-600 disabled:opacity-40">Older <ChevronRight size={15} /></button>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}
