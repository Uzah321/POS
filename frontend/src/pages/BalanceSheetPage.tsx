import { Fragment, useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, CheckCircle2, Download, History, Info, Loader2, Pencil, Plus, Save, Scale, Trash2, X } from 'lucide-react';
import toast from 'react-hot-toast';
import { balanceSheetApi, branchesApi } from '../api';
import BranchFilter from '../components/BranchFilter';
import { useAuthStore } from '../stores/authStore';
import { useCurrencyStore } from '../stores/currencyStore';
import { exportToExcel } from '../utils/excel';

type SectionKey = 'current_assets' | 'fixed_assets' | 'current_liabilities' | 'long_term_liabilities' | 'equity';

interface Line {
  key: string;
  name: string;
  amount: number;
  auto: boolean;
  detail?: string;
  link?: string;
  id?: number;
  section?: SectionKey;
  notes?: string | null;
  branch_id?: number | null;
  branch?: string | null;
  updated_by?: string | null;
}
interface Section { key: SectionKey; title: string; lines: Line[]; total: number }
interface Totals {
  current_assets: number; fixed_assets: number; total_assets: number;
  current_liabilities: number; long_term_liabilities: number; total_liabilities: number;
  net_assets: number; equity_entered: number; retained_profit: number; total_equity: number;
  liabilities_and_equity: number; working_capital: number; current_ratio: number | null;
}
interface Sheet {
  as_at: string; branch_id: number | null; branch: string | null; sections: Section[]; totals: Totals;
  entered_lines: number; cash_counts: { branch: string | null; date: string | null; amount: number }[];
}
type ApiError = { response?: { data?: { message?: string; errors?: Record<string, string[]> } } };
type ErrorText = (e: unknown, fallback: string) => string;

interface SnapshotSummary { id: number; label: string; as_at: string; automatic: boolean; saved_by: string | null; total_assets: number; total_liabilities: number; net_assets: number }
interface Snapshot { id: number; label: string; as_at: string; automatic: boolean; saved_by: string | null; sheet: Sheet }

const GROUPS: { title: string; sections: SectionKey[]; totalLabel: string; totalKey: keyof Totals }[] = [
  { title: 'Assets', sections: ['current_assets', 'fixed_assets'], totalLabel: 'Total assets', totalKey: 'total_assets' },
  { title: 'Liabilities', sections: ['current_liabilities', 'long_term_liabilities'], totalLabel: 'Total liabilities', totalKey: 'total_liabilities' },
  { title: "Owner's equity", sections: ['equity'], totalLabel: 'Total equity', totalKey: 'total_equity' },
];

const SECTIONS: Record<SectionKey, { title: string; hint: string; suggestions: string[] }> = {
  current_assets: {
    title: 'Current assets',
    hint: 'Money, and what turns into money within a year.',
    suggestions: ['Cash in tills and safe', 'Bank account', 'Mobile money wallet', 'Card payments not yet in the bank', 'Money customers owe us', 'Rent paid in advance'],
  },
  fixed_assets: {
    title: 'Fixed assets',
    hint: 'What the business owns and uses for years — at what it is worth today.',
    suggestions: ['Shop fittings and shelving', 'Fridges and freezers', 'Kitchen equipment', 'Tills, scales and computers', 'Furniture', 'Vehicles', 'Land and buildings'],
  },
  current_liabilities: {
    title: 'Current liabilities',
    hint: 'What the business must pay within a year.',
    suggestions: ['Owed to suppliers', 'VAT owed to ZIMRA', 'PAYE and NSSA owed', 'Rent owed', 'Bank overdraft', 'Loan repayments due this year'],
  },
  long_term_liabilities: {
    title: 'Long-term liabilities',
    hint: 'Debts due after more than a year.',
    suggestions: ['Bank loan', 'Loan from the owner', 'Equipment finance'],
  },
  equity: {
    title: "Owner's equity",
    hint: 'Money the owners put in, less what they took out (drawings go in as a negative amount).',
    suggestions: ["Owner's capital", "Partners' capital", 'Share capital', 'Drawings'],
  },
};

/** The permission each page an "Auto" line links to needs (as in App.tsx) — no link for someone who can't open it. */
const LINK_PERMS: Record<string, string[]> = {
  '/inventory': ['view_inventory'],
  '/ingredients': ['view_inventory'],
  '/ecocash': [],
  '/salaries': ['view_reports'],
  '/commissions': ['view_reports'],
  '/laybys': ['create_sales'],
  '/loyalty': ['view_loyalty'],
};

