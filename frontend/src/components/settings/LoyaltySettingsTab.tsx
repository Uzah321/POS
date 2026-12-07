import { useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Award, Calculator, Coins, Gift, MapPin, MessageCircle, Milestone, Search, Sparkles, X } from 'lucide-react';
import { branchesApi, brandsApi, categoriesApi, loyaltyApi, productsApi } from '../../api';
import { useCurrencyStore } from '../../stores/currencyStore';
import { Field, Section, Toggle, ToggleRow } from './SettingsUI';
import { field, isOn } from './settingsValues';

/** What each loyalty setting is when it's never been saved — the same as LoyaltySettings::DEFAULTS on the server. */
const DEFAULTS: Record<string, string> = {
  loyalty_enabled: 'false', loyalty_programme_name: 'Rewards', loyalty_auto_enrol: 'false',
  loyalty_earn_method: 'spend', loyalty_spend_threshold: '10', loyalty_spend_points: '1',
  loyalty_percentage_rate: '10', loyalty_points_per_currency: '1', loyalty_rounding: 'down',
  loyalty_min_purchase: '0', loyalty_exclude_tax: 'false', loyalty_earn_on_points_paid: 'false',
  loyalty_eligible_branches: '', loyalty_eligible_categories: '', loyalty_eligible_brands: '', loyalty_eligible_products: '',
  loyalty_redemption_enabled: 'false', loyalty_point_value: '0.01', loyalty_min_redeem_points: '0',
  loyalty_max_redeem_points: '0', loyalty_max_redeem_percent: '100', loyalty_card_required: 'false',
  loyalty_expiry_months: '0', loyalty_expiry_warning_days: '14', loyalty_welcome_points: '0', loyalty_birthday_points: '0',
  loyalty_milestones: '100,250,500,1000',
  loyalty_email_earned: 'false', loyalty_email_milestone: 'false', loyalty_email_redeemed: 'false',
  loyalty_email_expiry: 'false', loyalty_email_welcome: 'false', loyalty_email_birthday: 'false',
  loyalty_whatsapp_earned: 'false', loyalty_whatsapp_milestone: 'false', loyalty_whatsapp_redeemed: 'false',
  loyalty_whatsapp_expiry: 'false', loyalty_whatsapp_welcome: 'false', loyalty_whatsapp_birthday: 'false',
};

/** The messages a member can get; each goes by WhatsApp (loyalty_whatsapp_<key>) and/or email (loyalty_email_<key>). */
const MESSAGE_EVENTS: Array<{ key: string; label: string; description: string }> = [
  { key: 'birthday', label: 'Birthday wishes', description: 'On the member\'s birthday, with the birthday bonus if there is one (sent in the morning).' },
  { key: 'welcome', label: 'Welcome', description: 'When a customer joins, with their welcome bonus if there is one.' },
  { key: 'earned', label: 'Points earned', description: 'After each purchase that earns points: the receipt, the points, and the new balance.' },
  { key: 'redeemed', label: 'Points redeemed', description: 'When points pay for a purchase — by the ways the points-earned message doesn\'t go.' },
  { key: 'milestone', label: 'Milestone reached', description: 'When the balance reaches a milestone below — tells them their rewards are ready. No points are taken.' },
  { key: 'expiry', label: 'Points about to expire', description: 'Once, ahead of points expiring (see the warning days above).' },
];

const ids = (v: string | undefined) => (v ?? '').split(',').map((x) => parseInt(x, 10)).filter((n) => n > 0);

function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

