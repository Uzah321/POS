import { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { expensesApi, branchesApi } from '../api';
import { Plus, Search, Edit, Trash2, Loader2, X, CreditCard } from 'lucide-react';
import Pagination from '../components/ui/Pagination';
import RowActionsMenu from '../components/ui/RowActionsMenu';
import BranchFilter from '../components/BranchFilter';
import { useForm } from 'react-hook-form';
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

// Every field is kept as typed (a string) and converted on save.
const schema = z.object({
  description: z.string().trim().min(1, 'Say what the expense was for').max(255, 'Keep it under 255 characters'),
  amount: z.string().refine((v) => Number(v) > 0, 'Enter an amount above 0'),
  expense_category_id: z.string().min(1, 'Choose a category'),
  expense_date: z.string().min(1, 'Choose the date'),
  payment_method: z.string(),
  notes: z.string().max(2000, 'Keep notes under 2,000 characters'),
  branch_id: z.string(),
});
type FormData = z.infer<typeof schema>;
type ApiError = { response?: { data?: { message?: string; errors?: Record<string, string[]> } } };

interface Expense {
  id: number;
  reference: string;
  description: string;
  amount: string | number;
  expense_date: string;
  expense_category_id: number;
  payment_method?: string | null;
  notes?: string | null;
  category?: { name: string } | null;
  branch?: { name: string } | null;
}
interface Category { id: number; name: string }

/** Today in the browser's own time zone (toISOString would give the UTC date). */
function today(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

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

  const { register, handleSubmit, setError, formState: { errors, dirtyFields } } = useForm<FormData>({
    resolver: zodResolver(schema),
    defaultValues: expense
      ? {
          description: expense.description ?? '',
          amount: String(Number((Number(expense.amount) * rate).toFixed(2))),
          expense_category_id: String(expense.expense_category_id ?? ''),
          expense_date: String(expense.expense_date ?? '').slice(0, 10),
          payment_method: expense.payment_method || 'cash',
          notes: expense.notes ?? '',
          branch_id: '',
        }
      : { description: '', amount: '', expense_category_id: '', expense_date: today(), payment_method: 'cash', notes: '', branch_id: defaultBranch },
  });

  // Amounts are stored in the base currency. An amount left as it was isn't
  // sent back through the exchange rate, so it doesn't drift.
  const toPayload = (d: FormData): Record<string, unknown> => ({
    description: d.description.trim(),
    expense_category_id: Number(d.expense_category_id),
    expense_date: d.expense_date,
    payment_method: d.payment_method,
    notes: d.notes.trim() || null,
    ...(!expense || dirtyFields.amount ? { amount: toUsd(Number(d.amount)) } : {}),
    ...(!expense && isAdmin && d.branch_id ? { branch_id: Number(d.branch_id) } : {}),
  });

  const mutation = useMutation({
    mutationFn: (payload: Record<string, unknown>) => expense
      ? offlineMutate(() => expensesApi.update(expense.id, payload), 'expenses', 'update', payload, expense.id)
      : offlineMutate(() => expensesApi.create(payload), 'expenses', 'create', payload),
    onSuccess: (result, payload) => {
      if (result.offline) { handleOfflineSuccess(qc, result, 'expenses', expense ? 'update' : 'create', payload, expense?.id); toast.success('Saved offline — will sync when server is back'); }
      else { toast.success(expense ? 'Expense updated' : 'Expense recorded'); qc.invalidateQueries({ queryKey: ['expenses'] }); }
      onClose();
    },
    onError: (e) => {
      const data = (e as ApiError)?.response?.data;
      for (const [field, messages] of Object.entries(data?.errors ?? {})) {
        if (field in schema.shape) setError(field as keyof FormData, { message: messages[0] });
      }
      toast.error(Object.values(data?.errors ?? {})[0]?.[0] || data?.message || 'Could not save the expense — check the connection to the server');
    },
  });

  const field = 'mt-1 w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500';
  const fieldError = (name: keyof FormData) => errors[name] && <p className="text-red-500 text-xs mt-1">{errors[name]?.message}</p>;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
      <div className="bg-white rounded-lg w-full max-w-md shadow-2xl" role="dialog" aria-modal="true" aria-labelledby="expense-title">
        <div className="flex items-center justify-between p-6 border-b">
          <h2 id="expense-title" className="text-lg font-bold">{expense ? 'Edit Expense' : 'Record Expense'}</h2>
          <button type="button" onClick={onClose} aria-label="Close"><X size={20} className="text-gray-400" /></button>
        </div>
        <form onSubmit={handleSubmit((d) => mutation.mutate(toPayload(d)))} className="p-6 space-y-4" noValidate>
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
              <label htmlFor="expense-date" className="text-sm font-medium text-gray-700">Date *</label>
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
            <div>
              <label htmlFor="expense-method" className="text-sm font-medium text-gray-700">Paid by</label>
              <select id="expense-method" {...register('payment_method')} className={field}>
                {Object.entries(PAYMENT_METHODS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select>
            </div>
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
          <div>
            <label htmlFor="expense-notes" className="text-sm font-medium text-gray-700">Notes</label>
            <textarea id="expense-notes" {...register('notes')} rows={2} className={`${field} resize-none`} />
            {fieldError('notes')}
          </div>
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

export default function ExpensesPage() {
  const [search, setSearch] = useState('');
  const [branchId, setBranchId] = useState('');
  const [page, setPage] = useState(1);
  const [modal, setModal] = useState<{ open: boolean; expense?: Expense }>({ open: false });
  const qc = useQueryClient();
  const { format: formatMoney } = useCurrencyStore();
  const isAdmin = useAuthStore((s) => s.hasRole('admin'));
  const ownBranch = useAuthStore((s) => s.user?.branch?.id);

  const { data, isLoading } = useQuery({ queryKey: ['expenses', search, branchId, page], queryFn: () => expensesApi.list({ search: search || undefined, page, per_page: 20, ...(branchId ? { branch_id: Number(branchId) } : {}) }).then(r => r.data?.data) });
  const { data: catData } = useQuery({ queryKey: ['expense-categories'], queryFn: () => expensesApi.categories().then(r => r.data?.data || []) });
  const deleteMutation = useMutation({
    mutationFn: (id: number) => offlineMutate(() => expensesApi.delete(id), 'expenses', 'delete', {}, id),
    onSuccess: (result, id) => {
      if (result.offline) { handleOfflineSuccess(qc, result, 'expenses', 'delete', {}, id); toast.success('Deleted offline — will sync when server is back'); }
      else { toast.success('Expense deleted'); qc.invalidateQueries({ queryKey: ['expenses'] }); }
    },
    onError: (e) => toast.error((e as ApiError)?.response?.data?.message || 'Could not delete the expense'),
  });

  const expenses: Expense[] = data?.data || [];
  const meta = data?.meta ?? data;
  const categories: Category[] = catData || [];
  const headings = ['Reference', 'Description', 'Date', 'Category', ...(isAdmin ? ['Branch'] : []), 'Amount', 'Paid by', 'Actions'];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div><h1 className="text-2xl font-bold text-gray-900">Expenses</h1><p className="text-gray-500 text-sm">Track business expenses</p></div>
        <button type="button" onClick={() => setModal({ open: true })} className="flex items-center gap-2 bg-amber-500 hover:bg-amber-600 text-gray-900 font-semibold px-4 py-2.5 rounded-md text-sm"><Plus size={16} /> Record Expense</button>
      </div>
      <div className="bg-white rounded-md shadow-sm border border-gray-100 overflow-hidden">
        <div className="p-4 border-b border-gray-100 flex flex-wrap gap-3 items-center">
          <div className="relative flex-1 max-w-sm"><Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" /><input value={search} onChange={(e) => { setSearch(e.target.value); setPage(1); }} placeholder="Search expenses..." aria-label="Search expenses" className="w-full pl-9 pr-4 py-2 border border-gray-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-amber-500" /></div>
          <BranchFilter value={branchId} onChange={(v) => { setBranchId(v); setPage(1); }} />
        </div>
        {isLoading ? <div className="flex justify-center py-12"><Loader2 size={28} className="animate-spin text-amber-500" /></div> : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[800px]">
              <thead className="bg-gray-50"><tr>{headings.map(h => <th key={h} className={`px-4 py-3 text-xs font-semibold text-gray-500 uppercase tracking-wider ${h === 'Amount' ? 'text-right' : 'text-left'}`}>{h}</th>)}</tr></thead>
              <tbody className="divide-y divide-gray-100">
                {expenses.length === 0 ? <tr><td colSpan={headings.length} className="text-center py-12 text-gray-400"><CreditCard size={32} className="mx-auto mb-2" /><p>No expenses recorded</p></td></tr>
                  : expenses.map((e) => (
                    <tr key={e.id} className="hover:bg-gray-50">
                      <td className="px-4 py-3 text-sm font-mono text-gray-600">{e.reference}</td>
                      <td className="px-4 py-3 text-sm font-medium text-gray-900">
                        {e.description}
                        {e.notes && <p className="text-xs font-normal text-gray-400 mt-0.5">{e.notes}</p>}
                      </td>
                      <td className="px-4 py-3 text-sm text-gray-600 whitespace-nowrap">{format(new Date(`${String(e.expense_date).slice(0, 10)}T00:00:00`), 'dd MMM yyyy')}</td>
                      <td className="px-4 py-3 text-sm text-gray-600">{e.category?.name || '—'}</td>
                      {isAdmin && <td className="px-4 py-3 text-sm text-gray-600">{e.branch?.name || '—'}</td>}
                      <td className="px-4 py-3 text-sm font-semibold text-red-600 text-right tabular-nums whitespace-nowrap">{formatMoney(Number(e.amount))}</td>
                      <td className="px-4 py-3 text-sm text-gray-600">{e.payment_method ? (PAYMENT_METHODS[e.payment_method] ?? e.payment_method) : '—'}</td>
                      <td className="px-4 py-3 text-right">
                        <RowActionsMenu
                          actions={[
                            { label: 'Edit', icon: <Edit size={14} />, onClick: () => setModal({ open: true, expense: e }) },
                            { label: 'Delete', icon: <Trash2 size={14} />, danger: true, onClick: () => { if (confirm('Delete this expense?')) deleteMutation.mutate(e.id); } },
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
    </div>
  );
}
