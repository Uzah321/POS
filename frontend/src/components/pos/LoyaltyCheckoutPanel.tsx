import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CreditCard, Gift, Loader2, Search, UserPlus, X } from 'lucide-react';
import toast from 'react-hot-toast';
import { customersApi, loyaltyApi, type MemberDetails } from '../../api';
import { cleanCard, pointsValue, type LoyaltyQuote } from '../../lib/loyalty';

/** Points paying part of the sale — and the member's card, when redeeming needs it. */
export interface LoyaltyRedeem { points: number; value: number; card?: string }

/**
 * The customer and their loyalty points, in the till's payment step: find a
 * customer (name, phone, email, or by scanning their loyalty card) or sign up
 * a new one, see their points and what they're worth, and pay part of the sale
 * with them. The till sends the points (and the scanned card); the server
 * prices and takes them when the sale is saved.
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
  const [mode, setMode] = useState<'idle' | 'search' | 'new' | 'join'>('idle');
  const [query, setQuery] = useState('');
  const [pointsInput, setPointsInput] = useState(redeem.points ? String(redeem.points) : '');
  // The loyalty card scanned for this customer, if any.
  const [card, setCard] = useState<string | null>(redeem.card ?? null);
  const [cardInput, setCardInput] = useState('');
  const totalCents = Math.round(total * 100);

  const quoteQuery = useQuery({
    queryKey: ['loyalty-quote', customerId, totalCents, branchId, card],
    queryFn: () => loyaltyApi.checkout(customerId as number, { total: totalCents / 100, ...(branchId ? { branch_id: branchId } : {}), ...(card ? { card } : {}) })
      .then((r) => r.data?.data as LoyaltyQuote),
    enabled: !!customerId,
    retry: false,
    staleTime: 0,
  });
  const quote = customerId ? quoteQuery.data : undefined;
  const needsCard = !!quote?.card_required && !quote.card_ok;

  // Points asked for that the sale (or the customer, or a missing card) no longer allows come off.
  useEffect(() => {
    if (!redeem.points) return;
    if (!customerId || quoteQuery.isError || (quote && (!quote.can_redeem || redeem.points > quote.max_redeem_points || (quote.card_required && !quote.card_ok)))) {
      onRedeem({ points: 0, value: 0 });
      setPointsInput('');
    }
  }, [customerId, quote, quoteQuery.isError, redeem.points, onRedeem]);

  const { data: results = [], isFetching: searching } = useQuery({
    queryKey: ['loyalty-customer-search', query.trim()],
    queryFn: () => customersApi.list({ search: query.trim(), per_page: 6 }).then((r) => (r.data?.data?.data ?? r.data?.data ?? []) as any[]),
    enabled: mode === 'search' && query.trim().length >= 2,
  });

  const pick = (id: number | null, name: string, scannedCard: string | null = null) => {
    onCustomer(id, name);
    // The card rides along with the sale: the till keys this panel by customer, so it starts again from `redeem`.
    onRedeem({ points: 0, value: 0, ...(scannedCard ? { card: scannedCard } : {}) });
    setPointsInput('');
    setCard(scannedCard);
    setCardInput('');
    setMode('idle');
    setQuery('');
  };

  // A scanner types the card number and presses Enter: find whose card it is.
  const findCard = useMutation({
    mutationFn: (number: string) => loyaltyApi.card(number).then((r) => r.data?.data),
    onSuccess: (c, number) => {
      if (c?.id) pick(c.id, c.name, cleanCard(number));
    },
    onError: (e: any) => {
      if (e?.response?.status !== 404) toast.error(e?.response?.data?.message ?? 'Could not look up the card');
    },
  });

  const onSearchKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    const typed = query.trim();
    if (cleanCard(typed).length >= 4 && /^[A-Za-z0-9\s-]+$/.test(typed) && /\d/.test(typed)) findCard.mutate(typed);
  };

  const setPoints = (text: string) => {
    const clean = text.replace(/\D/g, '');
    setPointsInput(clean);
    const n = parseInt(clean, 10) || 0;
    const ok = quote && !needsCard && n > 0 && n <= quote.max_redeem_points && n >= Math.max(1, quote.min_redeem_points);
    onRedeem(ok ? { points: n, value: pointsValue(n, quote!.point_value), ...(card ? { card } : {}) } : { points: 0, value: 0 });
  };

  const scanCard = (e?: React.FormEvent) => {
    e?.preventDefault();
    const c = cleanCard(cardInput);
    if (c) setCard(c);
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
            <input autoFocus value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={onSearchKey} placeholder="Scan loyalty card, or name / phone / email" className={inputCls} />
            <button type="button" onClick={() => { setMode('idle'); setQuery(''); }} aria-label="Close" className="w-9 h-9 flex-shrink-0 flex items-center justify-center rounded-lg text-slate-400 hover:bg-slate-200"><X size={16} /></button>
          </div>
          {(searching || findCard.isPending) && <p className="text-xs text-slate-400 flex items-center gap-1"><Loader2 size={12} className="animate-spin" /> Searching…</p>}
          {!searching && !findCard.isPending && query.trim().length >= 2 && results.length === 0 && <p className="text-xs text-slate-500">No customer or card matches “{query.trim()}”.</p>}
          {results.length > 0 && (
            <div className="max-h-40 overflow-y-auto rounded-lg border border-slate-200 bg-white divide-y divide-slate-100">
              {results.map((c) => {
                const byCard = !!c.loyalty_card_number && c.loyalty_card_number === cleanCard(query.trim());
                return (
                  <button key={c.id} type="button" onClick={() => pick(c.id, c.name, byCard ? c.loyalty_card_number : null)} className="w-full text-left px-3 py-2 hover:bg-blue-50 touch-manipulation">
                    <span className="text-sm font-medium text-slate-800">{c.name}</span>
                    <span className="text-xs text-slate-400 ml-2">{[c.phone, c.email].filter(Boolean).join(' · ')}</span>
                    {c.loyalty_enrolled_at && <span className="float-right text-xs font-semibold text-pink-600">{Number(c.loyalty_points || 0).toLocaleString()} pts</span>}
                  </button>
                );
              })}
            </div>
          )}
          <button type="button" onClick={() => setMode('new')} className="text-xs font-semibold text-blue-600 hover:underline flex items-center gap-1"><UserPlus size={13} /> New member</button>
        </div>
      )}

      {!customerId && mode === 'new' && <MemberForm onDone={(id, name, c) => pick(id, name, c)} onCancel={() => setMode('search')} inputCls={inputCls} />}

      {customerId && mode === 'join' && quote && (
        <MemberForm
          existing={{ id: customerId, name: customerName || quote.customer.name, phone: quote.customer.phone, email: quote.customer.email }}
          onDone={(_id, _name, c) => {
            setMode('idle');
            if (c) setCard(c);
            qc.invalidateQueries({ queryKey: ['loyalty-quote'] });
          }}
          onCancel={() => setMode('idle')}
          inputCls={inputCls}
        />
      )}

      {customerId && mode !== 'join' && (
        <div className="space-y-2">
          <div className="flex items-center gap-2">
            <Gift size={18} className="text-pink-500 flex-shrink-0" />
            <div className="flex-1 min-w-0">
              <p className="text-sm font-semibold text-slate-800 truncate">
                {customerName || quote?.customer?.name || 'Customer'}
                {card && quote?.card_ok && <CreditCard size={13} className="inline ml-1.5 text-emerald-600" aria-label="Card scanned" />}
              </p>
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
              <button type="button" onClick={() => setMode('join')} className="h-8 px-3 rounded-lg bg-pink-600 text-white text-xs font-semibold hover:bg-pink-700 touch-manipulation">
                Join
              </button>
            )}
            <button type="button" onClick={() => pick(null, '')} aria-label="Remove customer" className="w-8 h-8 flex-shrink-0 flex items-center justify-center rounded-lg text-slate-400 hover:bg-slate-200"><X size={15} /></button>
          </div>

          {quote?.can_redeem && needsCard ? (
            quote.has_card ? (
              <form onSubmit={scanCard} className="space-y-1">
                <div className="flex items-center gap-2">
                  <input value={cardInput} onChange={(e) => setCardInput(e.target.value)} placeholder="Scan their loyalty card" aria-label="Loyalty card" className={inputCls} />
                  <button type="submit" disabled={!cleanCard(cardInput)} className="h-9 px-3 flex-shrink-0 rounded-lg bg-white border border-slate-200 text-xs font-semibold text-slate-700 hover:bg-slate-100 disabled:opacity-50 touch-manipulation">Check</button>
                </div>
                <p className={`text-xs ${card ? 'text-red-600' : 'text-slate-500'}`}>
                  {card ? 'That isn\'t this member\'s card — scan the card they showed.' : `Scan the member's card to use their ${quote.balance.toLocaleString()} points.`}
                </p>
              </form>
            ) : (
              <p className="text-xs text-slate-500">Points can only be used with a loyalty card — give them one on the Customers page.</p>
            )
          ) : quote?.can_redeem ? (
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

/**
 * Signs up a member: a new customer, or an existing one joining (`existing`).
 * Their phone number (messages go to it on WhatsApp) and date of birth
 * (birthday wishes) are needed; their loyalty card is scanned, or a new
 * number issued. A new customer whose phone or email is already on file is
 * offered instead.
 */
