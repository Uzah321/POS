import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { Loader2, Mail, Send } from 'lucide-react';
import toast from 'react-hot-toast';
import { settingsApi } from '../../api';
import { Field, Section } from './SettingsUI';
import { field } from './settingsValues';

/**
 * Settings > Email: the SMTP server the store's emails go out through (loyalty
 * emails to customers). The password is saved but never shown again.
 */
export default function EmailSettingsTab({ values, edit, unsaved }: {
  values: Record<string, string>;
  edit: (changes: Record<string, string | boolean>) => void;
  /** Whether this tab has changes not saved yet — a test uses what's saved. */
  unsaved: boolean;
}) {
  const set = (k: string) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => edit({ [k]: e.target.value });
  const passwordSaved = values.mail_password_set === 'true';
  const [to, setTo] = useState(values.company_email ?? '');

  const test = useMutation({
    mutationFn: () => settingsApi.testEmail(to.trim()),
    onSuccess: (r) => toast.success(r.data?.message ?? 'Test email sent'),
    onError: (e: any) => toast.error(e?.response?.data?.message ?? 'The test email could not be sent', { duration: 9000 }),
  });

  return (
    // The test beside the settings on a wide screen.
    <div className="grid grid-cols-1 xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)] gap-6 items-start">
      <Section icon={Mail} title="Outgoing Email (SMTP)" bodyClassName="p-6 space-y-4">
        <p className="text-xs text-gray-500">
          Your email provider gives these details — Gmail, Outlook / Microsoft 365, Zoho, or your website host. For Gmail use smtp.gmail.com, port 587, TLS, and an “app password” (not your normal one).
        </p>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <div className="sm:col-span-2">
            <Field label="SMTP server">
              <input value={values.mail_host ?? ''} onChange={set('mail_host')} placeholder="smtp.gmail.com" className={field} autoComplete="off" />
            </Field>
          </div>
          <Field label="Port">
            <input inputMode="numeric" value={values.mail_port ?? ''} onChange={set('mail_port')} placeholder={values.mail_encryption === 'ssl' ? '465' : '587'} className={field} />
          </Field>
          <Field label="Encryption">
            <select value={values.mail_encryption || 'tls'} onChange={set('mail_encryption')} className={field}>
              <option value="tls">TLS (STARTTLS, usually port 587)</option>
              <option value="ssl">SSL (usually port 465)</option>
              <option value="none">None</option>
            </select>
          </Field>
          <Field label="Username">
            <input value={values.mail_username ?? ''} onChange={set('mail_username')} placeholder="rewards@yourstore.com" className={field} autoComplete="off" />
          </Field>
          <Field label="Password" help={passwordSaved ? 'Saved — type a new one only to change it.' : 'Kept on the server and never shown again.'}>
            <input type="password" value={values.mail_password ?? ''} onChange={set('mail_password')} placeholder={passwordSaved ? '•••••••• (saved)' : ''} className={field} autoComplete="new-password" />
          </Field>
          <div className="sm:col-span-2">
            <Field label="Send from (email address)" help="Leave empty to use the business email on the Business tab.">
              <input type="email" value={values.mail_from_address ?? ''} onChange={set('mail_from_address')} placeholder={values.company_email || 'rewards@yourstore.com'} className={field} />
            </Field>
          </div>
          <Field label="Sender name" help="Empty: the business name.">
            <input value={values.mail_from_name ?? ''} onChange={set('mail_from_name')} placeholder={values.company_name || 'Your store'} className={field} />
          </Field>
        </div>
      </Section>

      <Section icon={Send} title="Send a Test" bodyClassName="p-6 space-y-3">
        <div className="flex flex-wrap items-end gap-3">
          <div className="flex-1 min-w-[220px]">
            <Field label="Send a test email to">
              <input type="email" value={to} onChange={(e) => setTo(e.target.value)} placeholder="you@example.com" className={field} />
            </Field>
          </div>
          <button type="button" onClick={() => test.mutate()} disabled={!to.trim() || test.isPending || unsaved}
            className="h-[42px] px-4 bg-blue-600 hover:bg-blue-700 text-white text-sm font-semibold rounded-md disabled:opacity-50 flex items-center gap-2">
            {test.isPending ? <Loader2 size={15} className="animate-spin" /> : <Send size={15} />} Send test
          </button>
        </div>
        <p className="text-xs text-gray-400">{unsaved ? 'Save Changes first — the test uses the saved settings.' : 'Uses the saved settings. If it fails, the message says what the mail server answered.'}</p>
      </Section>
    </div>
  );
}
