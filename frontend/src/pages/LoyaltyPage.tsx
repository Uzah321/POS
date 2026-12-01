import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Bar, BarChart, CartesianGrid, Legend, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { Award, Download, Loader2, Mail, RefreshCw, Search, Target, Trophy } from 'lucide-react';
import toast from 'react-hot-toast';
import { loyaltyApi } from '../api';
import BranchFilter from '../components/BranchFilter';
import Pagination from '../components/ui/Pagination';
import { useCurrencyStore } from '../stores/currencyStore';
import { exportToExcelMultiSheet } from '../utils/excel';
import { LOYALTY_CHANNEL_LABEL, LOYALTY_EVENT_LABEL, LOYALTY_SOURCE_LABEL } from '../lib/loyalty';

// Categorical slots 1 and 2 (validated: CVD ΔE 26.6, normal 35.2). Orange is
// under 3:1 on white, so the chart keeps its legend, tooltip and the table below.
const ISSUED = '#257de0';
const REDEEMED = '#f47230';

const today = () => new Date().toISOString().slice(0, 10);
const daysAgo = (n: number) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
const n = (v: unknown) => Number(v ?? 0).toLocaleString();

const STATUS_STYLE: Record<string, string> = {
  sent: 'bg-emerald-50 text-emerald-700', pending: 'bg-blue-50 text-blue-700',
  skipped: 'bg-gray-100 text-gray-500', failed: 'bg-red-50 text-red-700',
};