const when = (iso?: string | null) => (iso ? new Date(iso).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '');
const day = (iso?: string | null) => (iso ? new Date(iso).toLocaleDateString([], { dateStyle: 'medium' }) : '');

export default function BalanceSheetPage() {
  const qc = useQueryClient();
  const { format, activeCurrency } = useCurrencyStore();
  const isAdmin = useAuthStore((s) => s.hasRole('admin'));
  const canManage = useAuthStore((s) => s.hasRole('admin') || s.hasPermission('manage_balance_sheet'));
  const hasPermission = useAuthStore((s) => s.hasPermission);
  const canOpen = (link: string) => {
    const perms = LINK_PERMS[link];
    return isAdmin || (perms !== undefined && (perms.length === 0 || perms.some(hasPermission)));
  };

  const [branchId, setBranchId] = useState('');
  const [compareId, setCompareId] = useState('');
  const [viewingId, setViewingId] = useState<number | null>(null);
  const [editing, setEditing] = useState<{ section: SectionKey; line?: Line } | null>(null);
  const [savingCopy, setSavingCopy] = useState(false);
  const params = branchId ? { branch_id: Number(branchId) } : {};

  const live = useQuery({
    queryKey: ['balance-sheet', params],
    queryFn: () => balanceSheetApi.get(params).then((r) => r.data?.data as Sheet),
  });
  const copies = useQuery({
    queryKey: ['balance-sheet-snapshots', params],
    queryFn: () => balanceSheetApi.snapshots(params).then((r) => (r.data?.data ?? []) as SnapshotSummary[]),
  });
  const viewing = useQuery({
    queryKey: ['balance-sheet-snapshot', viewingId],
    enabled: viewingId !== null,
    queryFn: () => balanceSheetApi.snapshot(viewingId as number).then((r) => r.data?.data as Snapshot),
  });
  const compare = useQuery({
    queryKey: ['balance-sheet-snapshot', Number(compareId)],
    enabled: !!compareId && viewingId === null,
    queryFn: () => balanceSheetApi.snapshot(Number(compareId)).then((r) => r.data?.data as Snapshot),
  });

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ['balance-sheet'] });
    qc.invalidateQueries({ queryKey: ['balance-sheet-snapshots'] });
  };
  const errorText: ErrorText = (e, fallback) => {
    const data = (e as ApiError)?.response?.data;
    return Object.values(data?.errors ?? {})[0]?.[0] || data?.message || fallback;
  };

  const removeLine = useMutation({
    mutationFn: (id: number) => balanceSheetApi.removeLine(id),
    onSuccess: () => { toast.success('Line removed'); refresh(); },
    onError: (e) => toast.error(errorText(e, 'Could not remove the line')),
  });
  const removeCopy = useMutation({
    mutationFn: (id: number) => balanceSheetApi.removeSnapshot(id),
    onSuccess: (_r, id) => {
      toast.success('Saved copy deleted');
      if (viewingId === id) setViewingId(null);
      if (Number(compareId) === id) setCompareId('');
      refresh();
    },
    onError: (e) => toast.error(errorText(e, 'Could not delete the saved copy')),
  });

  const changeBranch = (v: string) => { setBranchId(v); setCompareId(''); setViewingId(null); };

  const inCopy = viewingId !== null;
  const sheet = inCopy ? viewing.data?.sheet : live.data;
  const loading = inCopy ? viewing.isLoading : live.isLoading;
  const failed = inCopy ? viewing.isError : live.isError;
  const then = !inCopy && compareId ? compare.data : undefined;
  const editable = canManage && !inCopy;
  const code = activeCurrency?.code ?? 'USD';

  const exportSheet = () => {
    if (!sheet) return;
    const rate = activeCurrency?.exchange_rate ?? 1;
    const money = (usd?: number) => (usd === undefined ? '' : Math.round(usd * rate * 100) / 100);
    const thenLines = lineMap(then?.sheet);
    const thenSections = sectionMap(then?.sheet);
    const cols = (now?: number, before?: number) => (then ? [money(before), money(now)] : [money(now)]);
    const rows: (string | number)[][] = [
      ['Balance sheet', ...(then ? ['', ''] : [''])],
      [sheet.branch ? `Branch: ${sheet.branch}` : 'The whole business'],
      [`As at ${when(sheet.as_at)}`],
      [`Amounts in ${code}`],
      [],
      ['', ...(then ? [`${then.label} (${day(then.as_at)})`, 'Now'] : ['Amount'])],
    ];
    for (const group of GROUPS) {
      rows.push([group.title.toUpperCase()]);
      for (const key of group.sections) {
        const section = sheet.sections.find((s) => s.key === key);
        if (!section) continue;
        if (group.sections.length > 1) rows.push([section.title]);
        for (const line of section.lines) rows.push([`  ${line.name}`, ...cols(line.amount, thenLines.get(line.key))]);
        for (const line of thenOnly(section, then?.sheet)) rows.push([`  ${line.name}`, ...cols(undefined, line.amount)]);
        if (group.sections.length > 1) rows.push([`Total ${section.title.toLowerCase()}`, ...cols(section.total, thenSections.get(key))]);
      }
      rows.push([group.totalLabel, ...cols(sheet.totals[group.totalKey] as number, then?.sheet.totals[group.totalKey] as number | undefined)]);
      rows.push([]);
    }
    rows.push(['Total liabilities and equity', ...cols(sheet.totals.liabilities_and_equity, then?.sheet.totals.liabilities_and_equity)]);
    exportToExcel(rows, `balance-sheet-${sheet.as_at.slice(0, 10)}`, 'Balance sheet');
  };

  const t = sheet?.totals;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-gray-900 flex items-center gap-2"><Scale size={22} className="text-blue-600" /> Balance Sheet</h1>
          <p className="text-gray-500 text-sm">
            What the business owns, what it owes, and what is left for the owners{sheet ? ` — as at ${when(sheet.as_at)}` : ''}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <BranchFilter value={branchId} onChange={changeBranch} />
          {!inCopy && (
            <label className="inline-flex items-center gap-2 border border-gray-200 bg-white rounded-lg px-3 py-2 text-sm">
              <History size={14} className="text-gray-400" />
              <select value={compareId} onChange={(e) => setCompareId(e.target.value)} className="bg-transparent focus:outline-none max-w-[220px]" aria-label="Compare with a saved copy">
                <option value="">Compare with…</option>
                {(copies.data ?? []).map((c) => <option key={c.id} value={c.id}>{c.label} ({day(c.as_at)})</option>)}
              </select>
            </label>
          )}
          <button type="button" onClick={exportSheet} disabled={!sheet} className="inline-flex items-center gap-2 border border-gray-300 bg-white text-gray-700 px-3 py-2 rounded-md text-sm hover:bg-gray-50 disabled:opacity-50">
            <Download size={14} /> Export
          </button>
          {editable && (
            <button type="button" onClick={() => setSavingCopy(true)} disabled={!sheet} className="inline-flex items-center gap-2 bg-blue-600 hover:bg-blue-700 text-white font-semibold px-4 py-2 rounded-md text-sm disabled:opacity-50">
              <Save size={14} /> Save a copy
            </button>
          )}
        </div>
      </div>

      {inCopy && viewing.data && (
        <div className="flex flex-wrap items-center justify-between gap-3 text-sm text-blue-900 bg-blue-50 border border-blue-200 rounded-md px-4 py-3">
          <p>
            <span className="font-semibold">Saved copy: {viewing.data.label}</span>, as at {when(viewing.data.as_at)}
            {viewing.data.saved_by ? ` · saved by ${viewing.data.saved_by}` : viewing.data.automatic ? ' · saved automatically at month end' : ''}.
            {' '}These figures stay as they were.
          </p>
          <button type="button" onClick={() => setViewingId(null)} className="inline-flex items-center gap-1.5 font-semibold underline">
            <ArrowLeft size={14} /> Back to today's figures
          </button>
        </div>
      )}

      {!inCopy && sheet && sheet.entered_lines === 0 && (
        <div className="flex gap-3 text-sm text-amber-900 bg-amber-50 border border-amber-200 rounded-md px-4 py-3">
          <Info size={18} className="flex-shrink-0 mt-0.5 text-amber-600" />
          <p>
            Only the figures the system records are filled in so far. Add your bank and cash balances, equipment, what you owe suppliers,
            loans and the capital put in{canManage ? ' with “Add a line” under each heading' : ' (an admin or accountant can add them)'} — until then, equity shows only what the system knows.
          </p>
        </div>
      )}

      {loading ? (
        <div className="flex justify-center py-16"><Loader2 size={28} className="animate-spin text-blue-500" /></div>
      ) : failed || !sheet || !t ? (
        <p className="text-sm text-red-600">Couldn't load the balance sheet — check the connection to the server.</p>
      ) : (
        <>
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
            <Tile label="Total assets" value={format(t.total_assets)} hint={`${format(t.current_assets)} current · ${format(t.fixed_assets)} fixed`} />
            <Tile label="Total liabilities" value={format(t.total_liabilities)} hint={`${format(t.current_liabilities)} due within a year`} />
            <Tile label="Owner's equity" value={format(t.net_assets)} hint={t.net_assets < 0 ? 'The business owes more than it owns' : 'Assets less liabilities'} warn={t.net_assets < 0} />
            <Tile
              label="Current ratio"
              value={t.current_ratio === null ? '—' : t.current_ratio.toFixed(2)}
              hint={t.current_ratio === null ? 'Nothing due within a year' : t.current_ratio >= 1 ? 'Current assets cover what is due this year' : 'Less on hand than is due this year'}
              warn={t.current_ratio !== null && t.current_ratio < 1}
            />
          </div>

          <div className="grid grid-cols-1 xl:grid-cols-3 gap-6 items-start">
            <Statement
              sheet={sheet}
              then={then}
              editable={editable}
              showBranch={!sheet.branch_id}
              canOpen={canOpen}
              format={format}
              onAdd={(section) => setEditing({ section })}
              onEdit={(line) => setEditing({ section: line.section ?? 'current_assets', line })}
              onRemove={(line) => { if (line.id && confirm(`Remove “${line.name}” from the balance sheet?`)) removeLine.mutate(line.id); }}
            />

            <div className="space-y-6">
              <div className="bg-white rounded-md border border-gray-100 shadow-sm overflow-hidden">
                <div className="px-5 py-4 border-b border-gray-100 flex items-center gap-2">
                  <History size={16} className="text-blue-600" />
                  <h2 className="font-semibold text-gray-900">Saved copies</h2>
                </div>
                <div className="p-5 space-y-3">
                  <p className="text-xs text-gray-500">Stock can't be valued again for a past date, so a copy is kept automatically at the end of every month. Save one yourself any time.</p>
                  {copies.isLoading ? (
                    <Loader2 size={18} className="animate-spin text-gray-400" />
                  ) : (copies.data ?? []).length === 0 ? (
                    <p className="text-sm text-gray-400">No saved copies yet.</p>
                  ) : (
                    <ul className="divide-y divide-gray-100 -mx-1">
                      {(copies.data ?? []).map((c) => (
                        <li key={c.id} className={`px-1 py-2.5 flex items-start justify-between gap-3 ${viewingId === c.id ? 'bg-blue-50 rounded' : ''}`}>
                          <div className="min-w-0">
                            <p className="text-sm font-medium text-gray-900 truncate">{c.label}</p>
                            <p className="text-xs text-gray-500">{when(c.as_at)}{c.automatic ? ' · automatic' : c.saved_by ? ` · ${c.saved_by}` : ''}</p>
                            <p className="text-xs text-gray-500 tabular-nums">Equity {format(c.net_assets)}</p>
                          </div>
                          <div className="flex items-center gap-1 flex-shrink-0">
                            <button type="button" onClick={() => { setViewingId(c.id); setCompareId(''); }} className="text-xs font-semibold text-blue-700 hover:underline px-1.5 py-1">View</button>
                            {!inCopy && (
                              <button type="button" onClick={() => setCompareId(String(c.id))} className="text-xs font-semibold text-blue-700 hover:underline px-1.5 py-1">Compare</button>
                            )}
                            {canManage && (
                              <button type="button" aria-label={`Delete ${c.label}`} title="Delete" onClick={() => { if (confirm(`Delete the saved copy “${c.label}”?`)) removeCopy.mutate(c.id); }} className="p-1 text-gray-400 hover:text-red-600">
                                <Trash2 size={14} />
                              </button>
                            )}
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </div>

              <div className="bg-white rounded-md border border-gray-100 shadow-sm p-5 space-y-3 text-sm text-gray-700">
                <h2 className="font-semibold text-gray-900">Where the figures come from</h2>
                <p><span className="font-medium">Filled in by the system</span> (marked “Auto”): stock and ingredients at cost, the EcoCash float, salaries and commission not yet paid, layby deposits held, and loyalty points customers can still spend.</p>
                <p><span className="font-medium">Entered by you:</span> bank and cash balances, equipment, what you owe suppliers and ZIMRA, loans, and the capital put in. Update them when they change — at least at each month end.</p>
                <p><span className="font-medium">Retained profit</span> is what is left: assets, less liabilities, less the equity lines entered. So the sheet always balances; how true it is depends on the lines entered.</p>
                {sheet.cash_counts.length > 0 && (
                  <div className="pt-2 border-t border-gray-100">
                    <p className="font-medium text-gray-900 mb-1">Cash counted at the last End of Day</p>
                    <ul className="space-y-0.5 text-gray-600">
                      {sheet.cash_counts.map((c, i) => (
                        <li key={i} className="flex justify-between gap-3">
                          <span>{c.branch ?? 'Branch'}{c.date ? `, ${day(c.date)}` : ''}</span>
                          <span className="tabular-nums">{format(c.amount)}</span>
                        </li>
                      ))}
                    </ul>
                    <p className="text-xs text-gray-400 mt-1">A guide for the cash line — the system doesn't know what was banked since.</p>
                  </div>
                )}
              </div>
            </div>
          </div>
        </>
      )}

      {editing && sheet && (
        <LineModal
          section={editing.section}
          line={editing.line}
          isAdmin={isAdmin}
          defaultBranch={editing.line ? (editing.line.branch_id ? String(editing.line.branch_id) : '') : branchId}
          cashCounts={sheet.cash_counts}
          onClose={() => setEditing(null)}
          onSaved={() => { setEditing(null); refresh(); }}
          errorText={errorText}
        />
      )}
      {savingCopy && (
        <SaveCopyModal
          branchId={branchId}
          onClose={() => setSavingCopy(false)}
          onSaved={() => { setSavingCopy(false); refresh(); }}
          errorText={errorText}
        />
      )}
    </div>
  );
}

function Tile({ label, value, hint, warn }: { label: string; value: string; hint: string; warn?: boolean }) {
  return (
    <div className="bg-white rounded-md p-5 shadow-sm border border-gray-100">
      <p className="text-sm text-gray-500">{label}</p>
      <p className="text-2xl font-bold text-gray-900 mt-1 tabular-nums">{value}</p>
      <p className={`text-xs mt-1 ${warn ? 'text-red-600' : 'text-gray-400'}`}>{hint}</p>
    </div>
  );
}

/** Each line's amount in a saved copy, by line key. */
function lineMap(sheet?: Sheet): Map<string, number> {
  return new Map((sheet?.sections ?? []).flatMap((s) => s.lines.map((l) => [l.key, l.amount] as const)));
}
function sectionMap(sheet?: Sheet): Map<SectionKey, number> {
  return new Map((sheet?.sections ?? []).map((s) => [s.key, s.total] as const));
}
/** Lines a saved copy had in this section that today's sheet no longer has. */
function thenOnly(section: Section, then?: Sheet): Line[] {
  if (!then) return [];
  const now = new Set(section.lines.map((l) => l.key));
  return then.sections.find((s) => s.key === section.key)?.lines.filter((l) => !now.has(l.key)) ?? [];
}

function Statement({ sheet, then, editable, showBranch, canOpen, format, onAdd, onEdit, onRemove }: {
  sheet: Sheet;
  then?: Snapshot;
  editable: boolean;
  showBranch: boolean;
  canOpen: (link: string) => boolean;
  format: (usd: number) => string;
  onAdd: (section: SectionKey) => void;
  onEdit: (line: Line) => void;
  onRemove: (line: Line) => void;
}) {
  const thenLines = lineMap(then?.sheet);
  const thenSections = sectionMap(then?.sheet);
  const amount = (v: number | undefined) => (v === undefined ? <span className="text-gray-300">—</span> : format(v));
  const cells = (now: number | undefined, before: number | undefined, cls = '') => (
    <>
      {then && <td className={`px-4 py-2.5 text-right tabular-nums text-gray-500 whitespace-nowrap ${cls}`}>{amount(before)}</td>}
      <td className={`px-5 py-2.5 text-right tabular-nums whitespace-nowrap ${cls}`}>{amount(now)}</td>
    </>
  );
  const cols = then ? 3 : 2;

  const lineRow = (line: Line, now: number | undefined, before: number | undefined) => (
    <tr key={line.key} className="border-t border-gray-50 align-top">
      <td className="pl-9 pr-4 py-2.5">
        <div className="flex items-start gap-2">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
              {line.auto && line.link && canOpen(line.link) ? (
                <Link to={line.link} className="text-gray-800 hover:text-blue-700 hover:underline">{line.name}</Link>
              ) : (
                <span className="text-gray-800">{line.name}</span>
              )}
              {line.auto && <span className="text-[10px] font-semibold uppercase tracking-wide text-gray-500 bg-gray-100 rounded px-1.5 py-0.5">Auto</span>}
              {!line.auto && showBranch && <span className="text-[11px] text-gray-500 border border-gray-200 rounded px-1.5">{line.branch ?? 'Whole business'}</span>}
            </div>
            {(line.detail || line.notes) && <p className="text-xs text-gray-500 mt-0.5">{line.detail ?? line.notes}</p>}
          </div>
          {editable && !line.auto && now !== undefined && (
            <div className="flex items-center gap-0.5 flex-shrink-0">
              <button type="button" onClick={() => onEdit(line)} aria-label={`Edit ${line.name}`} title="Edit" className="p-1 text-gray-400 hover:text-blue-700"><Pencil size={13} /></button>
              <button type="button" onClick={() => onRemove(line)} aria-label={`Remove ${line.name}`} title="Remove" className="p-1 text-gray-400 hover:text-red-600"><Trash2 size={13} /></button>
            </div>
          )}
        </div>
      </td>
      {cells(now, before, 'text-gray-800')}
    </tr>
  );

  return (
    <div className="xl:col-span-2 bg-white rounded-md border border-gray-100 shadow-sm overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-gray-100 text-xs text-gray-500">
            <th className="px-5 py-3 text-left font-semibold">{sheet.branch ? sheet.branch : 'The whole business'}</th>
            {then && <th className="px-4 py-3 text-right font-semibold">{then.label}<span className="block font-normal">{day(then.as_at)}</span></th>}
            <th className="px-5 py-3 text-right font-semibold">{then ? 'Now' : 'Amount'}</th>
          </tr>
        </thead>
        {GROUPS.map((group) => (
          <tbody key={group.title}>
            <tr>
              <th colSpan={cols} className="px-5 pt-5 pb-1 text-left text-xs font-bold uppercase tracking-wider text-blue-700">{group.title}</th>
            </tr>
            {group.sections.map((key) => {
              const section = sheet.sections.find((s) => s.key === key);
              if (!section) return null;
              const gone = thenOnly(section, then?.sheet);
              const multi = group.sections.length > 1;
              return (
                <Fragment key={key}>
                  {multi ? (
                    <tr>
                      <th colSpan={cols} className="px-5 pt-3 pb-1 text-left font-semibold text-gray-900">
                        {section.title} <span className="font-normal text-xs text-gray-400 ml-1">{SECTIONS[key].hint}</span>
                      </th>
                    </tr>
                  ) : (
                    <tr>
                      <td colSpan={cols} className="px-5 pb-1 text-xs text-gray-400">{SECTIONS[key].hint}</td>
                    </tr>
                  )}
                  {section.lines.map((line) => lineRow(line, line.amount, then ? thenLines.get(line.key) : undefined))}
                  {gone.map((line) => lineRow({ ...line, key: `gone-${line.key}` }, undefined, line.amount))}
                  {editable && (
                    <tr>
                      <td colSpan={cols} className="pl-9 pr-5 py-1.5">
                        <button type="button" onClick={() => onAdd(key)} className="inline-flex items-center gap-1 text-xs font-semibold text-blue-700 hover:underline">
                          <Plus size={13} /> Add a line
                        </button>
                      </td>
                    </tr>
                  )}
                  {multi && (
                    <tr className="border-t border-gray-200">
                      <td className="px-5 py-2.5 font-medium text-gray-700">Total {section.title.toLowerCase()}</td>
                      {cells(section.total, then ? thenSections.get(key) : undefined, 'font-medium text-gray-900')}
                    </tr>
                  )}
                </Fragment>
              );
            })}
            <tr className="bg-gray-50 border-y border-gray-200">
              <td className="px-5 py-3 font-bold text-gray-900">{group.totalLabel}</td>
              {cells(sheet.totals[group.totalKey] as number, then?.sheet.totals[group.totalKey] as number | undefined, 'font-bold text-gray-900')}
            </tr>
          </tbody>
        ))}
        <tbody>
          <tr className="bg-blue-50 border-t-2 border-blue-200">
            <td className="px-5 py-3.5 font-bold text-blue-900">
              Total liabilities and equity
              <span className="flex items-center gap-1 text-xs font-normal text-blue-800 mt-0.5"><CheckCircle2 size={13} /> Equals total assets</span>
            </td>
            {cells(sheet.totals.liabilities_and_equity, then?.sheet.totals.liabilities_and_equity, 'font-bold text-blue-900 text-base')}
          </tr>
        </tbody>
      </table>
    </div>
  );
}

function LineModal({ section: initialSection, line, isAdmin, defaultBranch, cashCounts, onClose, onSaved, errorText }: {
  section: SectionKey;
  line?: Line;
  isAdmin: boolean;
  defaultBranch: string;
  cashCounts: Sheet['cash_counts'];
  onClose: () => void;
  onSaved: () => void;
  errorText: ErrorText;
}) {
  const { activeCurrency, toUsd, format } = useCurrencyStore();
  const rate = activeCurrency?.exchange_rate ?? 1;
  const [section, setSection] = useState<SectionKey>(initialSection);
  const [name, setName] = useState(line?.name ?? '');
  const [amount, setAmount] = useState(line ? String(Number((line.amount * rate).toFixed(2))) : '');
  const [amountTouched, setAmountTouched] = useState(false);
  const [notes, setNotes] = useState(line?.notes ?? '');
  const [branch, setBranch] = useState(defaultBranch);

  const { data: branches = [] } = useQuery({
    queryKey: ['branches'],
    queryFn: () => branchesApi.list().then((r) => r.data?.data || []),
    staleTime: 120000,
    enabled: isAdmin,
  });

  const save = useMutation({
    mutationFn: () => {
      const payload: { section: string; name: string; notes: string | null; amount?: number; branch_id?: number | null } = {
        section, name: name.trim(), notes: notes.trim() || null,
      };
      // Unchanged amounts aren't sent back through the exchange rate, so they don't drift.
      if (!line || amountTouched) payload.amount = toUsd(Number(amount));
      if (isAdmin) payload.branch_id = branch ? Number(branch) : null;
      return line?.id ? balanceSheetApi.updateLine(line.id, payload) : balanceSheetApi.addLine(payload as Required<typeof payload>);
    },
    onSuccess: () => { toast.success(line ? 'Line updated' : 'Line added'); onSaved(); },
    onError: (e) => toast.error(errorText(e, 'Could not save the line')),
  });

  const field = 'mt-1 w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500';
  const valid = name.trim() !== '' && amount.trim() !== '' && Number.isFinite(Number(amount));

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
      <div className="bg-white rounded-lg w-full max-w-md shadow-2xl" role="dialog" aria-modal="true" aria-labelledby="bs-line-title">
        <div className="flex items-center justify-between p-6 border-b">
          <h2 id="bs-line-title" className="text-lg font-bold">{line ? 'Edit line' : 'Add a line'}</h2>
          <button type="button" onClick={onClose} aria-label="Close"><X size={20} className="text-gray-400" /></button>
        </div>
        <form onSubmit={(e) => { e.preventDefault(); if (valid) save.mutate(); }} className="p-6 space-y-4">
          <div>
            <label className="text-sm font-medium text-gray-700" htmlFor="bs-section">Goes under</label>
            <select id="bs-section" value={section} onChange={(e) => setSection(e.target.value as SectionKey)} className={field}>
              {(Object.keys(SECTIONS) as SectionKey[]).map((k) => <option key={k} value={k}>{SECTIONS[k].title}</option>)}
            </select>
            <p className="text-xs text-gray-400 mt-1">{SECTIONS[section].hint}</p>
          </div>
          <div>
            <label className="text-sm font-medium text-gray-700" htmlFor="bs-name">Name</label>
            <input id="bs-name" value={name} onChange={(e) => setName(e.target.value)} list="bs-suggestions" maxLength={120} placeholder={SECTIONS[section].suggestions[0]} className={field} autoFocus />
            <datalist id="bs-suggestions">
              {SECTIONS[section].suggestions.map((s) => <option key={s} value={s} />)}
            </datalist>
          </div>
          <div>
            <label className="text-sm font-medium text-gray-700" htmlFor="bs-amount">Amount <span className="text-gray-400 font-normal">({activeCurrency?.code ?? 'USD'})</span></label>
            <input id="bs-amount" type="number" step="any" value={amount} onChange={(e) => { setAmount(e.target.value); setAmountTouched(true); }} className={field} placeholder="0.00" />
            <p className="text-xs text-gray-400 mt-1">
              {section === 'equity' ? 'Drawings, or anything that reduces equity, as a negative amount.' : section === 'fixed_assets' ? 'What it is worth today. Wear and tear can go in as a separate negative line.' : 'The amount on the date you are entering it.'}
            </p>
            {section === 'current_assets' && cashCounts.length > 0 && (
              <p className="text-xs text-gray-500 mt-1">
                Last End of Day cash count: {cashCounts.map((c) => `${c.branch ?? 'Branch'} ${format(c.amount)}${c.date ? ` (${day(c.date)})` : ''}`).join(' · ')}
              </p>
            )}
          </div>
          {isAdmin && (
            <div>
              <label className="text-sm font-medium text-gray-700" htmlFor="bs-branch">Belongs to</label>
              <select id="bs-branch" value={branch} onChange={(e) => setBranch(e.target.value)} className={field}>
                <option value="">The whole business (no one branch)</option>
                {(branches as { id: number; name: string }[]).map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
              </select>
            </div>
          )}
          <div>
            <label className="text-sm font-medium text-gray-700" htmlFor="bs-notes">Note <span className="text-gray-400 font-normal">(optional)</span></label>
            <input id="bs-notes" value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={1000} placeholder="e.g. Statement balance on 30 Nov" className={field} />
          </div>
          <div className="flex gap-3 pt-2">
            <button type="button" onClick={onClose} className="flex-1 border border-gray-300 text-gray-700 py-2.5 rounded-md text-sm font-medium hover:bg-gray-50">Cancel</button>
            <button type="submit" disabled={!valid || save.isPending} className="flex-1 bg-blue-600 hover:bg-blue-700 text-white font-semibold py-2.5 rounded-md text-sm flex items-center justify-center gap-2 disabled:opacity-60">
              {save.isPending && <Loader2 size={14} className="animate-spin" />}
              {line ? 'Save' : 'Add'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

function SaveCopyModal({ branchId, onClose, onSaved, errorText }: {
  branchId: string;
  onClose: () => void;
  onSaved: () => void;
  errorText: ErrorText;
}) {
  const [label, setLabel] = useState('');
  const save = useMutation({
    mutationFn: () => balanceSheetApi.save({ label: label.trim() || undefined, ...(branchId ? { branch_id: Number(branchId) } : {}) }),
    onSuccess: () => { toast.success('Balance sheet saved'); onSaved(); },
    onError: (e) => toast.error(errorText(e, 'Could not save the balance sheet')),
  });

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
      <div className="bg-white rounded-lg w-full max-w-sm shadow-2xl" role="dialog" aria-modal="true" aria-labelledby="bs-save-title">
        <div className="flex items-center justify-between p-6 border-b">
          <h2 id="bs-save-title" className="text-lg font-bold">Save a copy</h2>
          <button type="button" onClick={onClose} aria-label="Close"><X size={20} className="text-gray-400" /></button>
        </div>
        <form onSubmit={(e) => { e.preventDefault(); save.mutate(); }} className="p-6 space-y-4">
          <p className="text-sm text-gray-600">Keeps today's figures as they are, to look back on or compare with later.</p>
          <div>
            <label className="text-sm font-medium text-gray-700" htmlFor="bs-label">Name <span className="text-gray-400 font-normal">(optional)</span></label>
            <input id="bs-label" value={label} onChange={(e) => setLabel(e.target.value)} maxLength={120} placeholder="e.g. Year end 2026" autoFocus
              className="mt-1 w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" />
          </div>
          <div className="flex gap-3 pt-2">
            <button type="button" onClick={onClose} className="flex-1 border border-gray-300 text-gray-700 py-2.5 rounded-md text-sm font-medium hover:bg-gray-50">Cancel</button>
            <button type="submit" disabled={save.isPending} className="flex-1 bg-blue-600 hover:bg-blue-700 text-white font-semibold py-2.5 rounded-md text-sm flex items-center justify-center gap-2 disabled:opacity-60">
              {save.isPending && <Loader2 size={14} className="animate-spin" />} Save
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
