import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { inventoryApi, reportsApi, warehousesApi } from '../api';
import { Search, AlertTriangle, Loader2, Plus, FileSpreadsheet, ChefHat, PackageOpen, BarChart2 } from 'lucide-react';
import { useAuthStore } from '../stores/authStore';
import { useCurrencyStore } from '../stores/currencyStore';
import Pagination from '../components/ui/Pagination';
import BranchFilter from '../components/BranchFilter';
import BranchTag from '../components/BranchTag';
import { useShowBranchNames } from '../hooks/useBranchNames';
import InventoryImportModal from '../components/inventory/InventoryImportModal';
import AddStockModal from '../components/inventory/AddStockModal';
import IssueStockModal from '../components/inventory/IssueStockModal';
import { hasPart } from '../lib/edition';

export default function InventoryPage() {
  const [searchParams] = useSearchParams();
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  // Pre-selects the "low"/"out" filter when arriving from the notification bell
  const [filter, setFilter] = useState(searchParams.get('filter') ?? '');
  const [showImport, setShowImport] = useState(false);
  const [branchId, setBranchId] = useState('');
  // Every branch has its own copy of a product: on All Branches, say whose each one is.
  const showBranch = useShowBranchNames(branchId);

  const [showAddStock, setShowAddStock] = useState(false);
  const [showIssue, setShowIssue] = useState(false);

  const { data, isLoading } = useQuery({
    queryKey: ['inventory', search, page, filter, branchId],
    queryFn: () => inventoryApi.stockLevels({ search, page, per_page: 30, filter, ...(branchId ? { branch_id: Number(branchId) } : {}) }).then(r => r.data?.data),
  });

  // What the stock on hand cost and what it makes if it all sells. Cost prices
  // are report figures, so only someone who can open Reports sees them here.
  const { hasPermission, hasRole } = useAuthStore();
  const canSeeValue = hasRole('admin') || hasPermission('view_reports');
  const canIssue = hasPart('stock_issues') && (hasRole('admin') || hasPermission('manage_inventory'));
  const { format: fmt } = useCurrencyStore();
  const { data: valuation } = useQuery({
    // Under 'inventory' so every stock change that refreshes the list refreshes this too.
    queryKey: ['inventory', 'valuation', branchId],
    queryFn: () => reportsApi.stockValuation(branchId ? { branch_id: Number(branchId) } : {}).then(r => r.data?.data),
    enabled: canSeeValue,
  });

  const { data: warehousesData } = useQuery({
    queryKey: ['warehouses'],
    queryFn: () => warehousesApi.list().then(r => r.data?.data ?? []),
    staleTime: 60000,
  });
  const defaultWarehouseId: number = (warehousesData as any[])?.[0]?.id ?? 1;

  const stocks = data?.data || [];
  const meta = data?.meta ?? data; // the server sends the paging beside the rows

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">Inventory</h1>
          <p className="text-gray-500 text-sm">Monitor stock levels across all warehouses</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <BranchFilter value={branchId} onChange={(v) => { setBranchId(v); setPage(1); }} />
          {canSeeValue && hasPart('advanced_reports') && (
            <Link to="/reports?tab=Stock Movement"
              className="inline-flex items-center gap-2 border border-gray-200 bg-white hover:bg-gray-50 text-gray-700 font-semibold px-4 py-2.5 rounded-md text-sm transition-colors">
              <BarChart2 size={16} /> Movement report
            </Link>
          )}
          <button type="button" onClick={() => setShowImport(true)}
            className="inline-flex items-center gap-2 bg-blue-600 hover:bg-blue-700 text-white font-semibold px-4 py-2.5 rounded-md text-sm transition-colors shadow-sm">
            <FileSpreadsheet size={16} /> Import Excel
          </button>
          <button
            type="button"
            onClick={() => setShowAddStock(true)}
            className="inline-flex items-center gap-2 bg-green-600 hover:bg-green-700 text-white font-semibold px-4 py-2.5 rounded-md text-sm transition-colors shadow-sm"
          >
            <Plus size={16} /> Add Stock
          </button>
          {canIssue && (
            <button type="button" onClick={() => setShowIssue(true)}
              className="inline-flex items-center gap-2 bg-indigo-600 hover:bg-indigo-700 text-white font-semibold px-4 py-2.5 rounded-md text-sm transition-colors shadow-sm">
              <PackageOpen size={16} /> Issue Stock
            </button>
          )}
        </div>
      </div>

      {canSeeValue && valuation && (
        <div className="space-y-2">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div className="bg-white rounded-md p-5 shadow-sm border border-gray-100">
              <p className="text-sm text-gray-500">Stock at cost</p>
              <p className="text-2xl font-bold text-gray-900 mt-1">{fmt(Number(valuation.cost_value) || 0)}</p>
              <p className="text-xs text-gray-400 mt-1">{valuation.products_in_stock} products in stock</p>
            </div>
            <div className="bg-white rounded-md p-5 shadow-sm border border-gray-100">
              <p className="text-sm text-gray-500">Stock at selling price</p>
              <p className="text-2xl font-bold text-blue-600 mt-1">{fmt(Number(valuation.selling_value) || 0)}</p>
              <p className="text-xs text-gray-400 mt-1">At today's prices</p>
            </div>
            <div className="bg-white rounded-md p-5 shadow-sm border border-gray-100">
              <p className="text-sm text-gray-500">Expected profit</p>
              <p className={`text-2xl font-bold mt-1 ${Number(valuation.expected_profit) >= 0 ? 'text-green-600' : 'text-red-600'}`}>{fmt(Number(valuation.expected_profit) || 0)}</p>
              <p className="text-xs text-gray-400 mt-1">{valuation.margin}% margin if all of it sells</p>
            </div>
          </div>
          {(valuation.without_cost > 0 || valuation.without_price > 0) && (
            <p className="flex items-start gap-1.5 text-xs text-amber-700">
              <AlertTriangle size={13} className="mt-0.5 shrink-0" />
              <span>
                {[
                  valuation.without_cost > 0 && `${valuation.without_cost} in-stock product${valuation.without_cost === 1 ? ' has' : 's have'} no cost price, so the profit reads higher than it is`,
                  valuation.without_price > 0 && `${valuation.without_price} ${valuation.without_price === 1 ? 'has' : 'have'} no selling price, so it reads lower`,
                ].filter(Boolean).join('; ')}. Set the prices in Products.
              </span>
            </p>
          )}
        </div>
      )}

      <div className="bg-white rounded-md shadow-sm border border-gray-100 overflow-hidden">
        <div className="p-4 border-b border-gray-100 flex flex-wrap gap-3 items-center">
          <div className="relative flex-1 min-w-[200px]">
            <Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
            <input
              value={search}
              onChange={(e) => { setSearch(e.target.value); setPage(1); }}
              placeholder="Search products..."
              className="w-full pl-9 pr-4 py-2 border border-gray-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-amber-500"
            />
          </div>
          <select
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            className="border border-gray-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500"
          >
            <option value="">All Stock</option>
            <option value="low">Low Stock</option>
            <option value="out">Out of Stock</option>
          </select>
        </div>

        {isLoading ? (
          <div className="flex justify-center py-12"><Loader2 size={28} className="animate-spin text-amber-500" /></div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[800px]">
              <thead className="bg-gray-50">
                <tr>
                  {['Product', 'SKU', 'Category', 'Warehouse', 'Qty on Hand', 'Reorder Point', 'Status'].map(h => (
                    <th key={h} className="px-4 py-3 text-left text-xs font-semibold text-gray-500 uppercase tracking-wider">{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {stocks.length === 0 ? (
                  <tr><td colSpan={7} className="text-center py-12 text-gray-400">No products found</td></tr>
                ) : stocks.map((s: any, i: number) => {
                  // A made-to-order product (e.g. a pizza) never carries real `stocks`
                  // rows, so the raw stocks_sum_quantity aggregate is always 0 for it —
                  // use the total_stock accessor instead, which derives "how many more
                  // can be made" from the recipe's ingredient levels.
                  const qty = Number(s.made_to_order ? (s.total_stock ?? 0) : (s.stocks_sum_quantity ?? s.quantity ?? 0)); // "5.000" -> 5
                  const reorder = s.reorder_level ?? s.reorder_point ?? 5;
                  // Untracked items (services) carry no meaningful quantity — match
                  // InventoryController::stockLevels / ProductsPage, which both
                  // exclude track_stock === false from low/out counts, so the same
                  // product doesn't show "Out of Stock" here while reading
                  // "Not Tracked" everywhere else.
                  const tracked = s.track_stock !== false;
                  const isLow = tracked && qty > 0 && qty <= reorder;
                  const isOut = tracked && qty <= 0;
                  return (
                    <tr key={i} className="hover:bg-gray-50">
                      <td className="px-4 py-3">
                        <div className="flex items-center gap-2">
                          {(isLow || isOut) && <AlertTriangle size={14} className={isOut ? 'text-red-500' : 'text-yellow-500'} />}
                          <span className="text-sm font-medium text-gray-900">{s.name}</span>
                          {showBranch && <BranchTag name={s.branch?.name} />}
                          {s.not_for_sale && (
                            <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded-full bg-gray-100 text-gray-600" title="The shop uses it itself — it never shows on a till">Not for sale</span>
                          )}
                          {s.made_to_order && (
                            <span className="inline-flex items-center gap-1 text-[10px] font-semibold px-1.5 py-0.5 rounded-full bg-orange-100 text-orange-700" title="Assembled from its recipe when sold — see Stock Production → Recipes">
                              <ChefHat size={10} /> Made on Order
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="px-4 py-3 text-sm font-mono text-gray-600">{s.sku || '—'}</td>
                      <td className="px-4 py-3 text-sm text-gray-600">{s.category?.name || '—'}</td>
                      <td className="px-4 py-3 text-sm text-gray-600">{s.stocks?.[0]?.warehouse?.name || 'Main'}</td>
                      <td className="px-4 py-3 text-sm font-bold text-gray-900">{qty}</td>
                      <td className="px-4 py-3 text-sm text-gray-600">{reorder}</td>
                      <td className="px-4 py-3">
                        <span className={`inline-flex px-2 py-0.5 rounded-full text-xs font-medium ${!tracked ? 'bg-gray-100 text-gray-500' : isOut ? 'bg-red-100 text-red-700' : isLow ? 'bg-yellow-100 text-yellow-700' : 'bg-green-100 text-green-700'}`}>
                          {!tracked ? 'Not Tracked' : isOut ? 'Out of Stock' : isLow ? 'Low Stock' : 'In Stock'}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        <Pagination page={page} lastPage={meta?.last_page ?? 1} from={meta?.from} to={meta?.to} total={meta?.total} onPageChange={setPage} />
      </div>
      {/* Add Stock Modal */}
      {showImport && <InventoryImportModal onClose={() => setShowImport(false)} />}

      {showIssue && <IssueStockModal onClose={() => setShowIssue(false)} />}

      {showAddStock && (
        <AddStockModal
          warehouseId={defaultWarehouseId}
          onClose={() => setShowAddStock(false)}
          onImport={() => { setShowAddStock(false); setShowImport(true); }}
        />
      )}
    </div>
  );
}