/** The loyalty programme at a glance: members, points issued and spent, what's still owed, who's close to a reward. */
export default function LoyaltyPage() {
  const qc = useQueryClient();
  const { format } = useCurrencyStore();
  const [from, setFrom] = useState(daysAgo(29));
  const [to, setTo] = useState(today());
  const [branchId, setBranchId] = useState('');
  const [source, setSource] = useState('');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [exporting, setExporting] = useState(false);
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const params = { date_from: from, date_to: to, tz, ...(branchId ? { branch_id: Number(branchId) } : {}) };

  const { data, isLoading, isError } = useQuery({
    queryKey: ['loyalty-dashboard', params],
    queryFn: () => loyaltyApi.dashboard(params).then((r) => r.data?.data),
  });
  const { data: activity, isFetching: activityLoading } = useQuery({
    queryKey: ['loyalty-activity', params, source, search, page],
    queryFn: () => loyaltyApi.activity({ ...params, source: source || undefined, search: search || undefined, page, per_page: 20 }).then((r) => r.data?.data),
  });
  const { data: failed } = useQuery({
    queryKey: ['loyalty-failed-emails', params],
    queryFn: () => loyaltyApi.notifications({ ...params, status: 'failed', per_page: 10 }).then((r) => r.data?.data),
  });

  const retry = useMutation({
    mutationFn: (id: number) => loyaltyApi.retryNotification(id),
    onSuccess: (r) => { toast.success(r.data?.message ?? 'Sent'); qc.invalidateQueries({ queryKey: ['loyalty-failed-emails'] }); qc.invalidateQueries({ queryKey: ['loyalty-dashboard'] }); },
    onError: (e: any) => toast.error(e?.response?.data?.message ?? 'It failed again'),
  });

  const s = data?.summary;
  const settings = data?.settings;
  const valueOn = !!settings?.redemption_enabled;

  const exportAll = async () => {
    if (!data) return;
    setExporting(true);
    try {
      const all = await loyaltyApi.activity({ ...params, per_page: 5000 }).then((r) => r.data?.data?.data ?? []);
      exportToExcelMultiSheet([
        { name: 'Summary', rows: [
          ['Loyalty', settings?.programme_name ?? ''], ['From', data.from], ['To', data.to], [],
          ['Members', s.members], ['New members', s.new_members], ['Active members', s.active_members],
          ['Points issued', s.points_issued], ['Points taken back (voids/refunds)', s.points_reversed],
          ['Points redeemed', s.points_redeemed], ['Value redeemed', s.redeemed_value], ['Points expired', s.points_expired],
          ['Outstanding points', s.outstanding_points], ['Outstanding value', s.liability_value],
        ] },
        { name: 'Daily', rows: [['Date', 'Issued', 'Redeemed'], ...data.daily.map((d: any) => [d.date, d.issued, d.redeemed])] },
        { name: 'Top customers', rows: [['Customer', 'Phone', 'Points earned', 'Purchases', 'Spend', 'Balance'], ...data.top_customers.map((c: any) => [c.name, c.phone, c.points_earned, c.purchases, c.spend, c.balance])] },
        { name: 'Near a milestone', rows: [['Customer', 'Phone', 'Email', 'Balance', 'Next milestone', 'Points needed'], ...data.approaching_milestones.map((c: any) => [c.name, c.phone, c.email, c.balance, c.next_milestone, c.points_needed])] },
        { name: 'Ledger', rows: [['Date', 'Customer', 'Phone', 'What', 'Receipt', 'Points', 'Balance before', 'Balance after', 'Branch', 'By', 'Reason'],
          ...all.map((t: any) => [t.created_at, t.customer?.name, t.customer?.phone, LOYALTY_SOURCE_LABEL[t.source] ?? t.type, t.reference, t.points, t.balance_before, t.balance_after, t.branch?.name, t.user?.name, t.note])] },
      ], `loyalty-${data.from}-to-${data.to}`);
    } catch {
      toast.error('Could not export — check the connection');
    } finally {
      setExporting(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-gray-900 flex items-center gap-2"><Award size={22} className="text-pink-500" /> Loyalty</h1>
          <p className="text-gray-500 text-sm">{settings?.programme_name ?? 'Loyalty programme'} — members, points and rewards</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <input type="date" value={from} max={to} onChange={(e) => { setFrom(e.target.value); setPage(1); }} aria-label="From" className="border border-gray-200 rounded-lg px-3 py-2 text-sm" />
          <span className="text-gray-400 text-sm">to</span>
          <input type="date" value={to} min={from} onChange={(e) => { setTo(e.target.value); setPage(1); }} aria-label="To" className="border border-gray-200 rounded-lg px-3 py-2 text-sm" />
          <BranchFilter value={branchId} onChange={(v) => { setBranchId(v); setPage(1); }} />
          <button type="button" onClick={exportAll} disabled={!data || exporting} className="inline-flex items-center gap-2 bg-emerald-600 hover:bg-emerald-700 text-white font-semibold px-4 py-2 rounded-md text-sm disabled:opacity-50">
            {exporting ? <Loader2 size={15} className="animate-spin" /> : <Download size={15} />} Export
          </button>
        </div>
      </div>

      {settings && !settings.enabled && (
        <p className="text-sm text-amber-800 bg-amber-50 border border-amber-200 rounded-md px-4 py-3">
          The loyalty programme is switched off, so no points are being earned or redeemed. <Link to="/settings#loyalty" className="font-semibold underline">Settings &gt; Loyalty</Link>
        </p>
      )}

      {isLoading ? (
        <div className="flex justify-center py-16"><Loader2 size={28} className="animate-spin text-pink-500" /></div>
      ) : isError || !data ? (
        <p className="text-sm text-red-600">Couldn't load the loyalty figures — check the connection to the server.</p>
      ) : (
        <>
          <div className="grid grid-cols-2 lg:grid-cols-5 gap-4">
            {[
              ['Members', n(s.members), `${n(s.new_members)} joined · ${n(s.active_members)} active`],
              ['Points issued', n(s.points_issued), s.points_reversed ? `${n(s.points_reversed)} taken back by voids/refunds` : 'in this period'],
              ['Points redeemed', n(s.points_redeemed), valueOn || s.redeemed_value ? `${format(s.redeemed_value)} off bills` : 'in this period'],
              ['Outstanding points', n(s.outstanding_points), valueOn ? `${format(s.liability_value)} owed to customers` : 'held by members now'],
              ['Points expired', n(s.points_expired), 'in this period'],
            ].map(([label, value, hint]) => (
              <div key={label} className="bg-white rounded-md p-5 shadow-sm border border-gray-100">
                <p className="text-sm text-gray-500">{label}</p>
                <p className="text-2xl font-bold text-gray-900 mt-1 tabular-nums">{value}</p>
                <p className="text-xs text-gray-400 mt-1">{hint}</p>
              </div>
            ))}
          </div>

          <div className="bg-white rounded-md p-5 shadow-sm border border-gray-100">
            <h3 className="font-semibold text-gray-800 mb-4">Points issued and redeemed, by day</h3>
            {data.daily.length === 0 ? (
              <p className="text-sm text-gray-400 text-center py-10">No points moved in this period.</p>
            ) : (
              <ResponsiveContainer width="100%" height={260}>
                <BarChart data={data.daily} barGap={2} barCategoryGap="20%">
                  <CartesianGrid vertical={false} stroke="#f3f4f6" />
                  <XAxis dataKey="date" tick={{ fontSize: 11, fill: '#6b7280' }} tickFormatter={(v) => String(v).slice(5)} axisLine={{ stroke: '#e5e7eb' }} tickLine={false} />
                  <YAxis tick={{ fontSize: 11, fill: '#6b7280' }} axisLine={false} tickLine={false} allowDecimals={false} width={48} />
                  <Tooltip cursor={{ fill: '#f9fafb' }} formatter={(v, name) => [Number(v).toLocaleString() + ' points', name]} labelFormatter={(l) => new Date(String(l)).toLocaleDateString([], { dateStyle: 'medium' })} />
                  <Legend iconType="square" wrapperStyle={{ fontSize: 12, color: '#374151' }} />
                  <Bar dataKey="issued" name="Issued" fill={ISSUED} radius={[4, 4, 0, 0]} maxBarSize={18} />
                  <Bar dataKey="redeemed" name="Redeemed" fill={REDEEMED} radius={[4, 4, 0, 0]} maxBarSize={18} />
                </BarChart>
              </ResponsiveContainer>
            )}
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div className="bg-white rounded-md p-5 shadow-sm border border-gray-100">
              <h3 className="font-semibold text-gray-800 mb-3 flex items-center gap-2"><Trophy size={16} className="text-amber-500" /> Top customers this period</h3>
              {data.top_customers.length === 0 ? <p className="text-sm text-gray-400">No points earned in this period.</p> : (
                <table className="w-full text-sm">
                  <thead><tr className="text-xs text-gray-500 uppercase">{['Customer', 'Earned', 'Purchases', 'Balance'].map((h) => <th key={h} className="text-left py-1.5 font-semibold">{h}</th>)}</tr></thead>
                  <tbody className="divide-y divide-gray-50">
                    {data.top_customers.map((c: any) => (
                      <tr key={c.id}><td className="py-1.5">{c.name}<span className="text-xs text-gray-400 ml-1">{c.phone}</span></td><td className="tabular-nums">{n(c.points_earned)}</td><td className="tabular-nums">{n(c.purchases)}</td><td className="tabular-nums">{n(c.balance)}</td></tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
            <div className="bg-white rounded-md p-5 shadow-sm border border-gray-100">
              <h3 className="font-semibold text-gray-800 mb-3 flex items-center gap-2"><Target size={16} className="text-pink-500" /> Close to a milestone</h3>
              {data.approaching_milestones.length === 0 ? <p className="text-sm text-gray-400">No member is within a fifth of their next milestone{settings?.milestones?.length ? '' : ' (no milestones set)'}.</p> : (
                <table className="w-full text-sm">
                  <thead><tr className="text-xs text-gray-500 uppercase">{['Customer', 'Balance', 'Milestone', 'Needs'].map((h) => <th key={h} className="text-left py-1.5 font-semibold">{h}</th>)}</tr></thead>
                  <tbody className="divide-y divide-gray-50">
                    {data.approaching_milestones.map((c: any) => (
                      <tr key={c.id}><td className="py-1.5">{c.name}<span className="text-xs text-gray-400 ml-1">{c.phone ?? c.email}</span></td><td className="tabular-nums">{n(c.balance)}</td><td className="tabular-nums">{n(c.next_milestone)}</td><td className="tabular-nums font-semibold text-pink-600">{n(c.points_needed)}</td></tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </div>

          <div className="bg-white rounded-md p-5 shadow-sm border border-gray-100">
            <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
              <h3 className="font-semibold text-gray-800 flex items-center gap-2"><Mail size={16} className="text-blue-500" /> Messages this period (WhatsApp and email)</h3>
              <div className="flex flex-wrap gap-2">
                {['sent', 'pending', 'skipped', 'failed'].map((st) => (
                  <span key={st} className={`text-xs font-semibold px-2.5 py-1 rounded-full capitalize ${STATUS_STYLE[st]}`}>{st}: {n(data.emails?.[st])}</span>
                ))}
              </div>
            </div>
            {(failed?.data ?? []).length > 0 ? (
              <div className="space-y-1.5">
                {failed.data.map((f: any) => (
                  <div key={f.id} className="flex flex-wrap items-center gap-2 text-sm">
                    <span className="text-gray-800">{f.customer?.name}</span>
                    <span className="text-xs text-gray-400">{LOYALTY_CHANNEL_LABEL[f.channel] ?? 'Email'} · {LOYALTY_EVENT_LABEL[f.event] ?? f.event} · {f.channel === 'whatsapp' ? (f.phone ? `+${f.phone}` : '') : f.email}</span>
                    <span className="text-xs text-red-600 flex-1 min-w-[200px] truncate" title={f.reason}>{f.reason}</span>
                    <button type="button" onClick={() => retry.mutate(f.id)} disabled={retry.isPending} className="text-xs font-semibold text-blue-600 hover:underline inline-flex items-center gap-1"><RefreshCw size={12} /> Send again</button>
                  </div>
                ))}
              </div>
            ) : <p className="text-xs text-gray-400">Skipped messages had no phone number or email address, an opted-out customer, or WhatsApp / email not set up (Settings). Failed ones are tried again automatically.</p>}
          </div>
        </>
      )}

      <div className="bg-white rounded-md shadow-sm border border-gray-100 overflow-hidden">
        <div className="p-4 border-b border-gray-100 flex flex-wrap gap-3 items-center">
          <h3 className="font-semibold text-gray-800 mr-auto">Points ledger</h3>
          <div className="relative">
            <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
            <input value={search} onChange={(e) => { setSearch(e.target.value); setPage(1); }} placeholder="Customer, phone or receipt" className="pl-9 pr-3 py-2 border border-gray-200 rounded-lg text-sm w-60" />
          </div>
          <select value={source} onChange={(e) => { setSource(e.target.value); setPage(1); }} className="border border-gray-200 rounded-lg px-3 py-2 text-sm">
            <option value="">Everything</option>
            {Object.entries(LOYALTY_SOURCE_LABEL).filter(([k]) => k !== 'legacy').map(([k, label]) => <option key={k} value={k}>{label}</option>)}
          </select>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-sm min-w-[900px]">
            <thead className="bg-gray-50"><tr>{['Date', 'Customer', 'What', 'Receipt', 'Points', 'Balance', 'Branch', 'By', 'Reason'].map((h) => <th key={h} className="px-4 py-2 text-left text-xs font-semibold text-gray-500 uppercase">{h}</th>)}</tr></thead>
            <tbody className="divide-y divide-gray-100">
              {activityLoading && !activity ? (
                <tr><td colSpan={9} className="text-center py-10"><Loader2 size={20} className="animate-spin text-pink-500 inline" /></td></tr>
              ) : (activity?.data ?? []).length === 0 ? (
                <tr><td colSpan={9} className="text-center py-10 text-gray-400">No points moved in this period</td></tr>
              ) : activity.data.map((t: any) => (
                <tr key={t.id} className="hover:bg-gray-50">
                  <td className="px-4 py-2 text-xs text-gray-500 whitespace-nowrap">{new Date(t.created_at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}</td>
                  <td className="px-4 py-2">{t.customer?.name}</td>
                  <td className="px-4 py-2">{LOYALTY_SOURCE_LABEL[t.source] ?? t.type}</td>
                  <td className="px-4 py-2 font-mono text-xs text-gray-500">{t.reference ?? '—'}</td>
                  <td className={`px-4 py-2 font-semibold tabular-nums ${t.points > 0 ? 'text-emerald-600' : 'text-red-600'}`}>{t.points > 0 ? '+' : ''}{n(t.points)}</td>
                  <td className="px-4 py-2 tabular-nums text-gray-600">{n(t.balance_before)} → {n(t.balance_after)}</td>
                  <td className="px-4 py-2 text-xs text-gray-500">{t.branch?.name ?? '—'}</td>
                  <td className="px-4 py-2 text-xs text-gray-500">{t.user?.name ?? 'Automatic'}</td>
                  <td className="px-4 py-2 text-xs text-gray-500">{t.note ?? ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <Pagination page={page} lastPage={activity?.last_page ?? 1} from={activity?.from} to={activity?.to} total={activity?.total} onPageChange={setPage} />
      </div>
    </div>
  );
}
