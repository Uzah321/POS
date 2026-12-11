import { reportsApi } from '../../api';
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
      note={(data) => (data.estimated_before ? (
        <p className="text-xs text-amber-700 bg-amber-50 border border-amber-100 rounded-md px-3 py-2">
          What sales used has only been recorded since {String(data.estimated_before).split('-').reverse().join('/')}. Before then it is worked out from the recipes as they are now.
        </p>
      ) : null)}
      empty="No ingredients in stock and none used in this period"
      issued="ingredients"
    />
  );
}