export default function LoyaltySettingsTab({ values, edit, onOpenEmail, onOpenWhatsApp }: {
  values: Record<string, string>;
  edit: (changes: Record<string, string | boolean>) => void;
  onOpenEmail: () => void;
  onOpenWhatsApp: () => void;
}) {
  const { format, activeCurrency } = useCurrencyStore();
  const get = (k: string) => (values[k] != null && values[k] !== '' ? values[k] : DEFAULTS[k] ?? '');
  const raw = (k: string) => values[k] ?? '';
  const set = (k: string) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => edit({ [k]: e.target.value });
  const enabled = isOn(get('loyalty_enabled'));
  const method = get('loyalty_earn_method');
  const redemption = isOn(get('loyalty_redemption_enabled'));
  const otherCurrency = activeCurrency && activeCurrency.code !== 'USD';
  /** The amount (USD, as prices are kept) in the till's currency, when that's another one. */
  const inTill = (usd: string) => (otherCurrency && parseFloat(usd) > 0 ? ` = ${format(parseFloat(usd))}` : '');

  // The live preview: a sample purchase worked out by the server, with these
  // rules (saved or not). It also says what's wrong with them before saving.
  const [sample, setSample] = useState('50');
  const loyaltyValues = useMemo(
    () => Object.fromEntries(Object.keys(DEFAULTS).map((k) => [k, get(k)])),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [values],
  );
  const previewArgs = useDebounced({ amount: parseFloat(sample) || 0, settings: loyaltyValues }, 350);
  const { data: preview, isFetching: previewing } = useQuery({
    queryKey: ['loyalty-preview', previewArgs],
    queryFn: () => loyaltyApi.preview(previewArgs).then((r) => r.data?.data),
    staleTime: 30000,
  });
  const errors: Record<string, string> = preview?.errors ?? {};

  return (
    <div className="space-y-6">
      <Section icon={Award} title="Loyalty Programme" bodyClassName="px-6 py-2">
        <ToggleRow
          label="Enable loyalty"
          description="Off: the till and Customers page show no loyalty, nothing is earned or redeemed, and no loyalty messages go — points already held stay as they are. Switch it on, set it up below, and Save Changes."
          checked={enabled}
          onChange={(v) => edit({ loyalty_enabled: v })}
        />
        {!enabled && (
          <p className="mb-4 text-xs text-gray-600 bg-gray-50 border border-gray-200 rounded px-3 py-2">
            Loyalty is off. Switch on <b>Enable loyalty</b> to set up how points are earned and used, cards, and the messages members get.
          </p>
        )}
        {enabled && (
        <div className="grid grid-cols-1 lg:grid-cols-2 lg:gap-x-10 lg:items-center">
          <div className="py-4">
            <Field label="Programme name" help="Shown at the till, on receipts and in emails — like “Moyo Rewards”." error={errors.loyalty_programme_name}>
              <input value={raw('loyalty_programme_name')} onChange={set('loyalty_programme_name')} placeholder="Rewards" maxLength={60} className={field} />
            </Field>
          </div>
          <ToggleRow
            label="Join on first purchase"
            description="Off (recommended): a customer joins only when signed up at the till or on the Customers page — with their phone number, date of birth and loyalty card. On: any customer picked at the till joins with their first purchase, even without those."
            checked={isOn(get('loyalty_auto_enrol'))}
            onChange={(v) => edit({ loyalty_auto_enrol: v })}
          />
        </div>
        )}
      </Section>

      {enabled && (
      // Two to a row on a wide screen, in the order they stack on a narrow one.
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-6 items-start">

      <Section icon={Coins} title="Earning Points" bodyClassName="p-6 space-y-5">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          {[
            { key: 'spend', title: 'Per amount spent', example: 'Every $10.00 spent earns 1 point' },
            { key: 'percentage', title: 'Percentage of the spend', example: '10% of the spend becomes points' },
          ].map((m) => (
            <button key={m.key} type="button" onClick={() => edit({ loyalty_earn_method: m.key })}
              className={`text-left rounded-lg border-2 px-4 py-3 transition-colors ${method === m.key ? 'border-blue-500 bg-blue-50' : 'border-gray-200 hover:border-gray-300'}`}>
              <p className={`text-sm font-semibold ${method === m.key ? 'text-blue-700' : 'text-gray-800'}`}>{m.title}</p>
              <p className="text-xs text-gray-500 mt-0.5">{m.example}</p>
            </button>
          ))}
        </div>

        {method === 'spend' ? (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <Field label="For every (amount spent, $)" help={`Each full amount spent earns the points beside it — spending 25.00 at 10.00 earns 2 lots.${inTill(get('loyalty_spend_threshold'))}`} error={errors.loyalty_spend_threshold}>
              <input type="number" min="0.01" step="0.01" inputMode="decimal" value={raw('loyalty_spend_threshold')} onChange={set('loyalty_spend_threshold')} placeholder={DEFAULTS.loyalty_spend_threshold} className={field} />
            </Field>
            <Field label="Points awarded" help="Whole points for each full amount spent." error={errors.loyalty_spend_points}>
              <input type="number" min="1" step="1" inputMode="numeric" value={raw('loyalty_spend_points')} onChange={set('loyalty_spend_points')} placeholder="1" className={field} />
            </Field>
          </div>
        ) : (
          <div className="space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
              <Field label="Percentage of the spend (%)" help="How much of what's spent turns into reward value." error={errors.loyalty_percentage_rate}>
                <input type="number" min="0" max="100" step="any" inputMode="decimal" value={raw('loyalty_percentage_rate')} onChange={set('loyalty_percentage_rate')} placeholder="10" className={field} />
              </Field>
              <Field label="Points per 1.00 of that value" help="The conversion: 1 gives 1 point per 1.00; 100 gives 1 point per cent." error={errors.loyalty_points_per_currency}>
                <input type="number" min="0" step="any" inputMode="decimal" value={raw('loyalty_points_per_currency')} onChange={set('loyalty_points_per_currency')} placeholder="1" className={field} />
              </Field>
              <Field label="Rounding" help="Points are whole numbers.">
                <select value={get('loyalty_rounding')} onChange={set('loyalty_rounding')} className={field}>
                  <option value="down">Down (2.9 → 2)</option>
                  <option value="nearest">Nearest (2.5 → 3)</option>
                  <option value="up">Up (2.1 → 3)</option>
                </select>
              </Field>
            </div>
            <p className="text-xs text-gray-500 bg-gray-50 border border-gray-100 rounded px-3 py-2">
              This percentage is how much of a purchase becomes points — it isn't a discount. What a point takes off a bill when it's spent is set under Redeeming Points below; the preview shows what the two together give back.
            </p>
          </div>
        )}

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <Field label="Minimum qualifying purchase ($)" help={`A purchase below this earns no points. 0 = any amount.${inTill(get('loyalty_min_purchase'))}`} error={errors.loyalty_min_purchase}>
            <input type="number" min="0" step="0.01" inputMode="decimal" value={raw('loyalty_min_purchase')} onChange={set('loyalty_min_purchase')} placeholder="0" className={field} />
          </Field>
        </div>
        <div className="-my-2">
          <ToggleRow label="Leave tax out" description="Points are earned on the amount before VAT (your prices include it). Off: on the full price paid." checked={isOn(get('loyalty_exclude_tax'))} onChange={(v) => edit({ loyalty_exclude_tax: v })} />
          <ToggleRow label="Earn on the part paid with points" description="Off: the share of a purchase paid with points earns nothing — only what's paid in cash, card, mobile money and so on." checked={isOn(get('loyalty_earn_on_points_paid'))} onChange={(v) => edit({ loyalty_earn_on_points_paid: v })} />
        </div>
        <p className="text-xs text-gray-400">Points are always worked out on what's paid after discounts. A voided sale earns nothing; a refund takes back its share.</p>
      </Section>

      <Section icon={MapPin} title="Where and On What" bodyClassName="p-6 space-y-5">
        <EligibleBranches value={get('loyalty_eligible_branches')} onChange={(v) => edit({ loyalty_eligible_branches: v })} error={errors.loyalty_eligible_branches} />
        <p className="text-xs text-gray-500 -mb-2">Products that earn points — leave all three empty for every product. Picking any means only those earn.</p>
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <EligibleList label="Categories" queryKey="loyalty-categories" load={() => categoriesApi.list({ business_type: 'all' }).then((r) => r.data?.data ?? [])}
            value={get('loyalty_eligible_categories')} onChange={(v) => edit({ loyalty_eligible_categories: v })} error={errors.loyalty_eligible_categories} />
          <EligibleList label="Brands" queryKey="loyalty-brands" load={() => brandsApi.list().then((r) => r.data?.data ?? [])}
            value={get('loyalty_eligible_brands')} onChange={(v) => edit({ loyalty_eligible_brands: v })} error={errors.loyalty_eligible_brands} />
        </div>
        <EligibleProducts value={get('loyalty_eligible_products')} onChange={(v) => edit({ loyalty_eligible_products: v })} error={errors.loyalty_eligible_products} />
      </Section>

      <Section icon={Gift} title="Redeeming Points" bodyClassName="px-6 py-2">
        <ToggleRow label="Let customers pay with points" description="At the till, the cashier picks the customer and how many points to use; the rest is paid as usual. Needs the redeem_loyalty permission (Users & Roles)." checked={redemption} onChange={(v) => edit({ loyalty_redemption_enabled: v })} />
        <div className="py-4 grid grid-cols-1 sm:grid-cols-2 gap-4">
          <Field label="What one point is worth ($)" help={`Taken off the bill per point — 0.01 makes 100 points worth 1.00.${inTill(get('loyalty_point_value'))}`} error={errors.loyalty_point_value}>
            <input type="number" min="0" step="any" inputMode="decimal" value={raw('loyalty_point_value')} onChange={set('loyalty_point_value')} placeholder="0.01" className={field} />
          </Field>
          <Field label="Minimum points to redeem" help="The fewest points used at a time. 0 = any." error={errors.loyalty_min_redeem_points}>
            <input type="number" min="0" step="1" inputMode="numeric" value={raw('loyalty_min_redeem_points')} onChange={set('loyalty_min_redeem_points')} placeholder="0" className={field} />
          </Field>
          <Field label="Most points per sale" help="0 = no limit." error={errors.loyalty_max_redeem_points}>
            <input type="number" min="0" step="1" inputMode="numeric" value={raw('loyalty_max_redeem_points')} onChange={set('loyalty_max_redeem_points')} placeholder="0" className={field} />
          </Field>
          <Field label="Most of a sale points can pay (%)" help="100 = the whole bill." error={errors.loyalty_max_redeem_percent}>
            <input type="number" min="1" max="100" step="any" inputMode="decimal" value={raw('loyalty_max_redeem_percent')} onChange={set('loyalty_max_redeem_percent')} placeholder="100" className={field} />
          </Field>
        </div>
        <ToggleRow
          label="Points need the loyalty card"
          description="The cashier scans the member's card before their points can pay — so no one can spend points just by knowing a name or phone number. Members without a card can't redeem until they get one (Customers page)."
          checked={isOn(get('loyalty_card_required'))}
          onChange={(v) => edit({ loyalty_card_required: v })}
        />
      </Section>

      <div className="space-y-6 min-w-0">
      <Section icon={Sparkles} title="Bonuses and Expiry" bodyClassName="p-6 grid grid-cols-1 sm:grid-cols-2 gap-4">
        <Field label="Welcome bonus (points)" help="Given once, when a customer joins. 0 = none." error={errors.loyalty_welcome_points}>
          <input type="number" min="0" step="1" inputMode="numeric" value={raw('loyalty_welcome_points')} onChange={set('loyalty_welcome_points')} placeholder="0" className={field} />
        </Field>
        <Field label="Birthday bonus (points)" help="Given each year on the member's birthday. 0 = none — the birthday wishes below still go." error={errors.loyalty_birthday_points}>
          <input type="number" min="0" step="1" inputMode="numeric" value={raw('loyalty_birthday_points')} onChange={set('loyalty_birthday_points')} placeholder="0" className={field} />
        </Field>
        <Field label="Points expire after (months)" help="Counted from when they're earned; 0 = never. A change applies to points earned from then on." error={errors.loyalty_expiry_months}>
          <input type="number" min="0" max="120" step="1" inputMode="numeric" value={raw('loyalty_expiry_months')} onChange={set('loyalty_expiry_months')} placeholder="0" className={field} />
        </Field>
        <Field label="Warn before expiry (days)" help="The expiry message goes this many days ahead." error={errors.loyalty_expiry_warning_days}>
          <input type="number" min="0" max="365" step="1" inputMode="numeric" value={raw('loyalty_expiry_warning_days')} onChange={set('loyalty_expiry_warning_days')} placeholder="14" className={field} />
        </Field>
      </Section>

      <Section icon={Milestone} title="Redemption Milestones" bodyClassName="p-6 space-y-3">
        <Field label="Milestones (points)" help="When a balance reaches one, the customer is told their rewards are ready to use (if that message is on). Nothing is taken from their balance." error={errors.loyalty_milestones}>
          <input value={raw('loyalty_milestones')} onChange={set('loyalty_milestones')} placeholder="100, 250, 500, 1000" className={field} />
        </Field>
        {redemption && parseFloat(get('loyalty_point_value')) > 0 && (
          <div className="flex flex-wrap gap-2">
            {ids(get('loyalty_milestones').replace(/\s/g, '')).map((m) => (
              <span key={m} className="text-xs font-semibold px-2.5 py-1 rounded-full bg-pink-50 text-pink-700">
                {m.toLocaleString()} pts = {format(Math.round(m * parseFloat(get('loyalty_point_value')) * 100) / 100)}
              </span>
            ))}
          </div>
        )}
      </Section>
      </div>

      <Section icon={MessageCircle} title="Messages to Customers" bodyClassName="px-6 py-2">
        {!(values.whatsapp_phone_number_id && values.whatsapp_access_token_set === 'true') && (
          <p className="mt-3 text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded px-3 py-2">
            WhatsApp isn't connected yet, so WhatsApp messages are recorded as skipped and none is sent.{' '}
            <button type="button" onClick={onOpenWhatsApp} className="font-semibold underline">Connect WhatsApp</button>
          </p>
        )}
        {!values.mail_host && (
          <p className="mt-3 text-xs text-gray-600 bg-gray-50 border border-gray-200 rounded px-3 py-2">
            Email isn't set up, so emails are recorded as skipped.{' '}
            <button type="button" onClick={onOpenEmail} className="font-semibold underline">Set up email</button>
          </p>
        )}
        <div className="flex justify-end gap-6 pt-3 pr-1 text-[11px] font-semibold text-gray-400 uppercase tracking-wide">
          <span className="w-14 text-center">WhatsApp</span><span className="w-11 text-center">Email</span>
        </div>
        {MESSAGE_EVENTS.map((e) => (
          <div key={e.key} className="flex items-center justify-between gap-4 py-4 border-b border-gray-50 last:border-0">
            <div>
              <p className="text-sm font-semibold text-gray-900">{e.label}</p>
              <p className="text-xs text-gray-400 mt-0.5">{e.description}</p>
            </div>
            <div className="flex items-center gap-6 pr-1">
              <span className="w-14 flex justify-center"><Toggle checked={isOn(get(`loyalty_whatsapp_${e.key}`))} onChange={(v) => edit({ [`loyalty_whatsapp_${e.key}`]: v })} /></span>
              <span className="w-11 flex justify-center"><Toggle checked={isOn(get(`loyalty_email_${e.key}`))} onChange={(v) => edit({ [`loyalty_email_${e.key}`]: v })} /></span>
            </div>
          </div>
        ))}
        <p className="py-3 text-xs text-gray-400">WhatsApp goes to the member's phone number, email to their email address. Someone without one, or who opted out (Customers page, or by replying STOP on WhatsApp), doesn't get it that way — the sale goes through as usual. The same message is never sent twice.</p>
      </Section>

      <Section icon={Calculator} title="Preview" bodyClassName="p-6 space-y-3">
        <div className="flex flex-wrap items-end gap-4">
          <Field label="A purchase of ($)">
            <input type="number" min="0" step="0.01" inputMode="decimal" value={sample} onChange={(e) => setSample(e.target.value)} className={`${field} w-40`} />
          </Field>
          <div className="pb-1 text-sm text-gray-700">
            {previewing && !preview ? 'Working it out…' : preview ? (
              <>
                {preview.qualifies === false ? <span className="text-amber-700">is below the minimum, so it earns nothing.</span> : (
                  <>
                    earns <span className="font-bold text-gray-900">{Number(preview.points).toLocaleString()} points</span>
                    {redemption && <> worth <span className="font-bold text-gray-900">{format(preview.value)}</span> — <span className="font-semibold">{preview.reward_percent}%</span> back</>}
                    {otherCurrency && parseFloat(sample) > 0 && <span className="text-gray-400"> ({format(parseFloat(sample))} spent)</span>}
                  </>
                )}
              </>
            ) : null}
          </div>
        </div>
        {Object.keys(errors).length > 0 && (
          <p className="text-xs text-red-600">Fix the highlighted fields before saving — {Object.values(errors)[0]}</p>
        )}
        {preview?.how_to_redeem?.length > 0 && (
          <ul className="text-xs text-gray-500 list-disc pl-5 space-y-0.5">
            {preview.how_to_redeem.map((l: string) => <li key={l}>{l}</li>)}
          </ul>
        )}
        <p className="text-xs text-gray-400">Worked out by the server exactly as a sale is (before any tax, discount or product rules). Changes here take effect once you Save Changes.</p>
      </Section>
      </div>
      )}
    </div>
  );
}

