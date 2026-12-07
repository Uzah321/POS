import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Cake, Check, CreditCard, Loader2, Phone, ShoppingBag, UserPlus, X } from 'lucide-react';
import toast from 'react-hot-toast';
import { loyaltyApi } from '../../api';
import { LOYALTY_SOURCE_LABEL } from '../../lib/loyalty';
import { formatShopDate, parseServerTime } from '../../lib/clock';
import { MemberForm } from './LoyaltyCheckoutPanel';

/** The member holding a card — GET /loyalty/cards/{number}. */
interface CardHolder {
  id: number;
  name: string;
  phone: string | null;
  email: string | null;
  loyalty_points: number;
  loyalty_enrolled_at: string | null;
  loyalty_card_number: string;
  member: boolean;
  programme_name: string;
  balance_value: number | null;
  lifetime_earned: number;
  lifetime_redeemed: number;
  visits: number;
  last_visit: string | null;
  birthday_today: boolean;
  next_milestone: number | null;
  recent: { id: number; source: string; points: number; created_at: string }[];
}

const day = (at: string | null) => {
  const d = at ? parseServerTime(at) : null;
  return d ? formatShopDate(d) : '—';
};

/**
 * A loyalty card scanned at the till: whose it is, their points and what
 * they're worth, and their last few points — with a button to put them on
 * this sale. A card no one holds yet (a new card from the pack) signs up its
 * member right here.
 */
