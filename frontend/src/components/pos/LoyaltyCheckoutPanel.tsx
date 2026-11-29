import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Gift, Loader2, Search, UserPlus, X } from 'lucide-react';
import toast from 'react-hot-toast';
import { customersApi, loyaltyApi } from '../../api';
import { pointsValue, type LoyaltyQuote } from '../../lib/loyalty';

export interface LoyaltyRedeem { points: number; value: number }

/**
 * The customer and their loyalty points, in the till's payment step: find a
 * customer (name, phone or email) or sign up a new one, see their points and
 * what they're worth, and pay part of the sale with them. The till sends the
 * points; the server prices and takes them when the sale is saved.
 */
export default function LoyaltyCheckoutPanel({
  total, branchId, customerId, customerName, onCustomer, redeem, onRedeem, format, tone = 'slate',
}: {
  /** The sale's total, in the base currency. */
  total: number;
  branchId?: number | null;
  customerId: number | null;
  customerName: string;
  onCustomer: (id: number | null, name: string) => void;
  redeem: LoyaltyRedeem;
  onRedeem: (redeem: LoyaltyRedeem) => void;
  /** Shows a base-currency amount in the till's currency. */
  format: (usd: number) => string;
  tone?: 'slate' | 'gray';
}) {
  const qc = useQueryClient();
  const [mode, setMode] = useState<'idle' | 'search' | 'new'>('idle');
  const [query, setQuery] = useState('');
  const [pointsInput, setPointsInput] = useState(redeem.points ? String(redeem.points) : '');
  const totalCents = Math.round(total * 100);

  const quoteQuery = useQuery({
    queryKey: ['loyalty-quote', customerId, totalCents, branchId],
    queryFn: () => loyaltyApi.checkout(customerId as number, { total: totalCents / 100, ...(branchId ? { branch_id: branchId } : {}) })
      .then((r) => r.data?.data as LoyaltyQuote),
    enabled: !!customerId,
    retry: false,
    staleTime: 0,
  });
  const quote = customerId ? quoteQuery.data : undefined;

  // Points asked for that the sale (or the customer) no longer allows come off.
  useEffect(() => {
    if (!redeem.points) return;
    if (!customerId || quoteQuery.isError || (quote && (!quote.can_redeem || redeem.points > quote.max_redeem_points))) {
      onRedeem({ points: 0, value: 0 });
      setPointsInput('');
    }
  }, [customerId, quote, quoteQuery.isError, redeem.points, onRedeem]);

  const { data: results = [], isFetching: searching } = useQuery({
    queryKey: ['loyalty-customer-search', query.trim()],
    queryFn: () => customersApi.list({ search: query.trim(), per_page: 6 }).then((r) => (r.data?.data?.data ?? r.data?.data ?? []) as any[]),
    enabled: mode === 'search' && query.trim().length >= 2,
  });

  const pick = (id: number | null, name: string) => {
    onCustomer(id, name);
    onRedeem({ points: 0, value: 0 });
    setPointsInput('');
    setMode('idle');
    setQuery('');
  };

  const enrol = useMutation({
    mutationFn: () => loyaltyApi.enrol(customerId as number),
    onSuccess: (r) => {
      toast.success(r.data?.message ?? 'Joined');
      qc.invalidateQueries({ queryKey: ['loyalty-quote'] });
    },
    onError: (e: any) => toast.error(e?.response?.data?.message ?? 'Could not enrol the customer'),
  });

  const setPoints = (text: string) => {
    const clean = text.replace(/\D/g, '');
    setPointsInput(clean);
    const n = parseInt(clean, 10) || 0;
    const ok = quote && n > 0 && n <= quote.max_redeem_points && n >= Math.max(1, quote.min_redeem_points);
    onRedeem(ok ? { points: n, value: pointsValue(n, quote!.point_value) } : { points: 0, value: 0 });
  };

  const typed = parseInt(pointsInput, 10) || 0;
  const inputError = quote && typed > 0 && !redeem.points
    ? (typed > quote.max_redeem_points ? `At most ${quote.max_redeem_points.toLocaleString()} on this sale` : `At least ${quote.min_redeem_points.toLocaleString()} at a time`)
    : null;
  const box = tone === 'slate' ? 'border-slate-200 bg-slate-50' : 'border-gray-200 bg-gray-50';
  const inputCls = 'w-full min-w-0 border border-slate-200 rounded-lg px-3 py-2 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-blue-500';

  return (
    <div className={`rounded-xl border ${box} p-3 space-y-2`}>
      {!customerId && mode === 'idle' && (
        <div className="flex items-center gap-2">
          <Gift size={18} className="text-pink-500 flex-shrink-0" />
          <span className="text-sm text-slate-600 flex-1">Earn or use loyalty points</span>
          <button type="button" onClick={() => setMode('search')} className="h-9 px-3 rounded-lg bg-white border border-slate-200 text-sm font-semibold text-slate-700 hover:bg-slate-100 flex items-center gap-1.5 touch-manipulation">
            <Search size={14} /> Customer
          </button>
        </div>
      )}

      {!customerId && mode === 'search' && (
        <div className="space-y-2">
          <div className="flex items-center gap-2">
            <input autoFocus value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Name, phone or email" className={inputCls} />
            <button type="button" onClick={() => { setMode('idle'); setQuery(''); }} aria-label="Close" className="w-9 h-9 flex-shrink-0 flex items-center justify-center rounded-lg text-slate-400 hover:bg-slate-200"><X size={16} /></button>
          </div>
          {searching && <p className="text-xs text-slate-400 flex items-center gap-1"><Loader2 size={12} className="animate-spin" /> Searching…</p>}
          {!searching && query.trim().length >= 2 && results.length === 0 && <p className="text-xs text-slate-500">No customer matches “{query.trim()}”.</p>}
          {results.length > 0 && (
            <div className="max-h-40 overflow-y-auto rounded-lg border border-slate-200 bg-white divide-y divide-slate-100">
              {results.map((c) => (
                <button key={c.id} type="button" onClick={() => pick(c.id, c.name)} className="w-full text-left px-3 py-2 hover:bg-blue-50 touch-manipulation">
                  <span className="text-sm font-medium text-slate-800">{c.name}</span>
                  <span className="text-xs text-slate-400 ml-2">{[c.phone, c.email].filter(Boolean).join(' · ')}</span>
                  {c.loyalty_enrolled_at && <span className="float-right text-xs font-semibold text-pink-600">{Number(c.loyalty_points || 0).toLocaleString()} pts</span>}
                </button>
              ))}
            </div>
          )}
          <button type="button" onClick={() => setMode('new')} className="text-xs font-semibold text-blue-600 hover:underline flex items-center gap-1"><UserPlus size={13} /> New member</button>
        </div>
      )}

      {!customerId && mode === 'new' && <NewMember onDone={(id, name) => pick(id, name)} onCancel={() => setMode('search')} inputCls={inputCls} />}

      {customerId && (
        <div className="space-y-2">
          <div className="flex items-center gap-2">
            <Gift size={18} className="text-pink-500 flex-shrink-0" />
            <div className="flex-1 min-w-0">
              <p className="text-sm font-semibold text-slate-800 truncate">{customerName || quote?.customer?.name || 'Customer'}</p>
              {quoteQuery.isLoading ? (
                <p className="text-xs text-slate-400 flex items-center gap-1"><Loader2 size={11} className="animate-spin" /> Checking points…</p>
              ) : quoteQuery.isError ? (
                <p className="text-xs text-amber-700">Points can't be checked right now (no connection to the server).</p>
              ) : quote?.member ? (
                <p className="text-xs text-slate-500">
                  <span className="font-semibold text-pink-600">{quote.balance.toLocaleString()} points</span>
                  {quote.balance_value > 0 && <> · worth {format(quote.balance_value)}</>}
                </p>
              ) : quote?.enabled ? (
                <p className="text-xs text-slate-500">Not a member of {quote.programme_name} yet</p>
              ) : null}
            </div>
            {quote && !quote.member && quote.enabled && (
              <button type="button" onClick={() => enrol.mutate()} disabled={enrol.isPending} className="h-8 px-3 rounded-lg bg-pink-600 text-white text-xs font-semibold hover:bg-pink-700 disabled:opacity-50 touch-manipulation">
                {enrol.isPending ? <Loader2 size={13} className="animate-spin" /> : 'Join'}
              </button>
            )}
            <button type="button" onClick={() => pick(null, '')} aria-label="Remove customer" className="w-8 h-8 flex-shrink-0 flex items-center justify-center rounded-lg text-slate-400 hover:bg-slate-200"><X size={15} /></button>
          </div>

          {quote?.can_redeem ? (
            <div className="space-y-1">
              <div className="flex items-center gap-2">
                <input inputMode="numeric" value={pointsInput} onChange={(e) => setPoints(e.target.value)} placeholder="Points to use" aria-label="Points to use" className={inputCls} />
                <button type="button" onClick={() => setPoints(String(quote.max_redeem_points))} className="h-9 px-3 flex-shrink-0 rounded-lg bg-white border border-slate-200 text-xs font-semibold text-slate-700 hover:bg-slate-100 touch-manipulation">
                  Use {quote.max_redeem_points.toLocaleString()}
                </button>
              </div>
              {redeem.points > 0 ? (
                <p className="text-xs font-semibold text-emerald-700">{redeem.points.toLocaleString()} points take {format(redeem.value)} off — the rest is paid below.</p>
              ) : inputError ? (
                <p className="text-xs text-red-600">{inputError}</p>
              ) : (
                <p className="text-xs text-slate-400">Up to {quote.max_redeem_points.toLocaleString()} points ({format(quote.max_redeem_value)}) on this sale.</p>
              )}
            </div>
          ) : quote?.member && quote.message ? (
            <p className="text-xs text-slate-400">{quote.message}</p>
          ) : null}
        </div>
      )}
    </div>
  );
}

