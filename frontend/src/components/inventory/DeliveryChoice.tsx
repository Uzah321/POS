import { ClipboardCheck, Truck } from 'lucide-react';

/**
 * Add Stock: did it come from a supplier, or is the count being put right?
 * The stock reports count a delivery as GRV (Received, for an ingredient)
 * and a correction as Adjusted — so it's asked every time, with nothing
 * chosen beforehand.
 */
export default function DeliveryChoice({ value, onChange }: { value: boolean | null; onChange: (delivery: boolean) => void }) {
  return (
    <div>
      <p className="text-sm font-semibold text-gray-700 mb-1.5">Where is this stock from? *</p>
      <div className="grid grid-cols-2 gap-2">
        {([
          [true, Truck, 'Delivery', 'It came from a supplier (GRV)'],
          [false, ClipboardCheck, 'Correction', 'It was here, but not counted'],
        ] as const).map(([delivery, Icon, title, hint]) => (
          <button key={title} type="button" onClick={() => onChange(delivery)} aria-pressed={value === delivery}
            className={`text-left rounded-md border-2 px-3 py-2 transition-colors ${value === delivery ? 'border-green-500 bg-green-50' : 'border-gray-200 hover:border-gray-300'}`}>
            <span className="flex items-center gap-1.5 text-sm font-semibold text-gray-900"><Icon size={15} className={value === delivery ? 'text-green-600' : 'text-gray-400'} /> {title}</span>
            <span className="block text-xs text-gray-500 mt-0.5">{hint}</span>
          </button>
        ))}
      </div>
    </div>
  );
}
