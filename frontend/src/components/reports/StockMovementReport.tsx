import { useState } from 'react';
import { reportsApi } from '../../api';
import { useSuppliers } from '../../lib/delivery';
import MovementReport, { type MovementColumn, type MovementData } from './MovementReport';

// See the backend's App\Support\StockMovements for where each column comes from.

const PRODUCED: MovementColumn = { key: 'produced', label: 'Produced Qty' };
const CLOSING: MovementColumn = { key: 'closing', label: 'Closing Qty' };

const columns = (data?: MovementData): MovementColumn[] => [
  { key: 'opening', label: 'Opening Qty' },
  { key: 'sales', label: 'Sales' },
  { key: 'grv', label: 'GRV Qty' },
  { key: 'transfers', label: 'Transfers Qty' },
  { key: 'adjusted', label: 'Adjusted Qty' },
  { key: 'issued', label: 'Issued Qty' },
  ...(data?.has_produced ? [PRODUCED] : []),
  CLOSING,
];

/** Inventory Transactions Movement: every product's. */
export default function StockMovementReport({ branchId, categoryId }: { branchId: string; categoryId: string }) {
  return (
    <MovementReport
      title="Inventory Transactions Movement"
      file="stock-movement"
      branchId={branchId}
      params={categoryId ? { category_id: Number(categoryId) } : undefined}
      load={reportsApi.stockMovement}
      columns={columns}
      help={(data) => (
        <>
          Sales are less voids and refunds put back on the shelf. GRV: purchase orders received, and stock added as a delivery. Transfers: + received, − sent.
          Adjusted: other stock added or removed, wastage, corrections and stocktakes. Issued: used in production or issued out
          {data?.has_produced ? '; Produced: what production made' : ''}. Closing = Opening − Sales + GRV + Transfers + Adjusted − Issued{data?.has_produced ? ' + Produced' : ''}.
        </>
      )}
      empty="No stock and no movement in this period"
      issued="products"
    />
  );
}

/** Stock Movement by Supplier: of only the items one supplier supplies, products and ingredients. */
export function SupplierMovementReport({ branchId }: { branchId: string }) {
  const [chosen, setChosen] = useState('');
  const { data: suppliers = [], isPending, isError } = useSuppliers(branchId);
  const supplier = suppliers.find((s) => String(s.id) === chosen);

  return (
    <MovementReport
      title="Stock Movement by Supplier"
      file="stock-movement-by-supplier"
      branchId={branchId}
      about={supplier?.name}
      params={supplier ? { supplier_id: supplier.id } : undefined}
      waiting={supplier ? undefined
        : isError ? 'Couldn’t load the suppliers. Check the connection and open this report again.'
          : isPending ? 'Loading…'
            : suppliers.length ? 'Choose a supplier to see their items' : 'No suppliers yet. Add them under Suppliers.'}
      filter={(
        <select value={supplier ? chosen : ''} onChange={(e) => setChosen(e.target.value)} aria-label="Supplier"
          className="border border-gray-200 rounded-lg px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500 max-w-[16rem]">
          <option value="">Choose a supplier…</option>
          {suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
        </select>
      )}
      load={reportsApi.supplierMovement}
      columns={(data) => columns(data).flatMap((c) => (c.key === 'grv' && data?.has_other_suppliers ? [c, { key: 'supplier_grv', label: 'Of it, theirs' }] : [c]))}
      help={(data) => (
        <>
          The items on this supplier’s purchase orders or added as a delivery from them, with all of each item’s movement.
          {data?.has_other_suppliers ? ' “Of it, theirs” is how much of the GRV Qty came from this supplier; the rest came from another, or from a delivery with no supplier recorded.' : ''}
          {' '}Adjusted includes wastage; Issued includes what production used. Closing = Opening − Sales + GRV + Transfers + Adjusted − Issued{data?.has_produced ? ' + Produced' : ''}.
        </>
      )}
      note={(data) => (data.estimated_before ? <EstimatedNote before={String(data.estimated_before)} /> : null)}
      empty="No items of theirs in stock and none moved in this period. An item is theirs once it’s on a purchase order to them, or added as a delivery from them."
    />
  );
}

/** Kitchen Ingredients' (and a supplier's ingredients') sales from before they were recorded. */
function EstimatedNote({ before }: { before: string }) {
  return (
    <p className="text-xs text-amber-700 bg-amber-50 border border-amber-100 rounded-md px-3 py-2">
      What sales used of ingredients has only been recorded since {before.split('-').reverse().join('/')}. Before then it is worked out from the recipes as they are now.
    </p>
  );
}

/** Cleaning Materials: the products marked Not for sale, which the shop uses itself. */
export function CleaningMaterialsReport({ branchId, categoryId }: { branchId: string; categoryId: string }) {
  return (
    <MovementReport
      title="Cleaning Materials Movement"
      file="cleaning-materials"
      branchId={branchId}
      params={{ items: 'internal', ...(categoryId ? { category_id: Number(categoryId) } : {}) }}
      load={reportsApi.stockMovement}
      // Never sold — unless it was before it was marked Not for sale.
      columns={(data) => columns(data).filter((c) => c.key !== 'sales' || (data?.rows ?? []).some((r) => Number(r.sales) !== 0))}
      help={() => 'Every product marked Not for sale: stock the shop uses itself. GRV: purchase orders received, and stock added as a delivery. Issued: handed out with Issue Stock, or used in production. Adjusted: other stock added or removed, wastage, corrections and stocktakes.'}
      empty="No cleaning materials yet. Tick “Not for sale” on a product (Inventory → Products) and it shows here."
      issued="internal"
      issuedAlways
    />
  );
}

/** Kitchen Ingredients. See the backend's App\Support\IngredientMovements. */
export function KitchenIngredientsReport({ branchId }: { branchId: string }) {
  return (
    <MovementReport
      title="Kitchen Ingredients Movement"
      file="kitchen-ingredients"
      branchId={branchId}
      load={reportsApi.ingredientMovement}
      columns={(data) => [
        { key: 'opening', label: 'Opening Qty' },
        { key: 'received', label: 'Received Qty' },
        { key: 'sales', label: 'Used in Sales' },
        { key: 'production', label: 'Used in Production' },
        { key: 'wastage', label: 'Wastage' },
        ...(data?.has_issued ? [{ key: 'issued', label: 'Issued Qty' }] : []),
        { key: 'adjusted', label: 'Adjusted Qty' },
        CLOSING,
      ]}
      help={(data) => `Received: stock added as a delivery. Used in sales: what the recipes of Made on Order items sold took, less voids and refunds. Used in production: what production runs took. Adjusted: corrections, stocktakes and opening stock. Closing = Opening + Received − Used − Wastage${data?.has_issued ? ' − Issued' : ''} + Adjusted.`}
      note={(data) => (data.estimated_before ? <EstimatedNote before={String(data.estimated_before)} /> : null)}
      empty="No ingredients in stock and none used in this period"
      issued="ingredients"
    />
  );
}