export function MemberForm({ existing, initialCard, onDone, onCancel, inputCls }: {
  existing?: { id: number; name: string; phone?: string | null; email?: string | null };
  /** A card already scanned (a new card at the till), filled in. */
  initialCard?: string;
  onDone: (id: number, name: string, card: string | null) => void;
  onCancel: () => void;
  inputCls: string;
}) {
  const [form, setForm] = useState({
    name: existing?.name ?? '', phone: existing?.phone ?? '', email: existing?.email ?? '', date_of_birth: '', card: initialCard ?? '', whatsapp: true,
  });
  const [duplicate, setDuplicate] = useState<{ id: number; name: string } | null>(null);
  const set = (k: 'name' | 'phone' | 'email' | 'date_of_birth' | 'card') => (e: React.ChangeEvent<HTMLInputElement>) => setForm((f) => ({ ...f, [k]: e.target.value }));

  const issue = useMutation({
    mutationFn: () => loyaltyApi.newCard().then((r) => r.data?.data?.number as string),
    onSuccess: (number) => setForm((f) => ({ ...f, card: number })),
    onError: () => toast.error('Could not get a new card number'),
  });

  const save = useMutation({
    mutationFn: () => {
      const details: MemberDetails = {
        phone: form.phone.trim(),
        date_of_birth: form.date_of_birth,
        loyalty_whatsapp: form.whatsapp,
        ...(form.email.trim() ? { email: form.email.trim() } : {}),
        ...(cleanCard(form.card) ? { loyalty_card_number: cleanCard(form.card) } : {}),
      };
      return existing ? loyaltyApi.enrol(existing.id, details) : loyaltyApi.register({ name: form.name.trim(), ...details });
    },
    onSuccess: (r) => {
      toast.success(r.data?.message ?? 'Member added');
      const saved = r.data.data;
      onDone(saved.id, saved.name, saved.loyalty_card_number ?? null);
    },
    onError: (e: any) => {
      if (e?.response?.status === 409) setDuplicate(e.response.data.data);
      toast.error(e?.response?.data?.message ?? 'Could not add the member', { duration: 6000 });
    },
  });

  const canSave = form.name.trim() !== '' && form.phone.trim() !== '' && form.date_of_birth !== '' && !save.isPending;
  const today = new Date().toISOString().slice(0, 10);

  return (
    <div className="space-y-2">
      {existing ? (
        <p className="text-sm font-semibold text-slate-800">{existing.name} joins the programme</p>
      ) : (
        <input autoFocus value={form.name} onChange={set('name')} placeholder="Full name *" className={inputCls} />
      )}
      <div className="grid grid-cols-2 gap-2">
        <input value={form.phone} onChange={set('phone')} placeholder="Phone (WhatsApp) *" inputMode="tel" className={inputCls} />
        <label className="relative block">
          <span className="absolute left-3 -top-1.5 px-1 bg-white text-[10px] text-slate-400 leading-none">Date of birth *</span>
          <input type="date" value={form.date_of_birth} max={today} onChange={set('date_of_birth')} aria-label="Date of birth" className={inputCls} />
        </label>
      </div>
      <input value={form.email} onChange={set('email')} placeholder="Email (optional)" type="email" className={inputCls} />
      <div className="flex items-center gap-2">
        <input value={form.card} onChange={set('card')} onKeyDown={(e) => { if (e.key === 'Enter') e.preventDefault(); }}
          placeholder="Scan their loyalty card" aria-label="Loyalty card number" className={inputCls} />
        <button type="button" onClick={() => issue.mutate()} disabled={issue.isPending} title="For a card you'll print: a number no one has"
          className="h-9 px-3 flex-shrink-0 rounded-lg bg-white border border-slate-200 text-xs font-semibold text-slate-700 hover:bg-slate-100 disabled:opacity-50 touch-manipulation whitespace-nowrap">
          {issue.isPending ? <Loader2 size={13} className="animate-spin" /> : 'New number'}
        </button>
      </div>
      <label className="flex items-start gap-2 text-xs text-slate-600">
        <input type="checkbox" checked={form.whatsapp} onChange={(e) => setForm((f) => ({ ...f, whatsapp: e.target.checked }))} className="mt-0.5" />
        <span>They agree to get WhatsApp messages from us — points, rewards and birthday wishes.</span>
      </label>
      {duplicate && (
        <button type="button" onClick={() => onDone(duplicate.id, duplicate.name, null)} className="w-full h-9 rounded-lg bg-blue-50 text-blue-700 text-sm font-semibold hover:bg-blue-100">
          Use {duplicate.name}
        </button>
      )}
      <div className="flex gap-2">
        <button type="button" onClick={onCancel} className="flex-1 h-9 rounded-lg border border-slate-200 bg-white text-sm font-semibold text-slate-600">Back</button>
        <button type="button" onClick={() => save.mutate()} disabled={!canSave} className="flex-1 h-9 rounded-lg bg-pink-600 text-white text-sm font-semibold disabled:opacity-50 flex items-center justify-center gap-1.5">
          {save.isPending && <Loader2 size={13} className="animate-spin" />} {existing ? 'Join' : 'Add member'}
        </button>
      </div>
      <p className="text-[11px] text-slate-400">Phone and date of birth are needed: messages go on WhatsApp, and birthdays get wishes. No card yet? Leave it empty — one can be added on the Customers page.</p>
    </div>
  );
}