function EligibleBranches({ value, onChange, error }: { value: string; onChange: (v: string) => void; error?: string }) {
  const { data: branches = [] } = useQuery({ queryKey: ['branches'], queryFn: () => branchesApi.list().then((r) => r.data?.data ?? []) });
  const picked = ids(value);
  const toggle = (id: number) => onChange((picked.includes(id) ? picked.filter((x) => x !== id) : [...picked, id]).join(','));
  return (
    <Field label="Branches" help={picked.length ? 'Only these branches earn and redeem points.' : 'Every branch earns and redeems points — tick some to limit it to those.'} error={error}>
      <div className="flex flex-wrap gap-2">
        {(branches as any[]).map((b) => (
          <label key={b.id} className={`flex items-center gap-2 px-3 py-1.5 rounded-md border text-sm cursor-pointer ${picked.includes(b.id) ? 'border-blue-400 bg-blue-50 text-blue-800' : 'border-gray-200 text-gray-700'}`}>
            <input type="checkbox" checked={picked.includes(b.id)} onChange={() => toggle(b.id)} /> {b.name}
          </label>
        ))}
      </div>
    </Field>
  );
}

function EligibleList({ label, queryKey, load, value, onChange, error }: {
  label: string; queryKey: string; load: () => Promise<any[]>; value: string; onChange: (v: string) => void; error?: string;
}) {
  const { data: items = [] } = useQuery({ queryKey: [queryKey], queryFn: load });
  const [filter, setFilter] = useState('');
  const picked = ids(value);
  const toggle = (id: number) => onChange((picked.includes(id) ? picked.filter((x) => x !== id) : [...picked, id]).join(','));
  const shown = (items as any[]).filter((i) => !filter || String(i.name).toLowerCase().includes(filter.toLowerCase()));
  return (
    <Field label={`${label}${picked.length ? ` (${picked.length})` : ''}`} error={error}>
      <div className="border border-gray-200 rounded-md">
        <input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder={`Find ${label.toLowerCase()}…`} className="w-full px-3 py-2 text-sm border-b border-gray-100 rounded-t-md focus:outline-none" />
        <div className="max-h-44 overflow-y-auto p-2 space-y-1">
          {shown.length === 0 && <p className="text-xs text-gray-400 px-1">None</p>}
          {shown.map((i) => (
            <label key={i.id} className="flex items-center gap-2 text-sm text-gray-700 px-1 cursor-pointer">
              <input type="checkbox" checked={picked.includes(i.id)} onChange={() => toggle(i.id)} /> {i.name}
            </label>
          ))}
        </div>
      </div>
    </Field>
  );
}

