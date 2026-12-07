import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, Copy, FileText, Link2, Loader2, MessageCircle, RefreshCw, Send, Upload, XCircle } from 'lucide-react';
import toast from 'react-hot-toast';
import { whatsappApi } from '../../api';
import { LOYALTY_EVENT_LABEL } from '../../lib/loyalty';
import { Field, Section } from './SettingsUI';
import { field } from './settingsValues';

interface TemplateStatus {
  event: string;
  name: string;
  category: string;
  body: string;
  footer: string;
  status: string | null;
  rejected_reason: string | null;
}

interface WhatsAppStatus {
  configured: boolean;
  can_manage_templates: boolean;
  webhook_url: string;
  verify_token: string;
  app_secret_set: boolean;
  language: string;
  country_code: string;
  templates: TemplateStatus[];
  templates_error: string | null;
}

const STATUS_STYLE: Record<string, string> = {
  APPROVED: 'bg-emerald-50 text-emerald-700',
  PENDING: 'bg-amber-50 text-amber-700',
  IN_APPEAL: 'bg-amber-50 text-amber-700',
  REJECTED: 'bg-red-50 text-red-700',
  PAUSED: 'bg-red-50 text-red-700',
  DISABLED: 'bg-red-50 text-red-700',
};

function copy(text: string, what: string) {
  navigator.clipboard?.writeText(text).then(() => toast.success(`${what} copied`), () => toast.error('Could not copy — select it and copy by hand'));
}

/**
 * Settings > WhatsApp: the store's WhatsApp Business number on Meta's
 * WhatsApp Cloud API — loyalty messages (birthday wishes, points…) go out
 * from it. The token and app secret are saved but never shown again.
 */
