import { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { customersApi, loyaltyApi, settingsApi } from '../api';
import { Plus, Search, Edit, Trash2, Users, Loader2, X, WifiOff, Gift, Mail, CreditCard, Printer, MessageCircle } from 'lucide-react';
import Pagination from '../components/ui/Pagination';
import RowActionsMenu from '../components/ui/RowActionsMenu';
import { useForm, useWatch } from 'react-hook-form';
import { z } from 'zod';
import { zodResolver } from '@hookform/resolvers/zod';
import toast from 'react-hot-toast';
import { db, type LocalCustomer } from '../lib/db';
import { useOfflineStore } from '../stores/offlineStore';
import { useCurrencyStore } from '../stores/currencyStore';
import BranchFilter from '../components/BranchFilter';
import { useAuthStore } from '../stores/authStore';
import { LOYALTY_CHANNEL_LABEL, LOYALTY_EVENT_LABEL, LOYALTY_SOURCE_LABEL, loyaltyEnabled, requestKey } from '../lib/loyalty';
import { printLoyaltyCard } from '../lib/loyaltyCard';

const schema = z.object({
  name: z.string().min(1),
  email: z.string().email().optional().or(z.literal('')),
  phone: z.string().optional(),
  address: z.string().optional(),
  date_of_birth: z.string().optional().nullable(),
  loyalty_card_number: z.string().optional().nullable(),
  loyalty_emails: z.boolean().default(true),
  loyalty_whatsapp: z.boolean().default(true),
  credit_limit: z.coerce.number().min(0).default(0),
});
type FormData = z.infer<typeof schema>;

function makeMutId() {
  return `mut-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function useStoreSettings() {
  return useQuery({ queryKey: ['settings'], queryFn: () => settingsApi.get().then((r) => r.data?.data || {}), staleTime: 60_000 }).data;
}

/** Whether the loyalty programme is switched on (Settings > Loyalty) — off, the page shows none of it. */
function useLoyaltyOn() {
  return loyaltyEnabled(useStoreSettings());
}

/** The store's name, logo and loyalty programme, for printing a member's card. */
function useCardPrinter() {
  const settings = useStoreSettings();
  return (memberName: string, number: string) => printLoyaltyCard({
    number,
    memberName,
    programmeName: settings?.loyalty_programme_name || 'Rewards',
    storeName: settings?.company_name || 'Our store',
    logo: settings?.company_logo,
  });
}

function CustomerModal({ customer, onClose }: { customer?: any; onClose: () => void }) {
  const qc = useQueryClient();
  const isOnline = useOfflineStore((s) => s.isOnline);
  const printCard = useCardPrinter();
  const loyaltyOn = useLoyaltyOn();
  const { register, handleSubmit, setValue, control, formState: { errors } } = useForm<FormData>({
    resolver: zodResolver(schema) as any,
    defaultValues: customer
      ? {
          ...customer,
          date_of_birth: customer.date_of_birth ? String(customer.date_of_birth).slice(0, 10) : '',
          loyalty_card_number: customer.loyalty_card_number ?? '',
          loyalty_emails: customer.loyalty_emails !== false,
          loyalty_whatsapp: customer.loyalty_whatsapp !== false,
        }
      : { loyalty_emails: true, loyalty_whatsapp: true },
  });
  const cardNumber = (useWatch({ control, name: 'loyalty_card_number' }) ?? '').replace(/[\s-]+/g, '').toUpperCase();
  const memberName = useWatch({ control, name: 'name' });
  const issueCard = useMutation({
    mutationFn: () => loyaltyApi.newCard().then((r) => r.data?.data?.number as string),
    onSuccess: (n) => setValue('loyalty_card_number', n, { shouldDirty: true }),
    onError: () => toast.error('Could not get a new card number — check the connection'),
  });

  const mutation = useMutation({
    mutationFn: async (d: FormData) => {
      try {
        const body = { ...d, date_of_birth: d.date_of_birth || null, loyalty_card_number: (d.loyalty_card_number ?? '').trim() || null };
        const r = customer
          ? await customersApi.update(customer.id, body)
          : await customersApi.create(body);
        const saved = r.data?.data ?? r.data;
        if (saved?.id) await db.customers.put(saved as LocalCustomer);
        return { offline: false };
      } catch (e: any) {
        // The server said no (a card someone else holds, a bad email…): say why, don't queue it.
        if (e?.response?.status === 422) throw e;
        if (customer) {
          await db.customers.put({ ...customer, ...d } as LocalCustomer);
          await db.pendingMutations.add({
            id: makeMutId(), resource: 'customers', action: 'update',
            resourceId: customer.id, payload: d as any, queuedAt: Date.now(), attempts: 0,
          });
        } else {
          const tempId = -(Date.now());
          await db.customers.put({ id: tempId, ...d } as LocalCustomer);
          await db.pendingMutations.add({
            id: makeMutId(), resource: 'customers', action: 'create',
            resourceId: tempId, payload: d as any, queuedAt: Date.now(), attempts: 0,
          });
        }
        return { offline: true };
      }
    },
    onSuccess: (result) => {
      if (result.offline) {
        toast.success(customer ? 'Customer saved offline — will sync when server is back' : 'Customer added offline — will sync when server is back');
      } else {
        toast.success(customer ? 'Customer updated' : 'Customer created');
      }
      qc.invalidateQueries({ queryKey: ['customers'] });
      onClose();
    },
    onError: (e: any) => toast.error(e?.response?.data?.message ?? 'Failed to save customer', { duration: 6000 }),
  });

  const field = 'mt-1 w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500';

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
      <div className="bg-white rounded-lg w-full max-w-md shadow-2xl">
        <div className="flex items-center justify-between p-6 border-b">
          <div>
            <h2 className="text-lg font-bold">{customer ? 'Edit Customer' : 'New Customer'}</h2>
            {!isOnline && (
              <p className="text-xs text-amber-600 flex items-center gap-1 mt-0.5">
                <WifiOff size={11} /> Offline — will sync when server reconnects
              </p>
            )}
          </div>
          <button type="button" onClick={onClose}><X size={20} className="text-gray-400" /></button>
        </div>
        <form onSubmit={handleSubmit((d: FormData) => mutation.mutate(d))} className="p-6 space-y-4">
          <div>
            <label className="text-sm font-medium text-gray-700">Full Name *</label>
            <input {...register('name')} className={field} />
            {errors.name && <p className="text-red-500 text-xs mt-1">Required</p>}
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="text-sm font-medium text-gray-700">Email</label>
              <input type="email" {...register('email')} className={field} />
            </div>
            <div>
              <label className="text-sm font-medium text-gray-700">Phone (WhatsApp)</label>
              <input {...register('phone')} inputMode="tel" placeholder="077 123 4567" className={field} />
            </div>
          </div>
          <div>
            <label className="text-sm font-medium text-gray-700">Address</label>
            <input {...register('address')} className={field} />
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="text-sm font-medium text-gray-700">Credit Limit</label>
              <input type="number" step="0.01" {...register('credit_limit')} className={field} />
            </div>
            <div>
              <label className="text-sm font-medium text-gray-700">Date of birth</label>
              <input type="date" max={new Date().toISOString().slice(0, 10)} {...register('date_of_birth')} className={field} />
            </div>
          </div>
          {loyaltyOn && <>
          <div>
            <label className="text-sm font-medium text-gray-700">Loyalty card</label>
            <div className="mt-1 flex gap-2">
              <input {...register('loyalty_card_number')} onKeyDown={(e) => { if (e.key === 'Enter') e.preventDefault(); }}
                placeholder="Scan or type the card number" className={`${field} !mt-0`} />
              <button type="button" onClick={() => issueCard.mutate()} disabled={issueCard.isPending || !isOnline} title="A number no one has, for a card you print"
                className="px-3 rounded-lg border border-gray-300 text-xs font-semibold text-gray-700 hover:bg-gray-50 disabled:opacity-50 whitespace-nowrap">
                {issueCard.isPending ? <Loader2 size={13} className="animate-spin" /> : 'New number'}
              </button>
              <button type="button" onClick={() => printCard(memberName || 'Member', cardNumber)} disabled={!cardNumber} title="Print the card"
                className="px-3 rounded-lg border border-gray-300 text-gray-700 hover:bg-gray-50 disabled:opacity-40" aria-label="Print the card">
                <Printer size={15} />
              </button>
            </div>
            <p className="text-xs text-gray-400 mt-1">Scanned at the till to find the member and use their points. A lost card? Give them a new number — the old one stops working.</p>
          </div>
          <label className="flex items-start gap-2 text-sm text-gray-700">
            <input type="checkbox" {...register('loyalty_whatsapp')} className="mt-0.5" />
            <span>They agree to WhatsApp messages <span className="block text-xs text-gray-400">Points, rewards and birthday wishes — whichever Settings &gt; Loyalty turns on. Replying STOP turns this off.</span></span>
          </label>
          <label className="flex items-start gap-2 text-sm text-gray-700">
            <input type="checkbox" {...register('loyalty_emails')} className="mt-0.5" />
            <span>Send this customer loyalty emails <span className="block text-xs text-gray-400">Points earned, rewards ready, points about to expire — whichever Settings &gt; Loyalty turns on.</span></span>
          </label>
          </>}
          <div className="flex gap-3 pt-2">
            <button type="button" onClick={onClose} className="flex-1 border border-gray-300 text-gray-700 py-2.5 rounded-md text-sm font-medium hover:bg-gray-50">Cancel</button>
            <button type="submit" disabled={mutation.isPending} className="flex-1 bg-amber-500 hover:bg-amber-600 text-gray-900 font-semibold py-2.5 rounded-md text-sm flex items-center justify-center gap-2 disabled:opacity-60">
              {mutation.isPending && <Loader2 size={14} className="animate-spin" />}
              {customer ? 'Update' : 'Create'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

const NOTIFY_STYLE: Record<string, string> = {
  sent: 'bg-emerald-50 text-emerald-700',
  pending: 'bg-blue-50 text-blue-700',
  skipped: 'bg-gray-100 text-gray-500',
  failed: 'bg-red-50 text-red-700',
};

/** A customer's loyalty: balance and totals, the full ledger, the emails, joining, and adjustments by hand. */
function LoyaltyModal({ customer, onClose }: { customer: any; onClose: () => void }) {
  const qc = useQueryClient();
  const printCard = useCardPrinter();
  const { hasPermission, hasRole } = useAuthStore();
  const mayAdjust = hasRole('admin') || hasPermission('adjust_loyalty');
  const { format: formatAmount } = useCurrencyStore();
  const [page, setPage] = useState(1);
  const [adjustPoints, setAdjustPoints] = useState('');
  const [adjustSign, setAdjustSign] = useState<1 | -1>(1);
  const [reason, setReason] = useState('');
  const [key, setKey] = useState(requestKey);

  const { data, isLoading, isError } = useQuery({
    queryKey: ['customer-loyalty', customer.id, page],
    queryFn: () => loyaltyApi.profile(customer.id, { page, per_page: 15 }).then((r) => r.data?.data),
  });
  const totals = data?.totals;
  const ledger: any[] = data?.ledger?.data ?? [];

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ['customer-loyalty', customer.id] });
    qc.invalidateQueries({ queryKey: ['customers'] });
  };

  const enrol = useMutation({
    mutationFn: () => loyaltyApi.enrol(customer.id),
    onSuccess: (r) => { toast.success(r.data?.message ?? 'Enrolled'); refresh(); },
    onError: (e: any) => toast.error(e?.response?.data?.message ?? 'Could not enrol'),
  });

  const adjust = useMutation({
    mutationFn: () => loyaltyApi.adjust(customer.id, { points: adjustSign * (parseInt(adjustPoints, 10) || 0), reason: reason.trim(), request_key: key }),
    onSuccess: (r) => {
      toast.success(r.data?.message ?? 'Points adjusted');
      setAdjustPoints(''); setReason(''); setKey(requestKey());
      refresh();
    },
    onError: (e: any) => toast.error(e?.response?.data?.message ?? 'Could not adjust the points'),
  });

  const canAdjust = (parseInt(adjustPoints, 10) || 0) > 0 && reason.trim().length >= 3 && !adjust.isPending;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
      <div className="bg-white rounded-lg w-full max-w-3xl shadow-2xl max-h-[90vh] flex flex-col">
        <div className="flex items-start justify-between p-6 border-b flex-shrink-0 gap-4">
          <div>
            <h2 className="text-lg font-bold flex items-center gap-2"><Gift size={18} className="text-pink-500" /> Loyalty — {customer.name}</h2>
            {data && (data.member
              ? <p className="text-sm text-gray-500 mt-0.5">Member since {new Date(data.customer.loyalty_enrolled_at).toLocaleDateString()}{data.next_milestone ? ` · ${(data.next_milestone - totals.balance).toLocaleString()} points to the ${data.next_milestone.toLocaleString()} milestone` : ''}</p>
              : <p className="text-sm text-gray-500 mt-0.5">Not a member of the loyalty programme yet — a phone number and date of birth are needed to join (Edit).</p>)}
            {data && (
              <p className="text-xs text-gray-500 mt-1 flex flex-wrap items-center gap-x-3 gap-y-1">
                <span className="flex items-center gap-1"><CreditCard size={12} /> {data.customer.loyalty_card_number ? <span className="font-mono">{data.customer.loyalty_card_number}</span> : 'No loyalty card'}</span>
                <span className="flex items-center gap-1"><MessageCircle size={12} /> {data.customer.phone || 'No phone'}{data.customer.phone && data.customer.loyalty_whatsapp === false ? ' (WhatsApp off)' : ''}</span>
                {data.customer.date_of_birth && <span>Born {new Date(String(data.customer.date_of_birth).slice(0, 10) + 'T00:00:00').toLocaleDateString([], { day: 'numeric', month: 'long', year: 'numeric' })}</span>}
              </p>
            )}
          </div>
          <div className="flex items-center gap-2">
            {data?.customer?.loyalty_card_number && (
              <button type="button" onClick={() => printCard(data.customer.name, data.customer.loyalty_card_number)} className="border border-gray-300 text-gray-700 text-sm font-semibold px-3 py-2 rounded-md hover:bg-gray-50 flex items-center gap-1.5">
                <Printer size={14} /> Print card
              </button>
            )}
            {data && !data.member && (
              <button type="button" onClick={() => enrol.mutate()} disabled={enrol.isPending} className="bg-pink-600 hover:bg-pink-700 text-white text-sm font-semibold px-4 py-2 rounded-md disabled:opacity-50 flex items-center gap-1.5">
                {enrol.isPending && <Loader2 size={14} className="animate-spin" />} Enrol
              </button>
            )}
            <button type="button" onClick={onClose} aria-label="Close"><X size={20} className="text-gray-400" /></button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-6 space-y-6">
          {isLoading ? (
            <div className="flex justify-center py-8"><Loader2 size={20} className="animate-spin text-pink-500" /></div>
          ) : isError || !data ? (
            <p className="text-sm text-red-600">Couldn't load this customer's points — check the connection to the server.</p>
          ) : (
            <>
              <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
                {[
                  ['Balance', totals.balance.toLocaleString(), data.balance_value != null ? `worth ${formatAmount(data.balance_value)}` : ''],
                  ['Earned', totals.lifetime_earned.toLocaleString(), 'all time'],
                  ['Redeemed', totals.lifetime_redeemed.toLocaleString(), 'all time'],
                  ['Expired', totals.expired.toLocaleString(), ''],
                  ['Adjusted', (totals.manual_adjustments > 0 ? '+' : '') + totals.manual_adjustments.toLocaleString(), 'by hand'],
                ].map(([label, value, hint]) => (
                  <div key={label} className="rounded-md border border-gray-100 bg-gray-50 px-3 py-2">
                    <p className="text-xs text-gray-500">{label}</p>
                    <p className="text-lg font-bold text-gray-900 tabular-nums">{value}</p>
                    {hint && <p className="text-[11px] text-gray-400">{hint}</p>}
                  </div>
                ))}
              </div>

              {data.expiring?.length > 0 && (
                <p className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded px-3 py-2">
                  Expiring: {data.expiring.map((e: any) => `${Number(e.remaining_points).toLocaleString()} on ${new Date(e.expires_at).toLocaleDateString()}`).join(' · ')}
                </p>
              )}

              {mayAdjust && data.member && (
                <div className="rounded-md border border-gray-200 p-4 space-y-3">
                  <p className="text-sm font-semibold text-gray-800">Adjust points</p>
                  <div className="flex flex-wrap gap-2">
                    <div className="flex rounded-md border border-gray-200 overflow-hidden">
                      {([1, -1] as const).map((sign) => (
                        <button key={sign} type="button" onClick={() => setAdjustSign(sign)} className={`px-3 py-2 text-sm font-semibold ${adjustSign === sign ? (sign > 0 ? 'bg-emerald-600 text-white' : 'bg-red-600 text-white') : 'bg-white text-gray-600'}`}>
                          {sign > 0 ? 'Add' : 'Take away'}
                        </button>
                      ))}
                    </div>
                    <input inputMode="numeric" value={adjustPoints} onChange={(e) => setAdjustPoints(e.target.value.replace(/\D/g, ''))} placeholder="Points" className="w-28 border border-gray-300 rounded-md px-3 py-2 text-sm" />
                    <input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Reason (required, kept on the ledger)" maxLength={255} className="flex-1 min-w-[200px] border border-gray-300 rounded-md px-3 py-2 text-sm" />
                    <button type="button" onClick={() => adjust.mutate()} disabled={!canAdjust} className="bg-gray-900 text-white text-sm font-semibold px-4 py-2 rounded-md disabled:opacity-40 flex items-center gap-1.5">
                      {adjust.isPending && <Loader2 size={14} className="animate-spin" />} Save
                    </button>
                  </div>
                  <p className="text-xs text-gray-400">Recorded on the ledger with your name and the reason. A line is never edited afterwards — correct a mistake with another adjustment.</p>
                </div>
              )}

              <div>
                <p className="text-xs font-semibold text-gray-400 uppercase tracking-wide mb-2">Points ledger</p>
                {ledger.length === 0 ? (
                  <p className="text-sm text-gray-400 text-center py-6">No loyalty activity yet</p>
                ) : (
                  <div className="overflow-x-auto border border-gray-100 rounded-md">
                    <table className="w-full text-sm min-w-[640px]">
                      <thead className="bg-gray-50"><tr>{['Date', 'What', 'Receipt', 'Points', 'Balance', 'By', 'Reason'].map((h) => <th key={h} className="px-3 py-2 text-left text-xs font-semibold text-gray-500 uppercase">{h}</th>)}</tr></thead>
                      <tbody className="divide-y divide-gray-100">
                        {ledger.map((t) => (
                          <tr key={t.id}>
                            <td className="px-3 py-2 text-xs text-gray-500 whitespace-nowrap">{new Date(t.created_at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}</td>
                            <td className="px-3 py-2">{LOYALTY_SOURCE_LABEL[t.source] ?? t.type}</td>
                            <td className="px-3 py-2 font-mono text-xs text-gray-500">{t.reference ?? '—'}</td>
                            <td className={`px-3 py-2 font-semibold tabular-nums ${t.points > 0 ? 'text-emerald-600' : 'text-red-600'}`}>{t.points > 0 ? '+' : ''}{Number(t.points).toLocaleString()}</td>
                            <td className="px-3 py-2 tabular-nums text-gray-700">{Number(t.balance_before ?? 0).toLocaleString()} → {Number(t.balance_after).toLocaleString()}</td>
                            <td className="px-3 py-2 text-xs text-gray-500">{t.user?.name ?? (t.source === 'expiry' || t.source === 'birthday' ? 'Automatic' : '—')}{t.branch?.name ? ` · ${t.branch.name}` : ''}</td>
                            <td className="px-3 py-2 text-xs text-gray-500">{t.note ?? ''}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
                <Pagination page={page} lastPage={data.ledger?.last_page ?? 1} from={data.ledger?.from} to={data.ledger?.to} total={data.ledger?.total} onPageChange={setPage} />
              </div>

              {data.notifications?.length > 0 && (
                <div>
                  <p className="text-xs font-semibold text-gray-400 uppercase tracking-wide mb-2 flex items-center gap-1"><Mail size={12} /> Messages</p>
                  <div className="space-y-1">
                    {data.notifications.map((n: any) => (
                      <div key={n.id} className="flex flex-wrap items-center gap-2 text-sm">
                        <span className={`text-xs font-semibold px-2 py-0.5 rounded-full capitalize ${NOTIFY_STYLE[n.status] ?? ''}`}>{n.status === 'sent' && n.read_at ? 'read' : n.status === 'sent' && n.delivered_at ? 'delivered' : n.status}</span>
                        <span className="text-xs font-semibold text-gray-500">{LOYALTY_CHANNEL_LABEL[n.channel] ?? 'Email'}</span>
                        <span className="text-gray-700">{LOYALTY_EVENT_LABEL[n.event] ?? n.event}</span>
                        <span className="text-xs text-gray-400">{new Date(n.created_at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}</span>
                        {n.reason && <span className="text-xs text-gray-400">— {n.reason}</span>}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

export default function CustomersPage() {
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [branchId, setBranchId] = useState('');
  const [modal, setModal] = useState<{ open: boolean; customer?: any }>({ open: false });
  const [loyaltyCustomer, setLoyaltyCustomer] = useState<any>(null);
  const qc = useQueryClient();
  const { format: formatAmount } = useCurrencyStore();
  const loyaltyOn = useLoyaltyOn();

  const { data, isLoading } = useQuery({
    queryKey: ['customers', search, page, branchId],
    queryFn: async () => {
      try {
        const r = await customersApi.list({ search, page, per_page: 20, ...(branchId ? { branch_id: Number(branchId) } : {}) });
        const customers: LocalCustomer[] = r.data?.data?.data ?? r.data?.data ?? [];
        if (customers.length > 0) await db.customers.bulkPut(customers);
        return r.data?.data;
      } catch {
        let cached = await db.customers.toArray();
        if (search) {
          const q = search.toLowerCase();
          cached = cached.filter(c =>
            c.name?.toLowerCase().includes(q) ||
            c.phone?.toLowerCase().includes(q) ||
            c.email?.toLowerCase().includes(q)
          );
        }
        const total = cached.length;
        const perPage = 20;
        const from = (page - 1) * perPage;
        const pageData = cached.slice(from, from + perPage);
        return {
          data: pageData,
          meta: { last_page: Math.ceil(total / perPage) || 1, from: total === 0 ? 0 : from + 1, to: from + pageData.length, total },
        };
      }
    },
    retry: false,
  });

  const deleteMutation = useMutation({
    mutationFn: async (id: number) => {
      try {
        await customersApi.delete(id);
        await db.customers.delete(id);
        return { offline: false };
      } catch {
        if (id < 0) {
          await db.customers.delete(id);
          await db.pendingMutations.where('resource').equals('customers').filter(m => m.resourceId === id).delete();
          return { offline: false };
        }
        await db.customers.delete(id);
        await db.pendingMutations.add({
          id: makeMutId(), resource: 'customers', action: 'delete',
          resourceId: id, payload: {}, queuedAt: Date.now(), attempts: 0,
        });
        return { offline: true };
      }
    },
    onSuccess: (result) => {
      toast.success(result.offline ? 'Customer removed locally — will sync when server is back' : 'Customer deleted');
      qc.invalidateQueries({ queryKey: ['customers'] });
    },
    onError: () => toast.error('Failed to delete customer'),
  });

  const customers = data?.data || [];
  const meta = data?.meta ?? data; // the server sends the paging beside the rows

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">Customers</h1>
          <p className="text-gray-500 text-sm">Manage your customer base</p>
        </div>
        <button type="button" onClick={() => setModal({ open: true })} className="flex items-center gap-2 bg-amber-500 hover:bg-amber-600 text-gray-900 font-semibold px-4 py-2.5 rounded-md text-sm">
          <Plus size={16} /> New Customer
        </button>
      </div>

      <div className="bg-white rounded-md shadow-sm border border-gray-100 overflow-hidden">
        <div className="p-4 border-b border-gray-100 flex flex-wrap gap-3 items-center">
          <div className="relative max-w-sm flex-1 min-w-[200px]">
            <Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
            <input value={search} onChange={(e) => { setSearch(e.target.value); setPage(1); }} placeholder="Search customers..." className="w-full pl-9 pr-4 py-2 border border-gray-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-amber-500" />
          </div>
          <BranchFilter value={branchId} onChange={(v) => { setBranchId(v); setPage(1); }} />
        </div>

        {isLoading ? (
          <div className="flex justify-center py-12"><Loader2 size={28} className="animate-spin text-amber-500" /></div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[720px]">
              <thead className="bg-gray-50">
                <tr>{['Name', 'Email', 'Phone', ...(loyaltyOn ? ['Loyalty Points'] : []), 'Balance', 'Actions'].map(h => (
                  <th key={h} className="px-4 py-3 text-left text-xs font-semibold text-gray-500 uppercase tracking-wider">{h}</th>
                ))}</tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {customers.length === 0 ? (
                  <tr><td colSpan={loyaltyOn ? 6 : 5} className="text-center py-12 text-gray-400"><Users size={32} className="mx-auto mb-2" /><p>No customers found</p></td></tr>
                ) : customers.map((c: any) => (
                  <tr key={c.id} className={`hover:bg-gray-50 ${c.id < 0 ? 'bg-amber-50' : ''}`}>
                    <td className="px-4 py-3 text-sm font-medium text-gray-900">
                      {c.name}
                      {c.id < 0 && <span className="ml-2 text-xs text-amber-600 inline-flex items-center gap-0.5"><WifiOff size={9} /> pending</span>}
                    </td>
                    <td className="px-4 py-3 text-sm text-gray-600">{c.email || '-'}</td>
                    <td className="px-4 py-3 text-sm text-gray-600">{c.phone || '-'}</td>
                    {loyaltyOn && <td className="px-4 py-3 text-sm">
                      <button
                        type="button"
                        onClick={() => setLoyaltyCustomer(c)}
                        className="flex items-center gap-1 text-amber-600 font-medium hover:text-amber-700 hover:underline"
                        title="Loyalty points, history and emails"
                      >
                        <Gift size={12} /> {c.loyalty_enrolled_at || c.loyalty_points ? `${Number(c.loyalty_points || 0).toLocaleString()} pts` : <span className="text-gray-400 font-normal">Not a member</span>}
                      </button>
                    </td>}
                    <td className="px-4 py-3 text-sm text-gray-600">{formatAmount(parseFloat(c.balance || 0))}</td>
                    <td className="px-4 py-3">
                      <RowActionsMenu
                        actions={[
                          { label: 'Edit', icon: <Edit size={14} />, onClick: () => setModal({ open: true, customer: c }) },
                          { label: 'Delete', icon: <Trash2 size={14} />, danger: true, onClick: () => { if (confirm(`Delete ${c.name}?`)) deleteMutation.mutate(c.id); } },
                        ]}
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <Pagination page={page} lastPage={meta?.last_page ?? 1} from={meta?.from} to={meta?.to} total={meta?.total} onPageChange={setPage} />
      </div>

      {modal.open && <CustomerModal customer={modal.customer} onClose={() => setModal({ open: false })} />}
      {loyaltyCustomer && <LoyaltyModal customer={loyaltyCustomer} onClose={() => setLoyaltyCustomer(null)} />}
    </div>
  );
}