function EligibleProducts({ value, onChange, error }: { value: string; onChange: (v: string) => void; error?: string }) {
  const picked = ids(value);
  const [search, setSearch] = useState('');
  const { data: found = [] } = useQuery({
    queryKey: ['loyalty-product-search', search.trim()],
    queryFn: () => productsApi.list({ search: search.trim(), per_page: 8 }).then((r) => (r.data?.data?.data ?? r.data?.data ?? []) as any[]),
    enabled: search.trim().length >= 2,
  });
  const { data: names = {} } = useQuery({
    queryKey: ['loyalty-product-names', picked.slice(0, 50).join(',')],
    queryFn: async () => Object.fromEntries(await Promise.all(picked.slice(0, 50).map((id) =>
      productsApi.get(id).then((r) => [id, r.data?.data?.name ?? `Product #${id}`] as const).catch(() => [id, `Product #${id}`] as const)))),
    enabled: picked.length > 0,
    staleTime: 5 * 60 * 1000,
  });
  return (
    <Field label={`Products${picked.length ? ` (${picked.length})` : ''}`} help="Single products that earn points whatever their category or brand." error={error}>
      <div className="space-y-2">
        <div className="relative">
          <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
          <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Find a product to add…" className={`${field} pl-9`} />
          {found.length > 0 && search.trim().length >= 2 && (
            <div className="absolute z-10 left-0 right-0 mt-1 bg-white border border-gray-200 rounded-md shadow-lg max-h-56 overflow-y-auto">
              {found.map((p) => (
                <button key={p.id} type="button" onClick={() => { if (!picked.includes(p.id)) onChange([...picked, p.id].join(',')); setSearch(''); }}
                  className="w-full text-left px-3 py-2 text-sm hover:bg-blue-50">
                  {p.name} <span className="text-xs text-gray-400">{p.sku}</span>
                </button>
              ))}
            </div>
          )}
        </div>
        {picked.length > 0 && (
          <div className="flex flex-wrap gap-2">
            {picked.map((id) => (
              <span key={id} className="inline-flex items-center gap-1 text-xs font-medium px-2 py-1 rounded-full bg-gray-100 text-gray-700">
                {(names as Record<number, string>)[id] ?? `Product #${id}`}
                <button type="button" aria-label="Remove" onClick={() => onChange(picked.filter((x) => x !== id).join(','))}><X size={12} /></button>
              </span>
            ))}
          </div>
        )}
      </div>
    </Field>
  );
}