export default function WhatsAppSettingsTab({ values, edit, unsaved }: {
  values: Record<string, string>;
  edit: (changes: Record<string, string | boolean>) => void;
  /** Whether this tab has changes not saved yet — the buttons here use what's saved. */
  unsaved: boolean;
}) {
  const qc = useQueryClient();
  const set = (k: string) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => edit({ [k]: e.target.value });
  const tokenSaved = values.whatsapp_access_token_set === 'true';
  const secretSaved = values.whatsapp_app_secret_set === 'true';
  const [to, setTo] = useState(values.company_phone ?? '');
  const [testTemplate, setTestTemplate] = useState('hello_world');

  const { data: status, isFetching, refetch } = useQuery({
    queryKey: ['whatsapp-status'],
    queryFn: () => whatsappApi.status().then((r) => r.data?.data as WhatsAppStatus),
    staleTime: 30_000,
  });

  const submit = useMutation({
    mutationFn: () => whatsappApi.submitTemplates(),
    onSuccess: (r) => {
      toast.success(r.data?.message ?? 'Templates sent to Meta', { duration: 8000 });
      qc.invalidateQueries({ queryKey: ['whatsapp-status'] });
    },
    onError: (e: any) => toast.error(e?.response?.data?.message ?? 'The templates could not be submitted', { duration: 9000 }),
  });

  const subscribe = useMutation({
    mutationFn: () => whatsappApi.subscribe(),
    onSuccess: (r) => toast.success(r.data?.message ?? 'Webhook connected', { duration: 8000 }),
    onError: (e: any) => toast.error(e?.response?.data?.message ?? 'The webhook could not be connected', { duration: 9000 }),
  });

  const test = useMutation({
    mutationFn: () => whatsappApi.test(to.trim(), testTemplate),
    onSuccess: (r) => toast.success(r.data?.message ?? 'Test message sent', { duration: 8000 }),
    onError: (e: any) => toast.error(e?.response?.data?.message ?? 'The test message could not be sent', { duration: 9000 }),
  });

  const approved = (status?.templates ?? []).filter((t) => t.status === 'APPROVED');
  const missing = (status?.templates ?? []).filter((t) => !t.status).length;

  return (
    // Two to a row on a wide screen, in the order they're done.
    <div className="grid grid-cols-1 xl:grid-cols-2 gap-6 items-start">
      <Section icon={MessageCircle} title="Connect WhatsApp (Meta WhatsApp Cloud API)" bodyClassName="p-6 space-y-4">
        <div className="flex items-center gap-2 text-sm">
          {status?.configured
            ? <><CheckCircle2 size={16} className="text-emerald-600" /> <span className="font-semibold text-emerald-700">Connected</span><span className="text-gray-400">— loyalty messages switched on under Settings &gt; Loyalty go out on WhatsApp.</span></>
            : <><XCircle size={16} className="text-gray-400" /> <span className="font-semibold text-gray-600">Not connected</span><span className="text-gray-400">— fill these in from Meta and Save Changes.</span></>}
        </div>
        <p className="text-xs text-gray-500">
          In Meta's App Dashboard (developers.facebook.com) open your app's WhatsApp &gt; API Setup: the <b>Phone number ID</b> and <b>WhatsApp Business Account ID</b> are shown there.
          For the <b>access token</b>, make a System User in Meta Business Settings, give it your app and WhatsApp account, and generate a token that never expires with the
          whatsapp_business_messaging and whatsapp_business_management permissions — the temporary token on API Setup stops working after a day.
        </p>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <Field label="Phone number ID">
            <input value={values.whatsapp_phone_number_id ?? ''} onChange={set('whatsapp_phone_number_id')} inputMode="numeric" placeholder="e.g. 106540352242922" className={field} autoComplete="off" />
          </Field>
          <Field label="WhatsApp Business Account ID">
            <input value={values.whatsapp_business_account_id ?? ''} onChange={set('whatsapp_business_account_id')} inputMode="numeric" placeholder="e.g. 102290129340398" className={field} autoComplete="off" />
          </Field>
          <div className="sm:col-span-2">
            <Field label="Access token (permanent)" help={tokenSaved ? 'Saved — paste a new one only to change it.' : 'Kept encrypted on the server and never shown again.'}>
              <input type="password" value={values.whatsapp_access_token ?? ''} onChange={set('whatsapp_access_token')} placeholder={tokenSaved ? '•••••••• (saved)' : 'EAA…'} className={field} autoComplete="new-password" />
            </Field>
          </div>
          <Field label="App secret" help={secretSaved ? 'Saved — paste a new one only to change it.' : 'App Dashboard > App settings > Basic. Proves delivery reports really come from Meta.'}>
            <input type="password" value={values.whatsapp_app_secret ?? ''} onChange={set('whatsapp_app_secret')} placeholder={secretSaved ? '•••••••• (saved)' : ''} className={field} autoComplete="new-password" />
          </Field>
          <div className="grid grid-cols-2 gap-4">
            <Field label="Country code" help="For numbers typed like 077…">
              <input value={values.whatsapp_country_code ?? ''} onChange={set('whatsapp_country_code')} inputMode="numeric" placeholder="263" className={field} />
            </Field>
            <Field label="Template language" help="en, en_US, en_GB…">
              <input value={values.whatsapp_template_language ?? ''} onChange={set('whatsapp_template_language')} placeholder="en" className={field} />
            </Field>
          </div>
        </div>
      </Section>

      <Section icon={FileText} title="Message Templates" bodyClassName="p-6 space-y-4">
        <p className="text-xs text-gray-500">
          WhatsApp only lets a business start a conversation with a message Meta has approved. Submit these once; Meta usually approves them within minutes (sometimes a day).
          A message switched on before its template is approved is recorded as failed, with Meta's reason.
        </p>
        <div className="flex flex-wrap gap-2">
          <button type="button" onClick={() => submit.mutate()} disabled={!status?.can_manage_templates || unsaved || submit.isPending}
            className="h-10 px-4 bg-blue-600 hover:bg-blue-700 text-white text-sm font-semibold rounded-md disabled:opacity-50 flex items-center gap-2">
            {submit.isPending ? <Loader2 size={15} className="animate-spin" /> : <Upload size={15} />} {missing > 0 ? `Submit ${missing} template${missing === 1 ? '' : 's'} to Meta` : 'Submit templates to Meta'}
          </button>
          <button type="button" onClick={() => refetch()} disabled={isFetching}
            className="h-10 px-4 border border-gray-200 text-gray-700 text-sm font-semibold rounded-md hover:bg-gray-50 disabled:opacity-50 flex items-center gap-2">
            <RefreshCw size={15} className={isFetching ? 'animate-spin' : ''} /> Check approval
          </button>
        </div>
        {!status?.can_manage_templates && <p className="text-xs text-gray-400">Save the WhatsApp Business Account ID and access token first.</p>}
        {status?.templates_error && <p className="text-xs text-red-700 bg-red-50 border border-red-200 rounded px-3 py-2">{status.templates_error}</p>}
        <div className="divide-y divide-gray-100 border border-gray-100 rounded-md">
          {(status?.templates ?? []).map((t) => (
            <div key={t.name} className="p-3 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-semibold text-gray-900">{LOYALTY_EVENT_LABEL[t.event] ?? t.event}</span>
                <span className="font-mono text-[11px] text-gray-400">{t.name}</span>
                <span className="text-[11px] text-gray-400 capitalize">{t.category.toLowerCase()}</span>
                <span className={`ml-auto text-[11px] font-semibold px-2 py-0.5 rounded-full ${t.status ? (STATUS_STYLE[t.status] ?? 'bg-gray-100 text-gray-600') : 'bg-gray-100 text-gray-500'}`}>
                  {t.status ? t.status.toLowerCase().replace('_', ' ') : 'not submitted'}
                </span>
              </div>
              <p className="text-xs text-gray-600">{t.body}</p>
              {t.rejected_reason && <p className="text-xs text-red-600">Rejected: {t.rejected_reason}</p>}
            </div>
          ))}
          {!status && <p className="p-3 text-xs text-gray-400 flex items-center gap-1"><Loader2 size={12} className="animate-spin" /> Loading…</p>}
        </div>
        <p className="text-xs text-gray-400">Each ends “{status?.templates?.[0]?.footer ?? 'Reply STOP to stop these messages'}”. Words in {'{{1}}'}, {'{{2}}'}… are filled in for each customer — their first name, your business name, their points.</p>
      </Section>

      <Section icon={Link2} title="Delivery Reports and STOP Replies (Webhook)" bodyClassName="p-6 space-y-4">
        <p className="text-xs text-gray-500">
          Meta tells this site when each message is delivered or read, and when a customer replies STOP (their WhatsApp messages end) or START. In the App Dashboard open
          WhatsApp &gt; Configuration, and under Webhook fields subscribe to <b>messages</b>. Then press Connect below — or paste the address and token into the Callback URL and Verify token there.
        </p>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <Field label="Callback URL">
            <div className="flex gap-2">
              <input readOnly value={status?.webhook_url ?? ''} className={`${field} font-mono text-xs`} />
              <button type="button" onClick={() => status && copy(status.webhook_url, 'Callback URL')} className="px-3 border border-gray-200 rounded-md hover:bg-gray-50" aria-label="Copy the callback URL"><Copy size={14} /></button>
            </div>
          </Field>
          <Field label="Verify token">
            <div className="flex gap-2">
              <input readOnly value={status?.verify_token ?? ''} className={`${field} font-mono text-xs`} />
              <button type="button" onClick={() => status && copy(status.verify_token, 'Verify token')} className="px-3 border border-gray-200 rounded-md hover:bg-gray-50" aria-label="Copy the verify token"><Copy size={14} /></button>
            </div>
          </Field>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <button type="button" onClick={() => subscribe.mutate()} disabled={!status?.can_manage_templates || unsaved || subscribe.isPending}
            className="h-10 px-4 bg-blue-600 hover:bg-blue-700 text-white text-sm font-semibold rounded-md disabled:opacity-50 flex items-center gap-2">
            {subscribe.isPending ? <Loader2 size={15} className="animate-spin" /> : <Link2 size={15} />} Connect this site
          </button>
          {!status?.app_secret_set && <span className="text-xs text-amber-700">Save the app secret too — without it, reports from Meta are refused.</span>}
        </div>
      </Section>

      <Section icon={Send} title="Send a Test" bodyClassName="p-6 space-y-3">
        <div className="flex flex-wrap items-end gap-3">
          <div className="flex-1 min-w-[200px]">
            <Field label="WhatsApp number">
              <input value={to} onChange={(e) => setTo(e.target.value)} inputMode="tel" placeholder="077 123 4567" className={field} />
            </Field>
          </div>
          <div className="min-w-[220px]">
            <Field label="Message">
              <select value={testTemplate} onChange={(e) => setTestTemplate(e.target.value)} className={field}>
                <option value="hello_world">Meta's “Hello World” sample</option>
                {approved.map((t) => <option key={t.event} value={t.event}>{LOYALTY_EVENT_LABEL[t.event] ?? t.event} (sample words)</option>)}
              </select>
            </Field>
          </div>
          <button type="button" onClick={() => test.mutate()} disabled={!to.trim() || test.isPending || unsaved || !status?.configured}
            className="h-[42px] px-4 bg-blue-600 hover:bg-blue-700 text-white text-sm font-semibold rounded-md disabled:opacity-50 flex items-center gap-2">
            {test.isPending ? <Loader2 size={15} className="animate-spin" /> : <Send size={15} />} Send test
          </button>
        </div>
        <p className="text-xs text-gray-400">
          {unsaved ? 'Save Changes first — the test uses the saved settings.' : 'While you use Meta\'s free test number, it only sends to numbers added under API Setup > “To”. Approved loyalty templates appear in the list once Meta approves them.'}
        </p>
      </Section>
    </div>
  );
}
