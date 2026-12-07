import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowUp, Copy, ExternalLink, Image as ImageIcon, ImagePlus, Loader2, Search, Star, X } from 'lucide-react';
import { feedbackApi } from '../../api';
import { loadImage } from '../../lib/companyLogo';
import toast from 'react-hot-toast';
import { Field, Section, ToggleRow } from './SettingsUI';
import { field, isOn } from './settingsValues';
import { fetchAllProducts } from '../../lib/productSearch';
import { useAuthStore } from '../../stores/authStore';
import {
  FEEDBACK_ACCENT, FEEDBACK_ACCENTS, FEEDBACK_CTA, FEEDBACK_HEADING, FEEDBACK_MAX_PRODUCTS,
  chosenProductIds, feedbackLink, isLocalSite, publicSiteOrigin, receiptRate,
} from '../../lib/feedback';
import { buildRatePreviewHtml } from '../../lib/hardware/printer';

interface PickProduct { id: number; name: string; image?: string | null; selling_price?: string | number }
interface PagePhoto { id: number; image: string }

const MAX_PHOTOS = 6;

/** A photo made small enough for a phone: at most 1280 px across, as a JPEG on white. */
async function photoDataUrl(file: File): Promise<string> {
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await loadImage(objectUrl);
    const scale = Math.min(1, 1280 / Math.max(img.naturalWidth, img.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/jpeg', 0.85);
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

/**
 * The shop's photos on the rating page — the first behind the heading, the
 * rest to swipe through. Saved as soon as they're added (not with Save Changes).
 */
function PagePhotos() {
  const qc = useQueryClient();
  const { data: photos = [], isLoading } = useQuery<PagePhoto[]>({
    queryKey: ['feedback-photos'],
    queryFn: () => feedbackApi.photos().then((r) => r.data.data),
  });
  const refresh = () => qc.invalidateQueries({ queryKey: ['feedback-photos'] });
  const failed = (err: unknown) => toast.error((err as { response?: { data?: { message?: string } } })?.response?.data?.message ?? 'That photo could not be saved');

  const add = useMutation({
    mutationFn: async (files: File[]) => {
      for (const file of files.slice(0, MAX_PHOTOS - photos.length)) {
        await feedbackApi.addPhoto(await photoDataUrl(file));
      }
    },
    onSuccess: () => toast.success('Added to the rating page'),
    onError: failed,
    onSettled: refresh,
  });
  const remove = useMutation({ mutationFn: (id: number) => feedbackApi.removePhoto(id), onError: failed, onSettled: refresh });
  const first = useMutation({
    mutationFn: (id: number) => feedbackApi.orderPhotos([id, ...photos.map((p) => p.id).filter((x) => x !== id)]),
    onError: failed,
    onSettled: refresh,
  });

  return (
    <div>
      <p className="text-sm font-semibold text-gray-700">Photos on the page</p>
      <p className="mt-0.5 text-xs text-gray-400">
        Your counter, your meat, your shop. The first one sits behind the heading and the others swipe past under the stars. Up to {MAX_PHOTOS}; saved as soon as you add them.
      </p>
      <div className="mt-3 grid grid-cols-3 gap-2 sm:grid-cols-6">
        {photos.map((p, i) => (
          <div key={p.id} className="group relative aspect-[4/3] overflow-hidden bg-gray-100">
            <img src={p.image} alt="" className="h-full w-full object-cover" />
            {i === 0 && <span className="absolute left-0 top-0 bg-black/70 px-1.5 py-0.5 text-[10px] font-semibold text-white">Behind the heading</span>}
            <div className="absolute inset-x-0 bottom-0 flex justify-end gap-1 bg-gradient-to-t from-black/60 to-transparent p-1">
              {i > 0 && (
                <button type="button" title="Put it behind the heading" aria-label="Put it behind the heading" disabled={first.isPending} onClick={() => first.mutate(p.id)} className="bg-white/90 p-1 text-gray-700 hover:bg-white">
                  <ArrowUp size={13} className="-rotate-90" />
                </button>
              )}
              <button type="button" title="Remove" aria-label="Remove photo" disabled={remove.isPending} onClick={() => remove.mutate(p.id)} className="bg-white/90 p-1 text-red-600 hover:bg-white">
                <X size={13} />
              </button>
            </div>
          </div>
        ))}
        {photos.length < MAX_PHOTOS && (
          <label className={`flex aspect-[4/3] cursor-pointer flex-col items-center justify-center gap-1 bg-gray-50 text-xs font-semibold text-blue-600 hover:bg-blue-50 ${add.isPending || isLoading ? 'pointer-events-none opacity-60' : ''}`}>
            {add.isPending ? <Loader2 size={18} className="animate-spin" /> : <ImagePlus size={18} />}
            {add.isPending ? 'Adding…' : 'Add photos'}
            <input type="file" accept="image/*" multiple className="hidden" onChange={(e) => { const files = Array.from(e.target.files ?? []); e.target.value = ''; if (files.length) add.mutate(files); }} />
          </label>
        )}
      </div>
    </div>
  );
}

/**
 * Settings > Customer Feedback: "Scan to rate us" — the QR code at the bottom
 * of every receipt, and the rating page it opens (/rate). Held with the other
 * settings until Save Changes.
 */
export default function FeedbackSettingsTab({ values, edit }: {
  values: Record<string, string>;
  edit: (changes: Record<string, string | boolean>) => void;
}) {
  const user = useAuthStore((s) => s.user);
  const on = isOn(values.feedback_enabled);
  const accent = values.feedback_accent || FEEDBACK_ACCENT;
  const link = feedbackLink(values);
  const local = !(values.feedback_site ?? '').trim() && isLocalSite(publicSiteOrigin());
  const chosen = chosenProductIds(values);
  const [search, setSearch] = useState('');

  const preview = useMemo(
    () => buildRatePreviewHtml(receiptRate({ ...values, feedback_enabled: 'true' }, { reference: 'INV-0001', feedback_token: 'preview' })!),
    [values],
  );

  const { data: products = [], isLoading } = useQuery<PickProduct[]>({
    queryKey: ['feedback-products', user?.branch?.id],
    queryFn: () => fetchAllProducts({ is_active: 1, branch_id: user?.branch?.id }),
    enabled: on,
    staleTime: 5 * 60 * 1000,
  });
  const byId = useMemo(() => new Map(products.map((p) => [p.id, p])), [products]);
  const term = search.trim().toLowerCase();
  const matches = term
    ? products.filter((p) => !chosen.includes(p.id) && p.name.toLowerCase().includes(term)).slice(0, 8)
    : [];
  const setChosen = (ids: number[]) => edit({ feedback_products: JSON.stringify(ids) });

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(link);
      toast.success('Link copied');
    } catch {
      toast.error('Could not copy — select the link and copy it');
    }
  };

  return (
    <Section icon={Star} title="Customer Feedback" bodyClassName="px-6 py-2">
      <ToggleRow
        label="Scan to rate us"
        description="Print a QR code at the bottom of every receipt. Customers scan it with their phone to rate their visit and your best products, and leave a comment. Read what they say in Reports › Customer Feedback."
        checked={on}
        onChange={(v) => edit({ feedback_enabled: v })}
      />

      {on && (
        <div className="space-y-6 py-5">
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-[1fr_auto]">
            <div className="min-w-0 grid grid-cols-1 sm:grid-cols-2 gap-4 content-start">
              <Field label="Receipt heading">
                <input value={values.feedback_heading ?? ''} onChange={(e) => edit({ feedback_heading: e.target.value })} maxLength={60} placeholder={FEEDBACK_HEADING} className={field} />
              </Field>
              <Field label="Button text">
                <input value={values.feedback_cta ?? ''} onChange={(e) => edit({ feedback_cta: e.target.value })} maxLength={30} placeholder={FEEDBACK_CTA} className={field} />
              </Field>
              <div className="sm:col-span-2">
                <Field label="Welcome message on the page" help="Shown under the stars. Optional.">
                  <textarea value={values.feedback_intro ?? ''} onChange={(e) => edit({ feedback_intro: e.target.value })} maxLength={200} rows={2} placeholder="Thank you for shopping with us! It only takes 30 seconds." className={`${field} resize-none`} />
                </Field>
              </div>
              <div className="sm:col-span-2">
              <Field label="Page colour" help="The rating page's colour. The receipt prints in black.">
                <div className="flex flex-wrap items-center gap-2">
                  {FEEDBACK_ACCENTS.map((c) => (
                    <button
                      key={c.value}
                      type="button"
                      title={c.name}
                      aria-label={c.name}
                      aria-pressed={accent === c.value}
                      onClick={() => edit({ feedback_accent: c.value })}
                      className={`h-8 w-8 ${accent === c.value ? 'ring-2 ring-gray-900 ring-offset-2' : ''}`}
                      style={{ backgroundColor: c.value }}
                    />
                  ))}
                  <input type="color" value={accent} onChange={(e) => edit({ feedback_accent: e.target.value })} aria-label="Another colour" className="h-8 w-12 cursor-pointer p-0.5" />
                </div>
              </Field>
              </div>
            </div>

            <div>
              <p className="mb-1 text-xs font-bold uppercase tracking-widest text-gray-400">On the receipt</p>
              <div className="rounded-md bg-gray-50 p-2">
                <iframe title="Scan to rate us preview" srcDoc={preview} className="mx-auto block bg-white" style={{ width: 320, height: 300, border: 0 }} />
              </div>
            </div>
          </div>

          {/* Wide screen: the page's link beside where it's served from. */}
          <div className="grid grid-cols-1 gap-x-8 gap-y-3 xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)] xl:items-start">
          <div className="min-w-0">
            <p className="text-sm font-semibold text-gray-700">The rating page</p>
            <div className="mt-1.5 flex flex-wrap items-center gap-2">
              <code className="min-w-0 flex-1 truncate bg-gray-50 px-3 py-2 text-sm text-gray-700">{link}</code>
              <button type="button" onClick={copy} className="flex h-9 items-center gap-1.5 bg-gray-100 px-3 text-xs font-semibold text-gray-700 hover:bg-gray-200">
                <Copy size={13} /> Copy
              </button>
              <a href={link} target="_blank" rel="noreferrer" className="flex h-9 items-center gap-1.5 bg-blue-600 px-3 text-xs font-semibold text-white hover:bg-blue-700">
                <ExternalLink size={13} /> Open
              </a>
            </div>
            <p className="mt-1 text-xs text-gray-400">Each receipt's QR code adds its own receipt number to this link, so each receipt is rated once. Save Changes before opening it.</p>
            {local && (
              <p className="mt-2 border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
                This till runs on its own server ({publicSiteOrigin()}), which customers' phones can't reach. Enter your online Core address below.
              </p>
            )}
          </div>
          <div className="max-w-md xl:max-w-none">
            <Field label="Page address" help="Leave blank to use this Core site's address.">
              <input value={values.feedback_site ?? ''} onChange={(e) => edit({ feedback_site: e.target.value })} placeholder={publicSiteOrigin()} className={field} />
            </Field>
          </div>
          </div>

          <PagePhotos />

          <div>
            <p className="text-sm font-semibold text-gray-700">Products on the rating page</p>
            <p className="mt-0.5 text-xs text-gray-400">
              Pick up to {FEEDBACK_MAX_PRODUCTS}, in the order to show them. Leave it empty to show your best sellers of the last 60 days, those with a picture first.
            </p>
            {chosen.length > 0 && (
              <ul className="mt-3 grid grid-cols-1 gap-x-8 lg:grid-cols-2">
                {chosen.map((id, i) => {
                  const p = byId.get(id);
                  return (
                    <li key={id} className="flex items-center gap-3 border-b border-gray-50 py-2">
                      <div className="flex h-10 w-10 flex-shrink-0 items-center justify-center overflow-hidden bg-gray-50">
                        {p?.image ? <img src={p.image} alt="" className="h-full w-full object-contain" /> : <ImageIcon size={16} className="text-gray-300" />}
                      </div>
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-sm font-medium text-gray-800">{p?.name ?? (isLoading ? 'Loading…' : `Product #${id}`)}</p>
                        {p && !p.image && <p className="text-xs text-amber-700">No picture — add one on its product page.</p>}
                      </div>
                      {i > 0 && (
                        <button type="button" title="Move up" aria-label="Move up" onClick={() => setChosen([...chosen.slice(0, i - 1), id, chosen[i - 1], ...chosen.slice(i + 1)])} className="p-1.5 text-gray-400 hover:text-gray-700">
                          <ArrowUp size={15} />
                        </button>
                      )}
                      <button type="button" title="Remove" aria-label="Remove" onClick={() => setChosen(chosen.filter((x) => x !== id))} className="p-1.5 text-gray-400 hover:text-red-600">
                        <X size={15} />
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
            {chosen.length < FEEDBACK_MAX_PRODUCTS && (
              <div className="relative mt-3 max-w-md">
                <Search size={15} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
                <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search products to add…" className={`${field} pl-9`} />
                {term && (
                  <div className="absolute z-10 mt-1 w-full bg-white shadow-lg">
                    {isLoading ? (
                      <p className="flex items-center gap-2 px-3 py-2 text-sm text-gray-400"><Loader2 size={13} className="animate-spin" /> Loading products…</p>
                    ) : matches.length === 0 ? (
                      <p className="px-3 py-2 text-sm text-gray-400">No product matches.</p>
                    ) : matches.map((p) => (
                      <button
                        key={p.id}
                        type="button"
                        onClick={() => { setChosen([...chosen, p.id]); setSearch(''); }}
                        className="flex w-full items-center gap-3 px-3 py-2 text-left text-sm hover:bg-gray-50"
                      >
                        <span className="flex h-8 w-8 flex-shrink-0 items-center justify-center overflow-hidden bg-gray-50">
                          {p.image ? <img src={p.image} alt="" className="h-full w-full object-contain" /> : <ImageIcon size={14} className="text-gray-300" />}
                        </span>
                        <span className="truncate">{p.name}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </Section>
  );
}