/** Signs up a new member — or, when their phone or email is already on file, offers that customer instead. */
function NewMember({ onDone, onCancel, inputCls }: { onDone: (id: number, name: string) => void; onCancel: () => void; inputCls: string }) {
  const [form, setForm] = useState({ name: '', phone: '', email: '', date_of_birth: '' });
  const [existing, setExisting] = useState<{ id: number; name: string } | null>(null);
  const set = (k: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement>) => setForm((f) => ({ ...f, [k]: e.target.value }));

  const register = useMutation({
    mutationFn: () => loyaltyApi.register({
      name: form.name.trim(),
      ...(form.phone.trim() ? { phone: form.phone.trim() } : {}),
      ...(form.email.trim() ? { email: form.email.trim() } : {}),
      ...(form.date_of_birth ? { date_of_birth: form.date_of_birth } : {}),
    }),
    onSuccess: (r) => {
      toast.success(r.data?.message ?? 'Member added');
      onDone(r.data.data.id, r.data.data.name);
    },
    onError: (e: any) => {
      if (e?.response?.status === 409) setExisting(e.response.data.data);
      toast.error(e?.response?.data?.message ?? 'Could not add the member');
    },
  });

  const canSave = form.name.trim() !== '' && (form.phone.trim() !== '' || form.email.trim() !== '');

  return (
    <div className="space-y-2">
      <input autoFocus value={form.name} onChange={set('name')} placeholder="Full name *" className={inputCls} />
      <div className="grid grid-cols-2 gap-2">
        <input value={form.phone} onChange={set('phone')} placeholder="Phone" inputMode="tel" className={inputCls} />
        <input value={form.email} onChange={set('email')} placeholder="Email (for points emails)" type="email" className={inputCls} />
      </div>
      <label className="flex items-center gap-2 text-xs text-slate-500">
        Birthday <input type="date" value={form.date_of_birth} onChange={set('date_of_birth')} className={`${inputCls} !w-auto`} />
      </label>
      {existing && (
        <button type="button" onClick={() => onDone(existing.id, existing.name)} className="w-full h-9 rounded-lg bg-blue-50 text-blue-700 text-sm font-semibold hover:bg-blue-100">
          Use {existing.name}
        </button>
      )}
      <div className="flex gap-2">
        <button type="button" onClick={onCancel} className="flex-1 h-9 rounded-lg border border-slate-200 bg-white text-sm font-semibold text-slate-600">Back</button>
        <button type="button" onClick={() => register.mutate()} disabled={!canSave || register.isPending} className="flex-1 h-9 rounded-lg bg-pink-600 text-white text-sm font-semibold disabled:opacity-50 flex items-center justify-center gap-1.5">
          {register.isPending && <Loader2 size={13} className="animate-spin" />} Add member
        </button>
      </div>
      <p className="text-[11px] text-slate-400">A phone number or email is needed, so the same person isn't signed up twice.</p>
    </div>
  );
}
