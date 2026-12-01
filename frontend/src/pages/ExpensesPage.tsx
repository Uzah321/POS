import { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { expensesApi, branchesApi } from '../api';
import { Plus, Search, Edit, Trash2, Loader2, X, CreditCard, CheckCircle2, Undo2, Wallet } from 'lucide-react';
import Pagination from '../components/ui/Pagination';
import RowActionsMenu from '../components/ui/RowActionsMenu';
import BranchFilter from '../components/BranchFilter';
import { useForm, useWatch, type UseFormRegister } from 'react-hook-form';
import { z } from 'zod';
import { zodResolver } from '@hookform/resolvers/zod';
import toast from 'react-hot-toast';
import { format } from 'date-fns';
import { offlineMutate, handleOfflineSuccess } from '../lib/offlineMutation';
import { useCurrencyStore } from '../stores/currencyStore';
import { useAuthStore } from '../stores/authStore';

const PAYMENT_METHODS: Record<string, string> = {
  cash: 'Cash',
  bank_transfer: 'Bank transfer',
  card: 'Card',
  mobile_money: 'Mobile money',
  other: 'Other',
};

// The method that usually goes with where the money came from.
const METHOD_FOR_SOURCE: Record<string, string> = { till: 'cash', account: 'bank_transfer' };

type ApiError = { response?: { data?: { message?: string; errors?: Record<string, string[]> } } };

interface Expense {
  id: number;
  reference: string;
  description: string;
  amount: string | number;
  expense_date: string;
  expense_category_id: number;
  branch_id: number;
  payment_method?: string | null;
  notes?: string | null;
  paid_on?: string | null;
  paid_from?: 'till' | 'account' | 'elsewhere' | null;
  paid_currency?: string | null;
  paid_rate?: string | number | null;
  rental_id?: number | null;
  category?: { name: string } | null;
  branch?: { name: string } | null;
  balance_sheet_item?: { name: string } | null;
  drawer_user?: { name: string } | null;
  rental?: { property_name: string } | null;
}
interface Category { id: number; name: string }
interface MoneyLine { id: number; name: string; amount: string | number; branch?: { name: string } | null }
interface Lease { id: number; property_name: string; tenant_name: string; monthly_amount: string | number }
interface PaymentOptions { accounts: MoneyLine[]; leases: Lease[]; can_use_accounts: boolean }

/** Today in the browser's own time zone (toISOString would give the UTC date). */
function today(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

const isRent = (category?: Category | { name: string } | null) => !!category && /\brent\b/i.test(category.name);
const field = 'mt-1 w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500';
const day = (d: string) => format(new Date(`${String(d).slice(0, 10)}T00:00:00`), 'dd MMM yyyy');

function usePaymentOptions(branchId?: string | number | null) {
  return useQuery<PaymentOptions>({
    queryKey: ['expense-payment-options', branchId ?? ''],
    queryFn: () => expensesApi.paymentOptions(branchId ? { branch_id: branchId } : {}).then((r) => r.data?.data),
    staleTime: 60000,
  });
}

/** What the API needs for a payment, from the form's fields. */
function paymentPayload(d: PaymentFields, currency: { code?: string; exchange_rate?: number } | null): Record<string, unknown> {
  return {
    paid_from: d.paid_from,
    payment_method: d.payment_method,
    paid_on: d.paid_from === 'till' ? today() : d.paid_on,
    ...(d.paid_from === 'account' ? { balance_sheet_item_id: Number(d.balance_sheet_item_id) } : {}),
    ...(d.paid_from === 'till' ? { paid_currency: currency?.code ?? 'USD', paid_rate: currency?.exchange_rate ?? 1 } : {}),
  };
}

// ── The payment part of the forms ───────────────────────────────
const paymentShape = {
  paid_from: z.enum(['till', 'account', 'elsewhere']),
  payment_method: z.string(),
  paid_on: z.string(),
  balance_sheet_item_id: z.string(),
};
type PaymentFields = { paid_from: 'till' | 'account' | 'elsewhere'; payment_method: string; paid_on: string; balance_sheet_item_id: string };

function checkPayment(d: PaymentFields, ctx: z.RefinementCtx) {
  if (d.paid_from === 'account' && !d.balance_sheet_item_id) ctx.addIssue({ code: 'custom', path: ['balance_sheet_item_id'], message: 'Choose the money line it came out of' });
  if (d.paid_from !== 'till' && !d.paid_on) ctx.addIssue({ code: 'custom', path: ['paid_on'], message: 'Choose the date it was paid' });
}

function PaymentSection({ register, values, options, errors, onSourceChange, amountNote }: {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  register: UseFormRegister<any>;
  values: PaymentFields;
  options?: PaymentOptions;
  errors: Record<string, { message?: string } | undefined>;
  onSourceChange: (source: string) => void;
  amountNote?: string;
}) {
  const { activeCurrency } = useCurrencyStore();
  const accounts = options?.accounts ?? [];
  const sourceField = register('paid_from');

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div>
          <label htmlFor="pay-source" className="text-sm font-medium text-gray-700">Money came from *</label>
          <select id="pay-source" {...sourceField} onChange={(e) => { void sourceField.onChange(e); onSourceChange(e.target.value); }} className={field}>
            <option value="till">Till cash (my drawer)</option>
            {options?.can_use_accounts && <option value="account" disabled={accounts.length === 0}>A balance sheet money line{accounts.length === 0 ? ' (none set up)' : ''}</option>}
            <option value="elsewhere">Somewhere else</option>
          </select>
        </div>
        <div>
          <label htmlFor="pay-method" className="text-sm font-medium text-gray-700">Paid by</label>
          <select id="pay-method" {...register('payment_method')} className={field}>
            {Object.entries(PAYMENT_METHODS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </div>
      </div>

      {values.paid_from === 'account' && (
        <div>
          <label htmlFor="pay-account" className="text-sm font-medium text-gray-700">Which money line *</label>
          <select id="pay-account" {...register('balance_sheet_item_id')} className={field}>
            <option value="">Choose…</option>
            {accounts.map((a) => <option key={a.id} value={a.id}>{a.name}{a.branch ? ` (${a.branch.name})` : ''}</option>)}
          </select>
          {errors.balance_sheet_item_id && <p className="text-red-500 text-xs mt-1">{errors.balance_sheet_item_id.message}</p>}
        </div>
      )}

      {values.paid_from !== 'till' && (
        <div>
          <label htmlFor="pay-date" className="text-sm font-medium text-gray-700">Date paid *</label>
          <input id="pay-date" type="date" max={today()} {...register('paid_on')} className={field} />
          {errors.paid_on && <p className="text-red-500 text-xs mt-1">{errors.paid_on.message}</p>}
        </div>
      )}

      <p className="text-xs text-gray-500 bg-gray-50 rounded-lg px-3 py-2">
        {values.paid_from === 'till' && <>Paid now from your drawer{activeCurrency?.code && activeCurrency.code !== 'USD' ? <> in <strong>{activeCurrency.code}</strong></> : null}{amountNote ? <> ({amountNote})</> : null}: your cash-up and today&apos;s Day End will expect that much less cash.</>}
        {values.paid_from === 'account' && <>That line on the Balance Sheet goes down by this amount.</>}
        {values.paid_from === 'elsewhere' && <>Recorded as paid; no till or balance sheet money changes.</>}
        {' '}It comes off profit on the day it&apos;s paid and shows on the Cashflow page.
      </p>
    </div>
  );
}

function LeaseSelect({ register, leases, error }: {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  register: UseFormRegister<any>;
  leases: Lease[];
  error?: string;
}) {
  if (leases.length === 0) {
    return <p className="text-xs text-gray-500">To see rent on the <strong>Rentals</strong> page too, add the premises there as a lease you pay rent on.</p>;
  }
  return (
    <div>
      <label htmlFor="expense-lease" className="text-sm font-medium text-gray-700">Rent for which premises?</label>
      <select id="expense-lease" {...register('rental_id')} className={field}>
        <option value="">Not linked to a lease</option>
        {leases.map((l) => <option key={l.id} value={l.id}>{l.property_name}{l.tenant_name ? ` (${l.tenant_name})` : ''}</option>)}
      </select>
      <p className="text-xs text-gray-400 mt-1">Once paid, it shows on the Rentals page as that month&apos;s rent (counted once).</p>
      {error && <p className="text-red-500 text-xs mt-1">{error}</p>}
    </div>
  );
}

function showErrors(e: unknown, setError: (field: never, error: { message: string }) => void, fields: string[]) {
  const data = (e as ApiError)?.response?.data;
  for (const [name, messages] of Object.entries(data?.errors ?? {})) {
    if (fields.includes(name)) setError(name as never, { message: messages[0] });
  }
  toast.error(Object.values(data?.errors ?? {})[0]?.[0] || data?.message || 'Could not save — check the connection to the server');
}

// ── Record / edit an expense ────────────────────────────────────
const expenseSchema = z.object({
  description: z.string().trim().min(1, 'Say what the expense was for').max(255, 'Keep it under 255 characters'),
  amount: z.string().refine((v) => Number(v) > 0, 'Enter an amount above 0'),
  expense_category_id: z.string().min(1, 'Choose a category'),
  expense_date: z.string().min(1, 'Choose the date'),
  notes: z.string().max(2000, 'Keep notes under 2,000 characters'),
  branch_id: z.string(),
  rental_id: z.string(),
  paid: z.enum(['yes', 'no']),
  ...paymentShape,
}).superRefine((d, ctx) => { if (d.paid === 'yes') checkPayment(d, ctx); });
type ExpenseForm = z.infer<typeof expenseSchema>;

function ExpenseModal({ expense, categories, defaultBranch, onClose }: { expense?: Expense; categories: Category[]; defaultBranch: string; onClose: () => void }) {
  const qc = useQueryClient();
  const { activeCurrency, toUsd } = useCurrencyStore();
  const isAdmin = useAuthStore((s) => s.hasRole('admin'));
  const rate = activeCurrency?.exchange_rate ?? 1;
  const { data: branches = [] } = useQuery({
    queryKey: ['branches'],
    queryFn: () => branchesApi.list().then((r) => r.data?.data || []),
    staleTime: 120000,
    enabled: isAdmin && !expense,
  });

  const { register, handleSubmit, setError, setValue, control, formState: { errors, dirtyFields } } = useForm<ExpenseForm>({
    resolver: zodResolver(expenseSchema),
    defaultValues: expense
      ? {
          description: expense.description ?? '',
          amount: String(Number((Number(expense.amount) * rate).toFixed(2))),
          expense_category_id: String(expense.expense_category_id ?? ''),
          expense_date: String(expense.expense_date ?? '').slice(0, 10),
          notes: expense.notes ?? '',
          branch_id: '',
          rental_id: expense.rental_id ? String(expense.rental_id) : '',
          paid: expense.paid_on ? 'yes' : 'no',
          paid_from: expense.paid_from ?? 'elsewhere',
          payment_method: expense.payment_method || 'cash',
          paid_on: String(expense.paid_on ?? '').slice(0, 10),
          balance_sheet_item_id: '',
        }
      : {
          description: '', amount: '', expense_category_id: '', expense_date: today(), notes: '', branch_id: defaultBranch, rental_id: '',
          paid: 'yes', paid_from: 'till', payment_method: 'cash', paid_on: today(), balance_sheet_item_id: '',
        },
  });
  const values = useWatch({ control }) as ExpenseForm;
  const branchForOptions = expense ? expense.branch_id : (values.branch_id || defaultBranch);
  const { data: options } = usePaymentOptions(branchForOptions);
  const category = categories.find((c) => String(c.id) === values.expense_category_id);

  // Amounts are stored in the base currency. An amount left as it was isn't
  // sent back through the exchange rate, so it doesn't drift.
  const toPayload = (d: ExpenseForm): Record<string, unknown> => ({
    description: d.description.trim(),
    expense_category_id: Number(d.expense_category_id),
    expense_date: d.expense_date,
    notes: d.notes.trim() || null,
    rental_id: isRent(category) && d.rental_id ? Number(d.rental_id) : null,
    ...(!expense || dirtyFields.amount ? { amount: toUsd(Number(d.amount)) } : {}),
    ...(!expense && isAdmin && d.branch_id ? { branch_id: Number(d.branch_id) } : {}),
    ...(!expense ? (d.paid === 'yes' ? { paid: true, ...paymentPayload(d, activeCurrency) } : { paid: false, payment_method: d.payment_method }) : {}),
  });

  const mutation = useMutation({
    mutationFn: (payload: Record<string, unknown>) => expense
      ? offlineMutate(() => expensesApi.update(expense.id, payload), 'expenses', 'update', payload, expense.id)
      : offlineMutate(() => expensesApi.create(payload), 'expenses', 'create', payload),
    onSuccess: (result, payload) => {
      if (result.offline) { handleOfflineSuccess(qc, result, 'expenses', expense ? 'update' : 'create', payload, expense?.id); toast.success('Saved offline — will sync when server is back'); }
      else {
        toast.success(expense ? 'Expense updated' : payload.paid === false ? 'Expense recorded — not paid yet' : 'Expense recorded and paid');
        qc.invalidateQueries({ queryKey: ['expenses'] });
        qc.invalidateQueries({ queryKey: ['expense-payment-options'] });
      }
      onClose();
    },
    onError: (e) => showErrors(e, setError as never, Object.keys(expenseSchema.shape)),
  });

  const fieldError = (name: keyof ExpenseForm) => errors[name] && <p className="text-red-500 text-xs mt-1">{errors[name]?.message}</p>;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
      <div className="bg-white rounded-lg w-full max-w-lg shadow-2xl max-h-[92vh] flex flex-col" role="dialog" aria-modal="true" aria-labelledby="expense-title">
        <div className="flex items-center justify-between p-6 border-b">
          <h2 id="expense-title" className="text-lg font-bold">{expense ? 'Edit Expense' : 'Record Expense'}</h2>
          <button type="button" onClick={onClose} aria-label="Close"><X size={20} className="text-gray-400" /></button>
        </div>
        <form onSubmit={handleSubmit((d) => mutation.mutate(toPayload(d)))} className="p-6 space-y-4 overflow-y-auto" noValidate>
          <div>
            <label htmlFor="expense-description" className="text-sm font-medium text-gray-700">What was it for? *</label>
            <input id="expense-description" {...register('description')} maxLength={255} placeholder="e.g. ZESA electricity" className={field} />
            {fieldError('description')}
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label htmlFor="expense-amount" className="text-sm font-medium text-gray-700">Amount ({activeCurrency?.code ?? 'USD'}) *</label>
              <input id="expense-amount" type="number" step="any" min="0" inputMode="decimal" {...register('amount')} className={field} />
              {fieldError('amount')}
            </div>
            <div>
              <label htmlFor="expense-date" className="text-sm font-medium text-gray-700">Date of the bill *</label>
              <input id="expense-date" type="date" {...register('expense_date')} className={field} />
              {fieldError('expense_date')}
            </div>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label htmlFor="expense-category" className="text-sm font-medium text-gray-700">Category *</label>
              <select id="expense-category" {...register('expense_category_id')} className={field}>
                <option value="">Select…</option>
                {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select>
              {fieldError('expense_category_id')}
            </div>
            {isAdmin && !expense && ((branches as unknown[]).length > 1 || (!defaultBranch && (branches as unknown[]).length > 0)) && (
              <div>
                <label htmlFor="expense-branch" className="text-sm font-medium text-gray-700">Branch</label>
                <select id="expense-branch" {...register('branch_id')} className={field}>
                  {!defaultBranch && <option value="">Choose…</option>}
                  {(branches as { id: number; name: string }[]).map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
                </select>
                {fieldError('branch_id')}
              </div>
            )}
          </div>

          {isRent(category) && <LeaseSelect register={register} leases={options?.leases ?? []} error={errors.rental_id?.message} />}

          <div>
            <label htmlFor="expense-notes" className="text-sm font-medium text-gray-700">Notes</label>
            <textarea id="expense-notes" {...register('notes')} rows={2} className={`${field} resize-none`} />
            {fieldError('notes')}
          </div>

          {!expense && (
            <fieldset className="border-t border-gray-100 pt-4 space-y-4">
              <legend className="text-sm font-semibold text-gray-800">Payment</legend>
              <div className="grid grid-cols-2 gap-2" role="radiogroup">
                {([['yes', 'Paid'], ['no', 'Not paid yet']] as const).map(([value, label]) => (
                  <label key={value} className={`flex items-center justify-center gap-2 rounded-lg border px-3 py-2 text-sm font-medium cursor-pointer ${values.paid === value ? 'border-amber-500 bg-amber-50 text-amber-900' : 'border-gray-300 text-gray-600 hover:bg-gray-50'}`}>
                    <input type="radio" value={value} {...register('paid')} className="sr-only" />{label}
                  </label>
                ))}
              </div>
              {values.paid === 'yes' ? (
                <PaymentSection register={register} values={values} options={options} errors={errors}
                  onSourceChange={(source) => { if (METHOD_FOR_SOURCE[source]) setValue('payment_method', METHOD_FOR_SOURCE[source]); }} />
              ) : (
                <p className="text-xs text-gray-500 bg-gray-50 rounded-lg px-3 py-2">Kept as money owed (the Balance Sheet shows it) until you mark it paid. It doesn&apos;t come off profit or any money until then.</p>
              )}
            </fieldset>
          )}

          <div className="flex gap-3 pt-2">
            <button type="button" onClick={onClose} className="flex-1 border border-gray-300 text-gray-700 py-2.5 rounded-md text-sm font-medium hover:bg-gray-50">Cancel</button>
            <button type="submit" disabled={mutation.isPending} className="flex-1 bg-amber-500 hover:bg-amber-600 text-gray-900 font-semibold py-2.5 rounded-md text-sm flex items-center justify-center gap-2 disabled:opacity-60">
              {mutation.isPending && <Loader2 size={14} className="animate-spin" />}{expense ? 'Update' : 'Save'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

// ── Mark an unpaid expense paid ─────────────────────────────────
const paySchema = z.object({ ...paymentShape, rental_id: z.string() }).superRefine(checkPayment);
type PayForm = z.infer<typeof paySchema>;

function PayModal({ expense, onClose }: { expense: Expense; onClose: () => void }) {
  const qc = useQueryClient();
  const { activeCurrency, format: formatMoney } = useCurrencyStore();
  const { data: options } = usePaymentOptions(expense.branch_id);
  const { register, handleSubmit, setError, setValue, control, formState: { errors } } = useForm<PayForm>({
    resolver: zodResolver(paySchema),
    defaultValues: { paid_from: 'till', payment_method: expense.payment_method || 'cash', paid_on: today(), balance_sheet_item_id: '', rental_id: expense.rental_id ? String(expense.rental_id) : '' },
  });
  const values = useWatch({ control }) as PayForm;
  const rate = activeCurrency?.exchange_rate ?? 1;
  const inTill = activeCurrency?.code && activeCurrency.code !== 'USD'
    ? `${activeCurrency.code} ${(Number(expense.amount) * rate).toFixed(2)}`
    : undefined;

  const mutation = useMutation({
    mutationFn: (d: PayForm) => expensesApi.pay(expense.id, {
      ...paymentPayload(d, activeCurrency),
      ...(isRent(expense.category) ? { rental_id: d.rental_id ? Number(d.rental_id) : null } : {}),
    }),
    onSuccess: () => {
      toast.success('Marked paid');
      qc.invalidateQueries({ queryKey: ['expenses'] });
      qc.invalidateQueries({ queryKey: ['expense-payment-options'] });
      onClose();
    },
    onError: (e) => showErrors(e, setError as never, Object.keys(paySchema.shape)),
  });

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
      <div className="bg-white rounded-lg w-full max-w-lg shadow-2xl max-h-[92vh] flex flex-col" role="dialog" aria-modal="true" aria-labelledby="pay-title">
        <div className="flex items-center justify-between p-6 border-b">
          <div>
            <h2 id="pay-title" className="text-lg font-bold">Mark as paid</h2>
            <p className="text-sm text-gray-500">{expense.description} · <span className="font-semibold text-gray-800">{formatMoney(Number(expense.amount))}</span></p>
          </div>
          <button type="button" onClick={onClose} aria-label="Close"><X size={20} className="text-gray-400" /></button>
        </div>
        <form onSubmit={handleSubmit((d) => mutation.mutate(d))} className="p-6 space-y-4 overflow-y-auto" noValidate>
          <PaymentSection register={register} values={values} options={options} errors={errors} amountNote={inTill}
            onSourceChange={(source) => { if (METHOD_FOR_SOURCE[source]) setValue('payment_method', METHOD_FOR_SOURCE[source]); }} />
          {isRent(expense.category) && <LeaseSelect register={register} leases={options?.leases ?? []} error={errors.rental_id?.message} />}
          <div className="flex gap-3 pt-2">
            <button type="button" onClick={onClose} className="flex-1 border border-gray-300 text-gray-700 py-2.5 rounded-md text-sm font-medium hover:bg-gray-50">Cancel</button>
            <button type="submit" disabled={mutation.isPending} className="flex-1 bg-emerald-600 hover:bg-emerald-700 text-white font-semibold py-2.5 rounded-md text-sm flex items-center justify-center gap-2 disabled:opacity-60">
              {mutation.isPending ? <Loader2 size={14} className="animate-spin" /> : <CheckCircle2 size={15} />} Mark paid
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

/** Where a paid expense's money came from, in a few words. */
function source(e: Expense, formatIn: (code: string, amount: number) => string): string {
  if (e.paid_from === 'till') {
    const foreign = e.paid_currency && e.paid_currency !== 'USD' ? ` · ${formatIn(e.paid_currency, Number(e.amount) * Number(e.paid_rate || 1))}` : '';
    return `Till cash${e.drawer_user ? ` (${e.drawer_user.name})` : ''}${foreign}`;
  }
  if (e.paid_from === 'account') return e.balance_sheet_item?.name ?? 'Balance sheet line';
  if (e.paid_from === 'elsewhere') return 'Elsewhere';
  return '';
}

export default function ExpensesPage() {
  const [search, setSearch] = useState('');
  const [branchId, setBranchId] = useState('');
  const [categoryId, setCategoryId] = useState('');
  const [status, setStatus] = useState<'' | 'paid' | 'unpaid'>('');
  const [page, setPage] = useState(1);
  const [modal, setModal] = useState<{ open: boolean; expense?: Expense }>({ open: false });
  const [paying, setPaying] = useState<Expense | null>(null);
  const qc = useQueryClient();
  const { format: formatMoney } = useCurrencyStore();
  const isAdmin = useAuthStore((s) => s.hasRole('admin'));
  const ownBranch = useAuthStore((s) => s.user?.branch?.id);

  const { data, isLoading } = useQuery({
    queryKey: ['expenses', search, branchId, categoryId, status, page],
    queryFn: () => expensesApi.list({
      search: search || undefined, page, per_page: 20,
      ...(branchId ? { branch_id: Number(branchId) } : {}),
      ...(categoryId ? { category_id: Number(categoryId) } : {}),
      ...(status ? { status } : {}),
    }).then((r) => ({ page: r.data?.data, summary: r.data?.summary })),
  });
  const { data: catData } = useQuery({ queryKey: ['expense-categories'], queryFn: () => expensesApi.categories().then(r => r.data?.data || []) });
  const deleteMutation = useMutation({
    mutationFn: (id: number) => offlineMutate(() => expensesApi.delete(id), 'expenses', 'delete', {}, id),
    onSuccess: (result, id) => {
      if (result.offline) { handleOfflineSuccess(qc, result, 'expenses', 'delete', {}, id); toast.success('Deleted offline — will sync when server is back'); }
      else { toast.success('Expense deleted'); qc.invalidateQueries({ queryKey: ['expenses'] }); qc.invalidateQueries({ queryKey: ['expense-payment-options'] }); }
    },
    onError: (e) => toast.error((e as ApiError)?.response?.data?.errors?.paid_from?.[0] || (e as ApiError)?.response?.data?.message || 'Could not delete the expense'),
  });
  const unpayMutation = useMutation({
    mutationFn: (id: number) => expensesApi.unpay(id),
    onSuccess: () => { toast.success('Marked not paid — the money is back where it came from'); qc.invalidateQueries({ queryKey: ['expenses'] }); qc.invalidateQueries({ queryKey: ['expense-payment-options'] }); },
    onError: (e) => toast.error((e as ApiError)?.response?.data?.errors?.paid_from?.[0] || (e as ApiError)?.response?.data?.message || 'Could not change it'),
  });

  const expenses: Expense[] = data?.page?.data || [];
  const meta = data?.page?.meta ?? data?.page;
  const summary = data?.summary as { paid_total: number; paid_count: number; unpaid_total: number; unpaid_count: number } | undefined;
  const categories: Category[] = catData || [];
  const formatIn = (code: string, amount: number) => `${code} ${amount.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const headings = ['Reference', 'Description', 'Date', 'Category', ...(isAdmin ? ['Branch'] : []), 'Amount', 'Status', 'Actions'];
  const chip = (active: boolean) => `px-3 py-1.5 rounded-full text-sm font-medium whitespace-nowrap border ${active ? 'bg-gray-900 text-white border-gray-900' : 'bg-white text-gray-600 border-gray-200 hover:bg-gray-50'}`;
  const activeCategory = categories.find((c) => String(c.id) === categoryId);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div><h1 className="text-2xl font-bold text-gray-900">{activeCategory ? `${activeCategory.name} expenses` : 'Expenses'}</h1><p className="text-gray-500 text-sm">Record bills, then mark them paid from the till, the bank or elsewhere</p></div>
        <button type="button" onClick={() => setModal({ open: true })} className="flex items-center gap-2 bg-amber-500 hover:bg-amber-600 text-gray-900 font-semibold px-4 py-2.5 rounded-md text-sm"><Plus size={16} /> Record Expense</button>
      </div>

      <div className="flex gap-2 overflow-x-auto pb-1" role="tablist" aria-label="Expense categories">
        <button type="button" role="tab" aria-selected={!categoryId} onClick={() => { setCategoryId(''); setPage(1); }} className={chip(!categoryId)}>All categories</button>
        {categories.map((c) => (
          <button key={c.id} type="button" role="tab" aria-selected={categoryId === String(c.id)} onClick={() => { setCategoryId(String(c.id)); setPage(1); }} className={chip(categoryId === String(c.id))}>{c.name}</button>
        ))}
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <button type="button" onClick={() => { setStatus(status === 'unpaid' ? '' : 'unpaid'); setPage(1); }}
          className={`text-left rounded-lg border p-4 ${status === 'unpaid' ? 'border-amber-500 ring-2 ring-amber-200 bg-amber-50' : 'border-gray-100 bg-white hover:bg-gray-50'}`}>
          <p className="text-xs font-semibold uppercase tracking-wide text-amber-700">Not paid yet</p>
          <p className="text-2xl font-bold text-gray-900 tabular-nums mt-1">{formatMoney(summary?.unpaid_total ?? 0)}</p>
          <p className="text-xs text-gray-500">{summary?.unpaid_count ?? 0} {summary?.unpaid_count === 1 ? 'bill' : 'bills'} owed{status === 'unpaid' ? ' · showing these' : ' · tap to show'}</p>
        </button>
        <button type="button" onClick={() => { setStatus(status === 'paid' ? '' : 'paid'); setPage(1); }}
          className={`text-left rounded-lg border p-4 ${status === 'paid' ? 'border-emerald-500 ring-2 ring-emerald-200 bg-emerald-50' : 'border-gray-100 bg-white hover:bg-gray-50'}`}>
          <p className="text-xs font-semibold uppercase tracking-wide text-emerald-700">Paid</p>
          <p className="text-2xl font-bold text-gray-900 tabular-nums mt-1">{formatMoney(summary?.paid_total ?? 0)}</p>
          <p className="text-xs text-gray-500">{summary?.paid_count ?? 0} {summary?.paid_count === 1 ? 'expense' : 'expenses'}{status === 'paid' ? ' · showing these' : ' · tap to show'}</p>
        </button>
      </div>

      <div className="bg-white rounded-md shadow-sm border border-gray-100 overflow-hidden">
        <div className="p-4 border-b border-gray-100 flex flex-wrap gap-3 items-center">
          <div className="relative flex-1 max-w-sm"><Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" /><input value={search} onChange={(e) => { setSearch(e.target.value); setPage(1); }} placeholder="Search expenses..." aria-label="Search expenses" className="w-full pl-9 pr-4 py-2 border border-gray-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-amber-500" /></div>
          <select value={status} onChange={(e) => { setStatus(e.target.value as typeof status); setPage(1); }} aria-label="Paid or not" className="border border-gray-200 rounded-lg px-3 py-2 text-sm">
            <option value="">Paid and not paid</option>
            <option value="unpaid">Not paid yet</option>
            <option value="paid">Paid</option>
          </select>
          <BranchFilter value={branchId} onChange={(v) => { setBranchId(v); setPage(1); }} />
        </div>
        {isLoading ? <div className="flex justify-center py-12"><Loader2 size={28} className="animate-spin text-amber-500" /></div> : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[900px]">
              <thead className="bg-gray-50"><tr>{headings.map(h => <th key={h} className={`px-4 py-3 text-xs font-semibold text-gray-500 uppercase tracking-wider ${h === 'Amount' ? 'text-right' : 'text-left'}`}>{h}</th>)}</tr></thead>
              <tbody className="divide-y divide-gray-100">
                {expenses.length === 0 ? <tr><td colSpan={headings.length} className="text-center py-12 text-gray-400"><CreditCard size={32} className="mx-auto mb-2" /><p>No expenses recorded</p></td></tr>
                  : expenses.map((e) => (
                    <tr key={e.id} className="hover:bg-gray-50">
                      <td className="px-4 py-3 text-sm font-mono text-gray-600">{e.reference}</td>
                      <td className="px-4 py-3 text-sm font-medium text-gray-900">
                        {e.description}
                        {e.rental && <p className="text-xs font-normal text-purple-600 mt-0.5">Rent · {e.rental.property_name}</p>}
                        {e.notes && <p className="text-xs font-normal text-gray-400 mt-0.5">{e.notes}</p>}
                      </td>
                      <td className="px-4 py-3 text-sm text-gray-600 whitespace-nowrap">{day(e.expense_date)}</td>
                      <td className="px-4 py-3 text-sm text-gray-600">{e.category?.name || '—'}</td>
                      {isAdmin && <td className="px-4 py-3 text-sm text-gray-600">{e.branch?.name || '—'}</td>}
                      <td className="px-4 py-3 text-sm font-semibold text-red-600 text-right tabular-nums whitespace-nowrap">{formatMoney(Number(e.amount))}</td>
                      <td className="px-4 py-3 text-sm">
                        {e.paid_on ? (
                          <div>
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium bg-emerald-100 text-emerald-700"><CheckCircle2 size={12} /> Paid {day(e.paid_on)}</span>
                            <p className="text-xs text-gray-500 mt-0.5">{[source(e, formatIn), e.payment_method ? PAYMENT_METHODS[e.payment_method] ?? e.payment_method : ''].filter(Boolean).join(' · ')}</p>
                          </div>
                        ) : (
                          <button type="button" onClick={() => setPaying(e)} className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-semibold bg-amber-100 text-amber-800 hover:bg-amber-200">
                            <Wallet size={13} /> Not paid · Mark paid
                          </button>
                        )}
                      </td>
                      <td className="px-4 py-3 text-right">
                        <RowActionsMenu
                          actions={[
                            ...(e.paid_on
                              ? [{ label: 'Mark not paid', icon: <Undo2 size={14} />, onClick: () => { if (confirm('Mark this expense not paid? The money goes back where it came from.')) unpayMutation.mutate(e.id); } }]
                              : [{ label: 'Mark paid', icon: <CheckCircle2 size={14} />, onClick: () => setPaying(e) }]),
                            { label: 'Edit', icon: <Edit size={14} />, onClick: () => setModal({ open: true, expense: e }) },
                            { label: 'Delete', icon: <Trash2 size={14} />, danger: true, onClick: () => { if (confirm(e.paid_on ? 'Delete this expense? Its payment is undone too.' : 'Delete this expense?')) deleteMutation.mutate(e.id); } },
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
      {modal.open && (
        <ExpenseModal
          expense={modal.expense}
          categories={categories}
          defaultBranch={branchId || (ownBranch ? String(ownBranch) : '')}
          onClose={() => setModal({ open: false })}
        />
      )}
      {paying && <PayModal expense={paying} onClose={() => setPaying(null)} />}
    </div>
  );
}
