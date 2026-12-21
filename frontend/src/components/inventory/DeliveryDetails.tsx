import { useSuppliers, type Delivery } from '../../lib/delivery';

const field = 'w-full mt-1 border border-gray-200 rounded-md px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-green-500 bg-white';

/** Add Stock, once it's a delivery: who from and on which invoice, for the GRV report and Stock Movement by Supplier. */
export default function DeliveryDetails({ value, onChange }: { value: Delivery; onChange: (d: Delivery) => void }) {
  const { data: suppliers = [] } = useSuppliers();
  return (
    <div>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <label className="block text-sm font-semibold text-gray-700">
          Supplier <span className="text-gray-400 font-medium">optional</span>
          <select value={value.supplierId} onChange={(e) => onChange({ ...value, supplierId: e.target.value })} className={`${field} font-normal`}>
            <option value="">Not recorded</option>
            {suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
          </select>
        </label>
        <label className="block text-sm font-semibold text-gray-700">
          Invoice number <span className="text-gray-400 font-medium">optional</span>
          <input value={value.invoiceNumber} maxLength={255} onChange={(e) => onChange({ ...value, invoiceNumber: e.target.value })}
            placeholder="e.g. INV-00231" className={`${field} font-normal`} />
        </label>
      </div>
      <p className="text-xs text-gray-400 mt-1">Shown on the GRV report and Stock Movement by Supplier.</p>
    </div>
  );
}