export default function LoyaltyCardDialog({ number, notProduct, onCustomerChosen, currentCustomerId, format, onClose }: {
  /** The card as scanned (cleaned). */
  number: string;
  /** The code didn't ring up as a product either (it was scanned on the till). */
  notProduct?: boolean;
  /** Put this member on the sale, with the card they showed. */
  onCustomerChosen: (id: number, name: string, card: string) => void;
  currentCustomerId: number | null;
  /** A base-currency amount in the till's currency. */
  format: (usd: number) => string;
  onClose: () => void;
}) {
  const [signingUp, setSigningUp] = useState(false);
  const query = useQuery({
    queryKey: ['loyalty-card', number],
    queryFn: () => loyaltyApi.card(number).then((r) => r.data.data as CardHolder),
    retry: false,
    staleTime: 0,
    gcTime: 0,
  });
  const holder = query.data;
  const status = (query.error as { response?: { status?: number } } | null)?.response?.status;
  const unknown = status === 404;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const use = (id: number, name: string, card: string | null) => {
    onCustomerChosen(id, name, card ?? number);
    toast.success(`${name} is on this sale`);
    onClose();
  };
  const onSale = !!holder && holder.id === currentCustomerId;
  const inputCls = 'w-full min-w-0 border border-slate-200 rounded-lg px-3 py-2 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-blue-500';

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div role="dialog" aria-modal="true" aria-label="Loyalty card" className="w-full max-w-md overflow-hidden bg-white shadow-2xl">
        {/* The card, as the customer holds it */}
        <div className="relative bg-gradient-to-br from-slate-900 via-slate-800 to-slate-700 px-5 py-4 text-white">
          <button type="button" onClick={onClose} aria-label="Close" className="absolute right-3 top-3 p-1 text-white/60 hover:text-white"><X size={18} /></button>
          <p className="flex items-center gap-2 text-[11px] font-bold uppercase tracking-[0.2em] text-white/60">
            <CreditCard size={14} /> {holder?.programme_name ?? 'Loyalty'} card
          </p>
          {/* As printed on the card, to compare at a glance. */}
          <p className="mt-2 font-mono text-2xl font-bold tracking-widest">{number}</p>
          {holder && <p className="mt-1 text-base font-semibold">{holder.name}</p>}
        </div>

        <div className="p-5">
          {query.isPending ? (
            <p className="flex items-center justify-center gap-2 py-8 text-sm text-slate-500"><Loader2 size={18} className="animate-spin" /> Looking up the card…</p>
          ) : holder ? (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-slate-600">
                {holder.phone && <a href={`tel:${holder.phone.replace(/[^\d+]/g, '')}`} className="flex items-center gap-1.5"><Phone size={14} className="text-slate-400" /> {holder.phone}</a>}
                {holder.email && <span className="truncate">{holder.email}</span>}
                {holder.birthday_today && <span className="flex items-center gap-1 bg-pink-50 px-2 py-0.5 text-xs font-bold text-pink-700"><Cake size={13} /> Birthday today</span>}
              </div>

              {holder.member ? (
                <div className="bg-pink-50 p-4 text-center">
                  <p className="text-4xl font-black tabular-nums text-pink-600">{Number(holder.loyalty_points).toLocaleString()}</p>
                  <p className="text-sm font-semibold text-pink-700">points{holder.balance_value != null && holder.balance_value > 0 ? ` · worth ${format(holder.balance_value)}` : ''}</p>
                  {holder.next_milestone != null && (
                    <p className="mt-1 text-xs text-pink-700/70">{(holder.next_milestone - holder.loyalty_points).toLocaleString()} more to {holder.next_milestone.toLocaleString()}</p>
                  )}
                </div>
              ) : (
                <p className="bg-amber-50 px-3 py-2 text-sm text-amber-800">{holder.name} holds this card but isn't in {holder.programme_name} — add them to the sale and press Join.</p>
              )}

              <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm">
                <div><dt className="text-xs text-slate-400">Member since</dt><dd className="font-semibold text-slate-800">{day(holder.loyalty_enrolled_at)}</dd></div>
                <div><dt className="text-xs text-slate-400">Visits</dt><dd className="font-semibold text-slate-800">{holder.visits.toLocaleString()}{holder.last_visit ? <span className="font-normal text-slate-500"> · last {day(holder.last_visit)}</span> : null}</dd></div>
                <div><dt className="text-xs text-slate-400">Points earned</dt><dd className="font-semibold text-slate-800">{holder.lifetime_earned.toLocaleString()}</dd></div>
                <div><dt className="text-xs text-slate-400">Points used</dt><dd className="font-semibold text-slate-800">{holder.lifetime_redeemed.toLocaleString()}</dd></div>
              </dl>

              {holder.recent.length > 0 && (
                <div>
                  <p className="text-xs font-bold uppercase tracking-widest text-slate-400">Recent points</p>
                  <ul className="mt-1 divide-y divide-slate-100 text-sm">
                    {holder.recent.map((t) => (
                      <li key={t.id} className="flex items-center justify-between py-1.5">
                        <span className="text-slate-700">{LOYALTY_SOURCE_LABEL[t.source] ?? t.source} <span className="text-xs text-slate-400">{day(t.created_at)}</span></span>
                        <span className={`font-semibold tabular-nums ${t.points >= 0 ? 'text-emerald-600' : 'text-red-600'}`}>{t.points > 0 ? '+' : ''}{Number(t.points).toLocaleString()}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              <div className="flex gap-2 pt-1">
                <button type="button" onClick={onClose} className="h-11 flex-1 bg-slate-100 text-sm font-semibold text-slate-700 hover:bg-slate-200">Close</button>
                <button
                  type="button"
                  autoFocus
                  disabled={onSale}
                  onClick={() => use(holder.id, holder.name, holder.loyalty_card_number)}
                  className="flex h-11 flex-[2] items-center justify-center gap-2 bg-pink-600 text-sm font-bold text-white hover:bg-pink-700 disabled:bg-emerald-600 disabled:opacity-100"
                >
                  {onSale ? <><Check size={16} /> On this sale</> : <><ShoppingBag size={16} /> Add to this sale</>}
                </button>
              </div>
            </div>
          ) : unknown ? (
            signingUp ? (
              <MemberForm initialCard={number} onDone={(id, name, card) => use(id, name, card)} onCancel={() => setSigningUp(false)} inputCls={inputCls} />
            ) : (
              <div className="space-y-4 text-center">
                <p className="text-sm text-slate-700">
                  {notProduct ? <>“{number}” isn't a product, and no member has this card yet.</> : <>No member has this card yet.</>}
                </p>
                <p className="text-xs text-slate-500">A new card from the pack? Sign the customer up and it's theirs.</p>
                <div className="flex gap-2">
                  <button type="button" onClick={onClose} className="h-11 flex-1 bg-slate-100 text-sm font-semibold text-slate-700 hover:bg-slate-200">Close</button>
                  <button type="button" autoFocus onClick={() => setSigningUp(true)} className="flex h-11 flex-[2] items-center justify-center gap-2 bg-pink-600 text-sm font-bold text-white hover:bg-pink-700">
                    <UserPlus size={16} /> Sign up with this card
                  </button>
                </div>
              </div>
            )
          ) : (
            <div className="space-y-4 text-center">
              <p className="text-sm text-slate-700">
                {status === 403 ? (query.error as { response?: { data?: { message?: string } } }).response?.data?.message : "The card can't be checked right now — no connection to the server."}
              </p>
              <div className="flex gap-2">
                <button type="button" onClick={onClose} className="h-11 flex-1 bg-slate-100 text-sm font-semibold text-slate-700 hover:bg-slate-200">Close</button>
                {status !== 403 && <button type="button" onClick={() => query.refetch()} className="h-11 flex-1 bg-slate-900 text-sm font-bold text-white">Try again</button>}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
