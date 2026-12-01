import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router-dom';
import { ChefHat, Printer, Receipt, Settings2, X } from 'lucide-react';
import { useHardwareStore, type HardwareConfig } from '../../stores/hardwareStore';
import { useAuthStore } from '../../stores/authStore';
import { isPrinterConnected } from '../../lib/hardware/printer';
import ReceiptPrinterSettings from './ReceiptPrinterSettings';
import KitchenPrinterSettings from './KitchenPrinterSettings';

type Readiness = 'ready' | 'attention' | 'dialog';

/**
 * The bill printer at a glance: ready (a USB/Bluetooth printer connected,
 * printers ticked, or RawBT), needs attention (a direct printer not
 * connected, or none ticked), or printing through the print dialog.
 */
function receiptReadiness(hw: HardwareConfig): Readiness {
  switch (hw.printerMode) {
    case 'webusb':
    case 'webbluetooth':
      return isPrinterConnected('receipt', hw.printerMode) ? 'ready' : 'attention';
    case 'system':
      return hw.receiptPrinters.length > 0 ? 'ready' : 'attention';
    case 'rawbt':
      return 'ready';
    default:
      return 'dialog';
  }
}

const READINESS_LABEL: Record<Readiness, string> = {
  ready: 'Printer ready',
  attention: 'Printer needs connecting',
  dialog: 'Bills print through the print dialog',
};

/**
 * The till's Printers window: this device's receipt printer (and kitchen
 * printer, for a restaurant) — connect, disconnect, choose and test, without
 * a manager. Kitchen stations and the rest of Hardware stay with managers.
 */
function PrintersDialog({ onClose }: { onClose: () => void }) {
  const hw = useHardwareStore();
  const user = useAuthStore((s) => s.user);
  const canManage = useAuthStore((s) => s.hasPermission('manage_settings') || s.hasRole('admin'));
  const showKitchen = hw.kitchenPrinterEnabled || user?.business_type === 'restaurant';
  const [tab, setTab] = useState<'receipt' | 'kitchen'>('receipt');

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const tabClass = (active: boolean) => `flex items-center gap-2 px-4 py-2.5 text-sm font-semibold border-b-2 -mb-px ${active ? 'border-blue-600 text-blue-700' : 'border-transparent text-gray-500 hover:text-gray-800'}`;

  return createPortal(
    <div className="fixed inset-0 z-[80] flex items-center justify-center bg-black/50 p-3 sm:p-6" onClick={onClose}>
      <div role="dialog" aria-modal="true" aria-labelledby="printers-title"
        className="bg-gray-50 rounded-xl shadow-2xl w-full max-w-2xl max-h-[92vh] flex flex-col text-gray-900 text-left"
        onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between px-5 py-4 border-b border-gray-200 bg-white rounded-t-xl">
          <h2 id="printers-title" className="text-lg font-bold flex items-center gap-2"><Printer size={18} /> Printers</h2>
          <button type="button" onClick={onClose} aria-label="Close" className="text-gray-400 hover:text-gray-600"><X size={20} /></button>
        </div>
        {showKitchen && (
          <div className="flex gap-1 px-4 border-b border-gray-200 bg-white" role="tablist">
            <button type="button" role="tab" aria-selected={tab === 'receipt'} onClick={() => setTab('receipt')} className={tabClass(tab === 'receipt')}>
              <Receipt size={15} /> Receipt printer
            </button>
            <button type="button" role="tab" aria-selected={tab === 'kitchen'} onClick={() => setTab('kitchen')} className={tabClass(tab === 'kitchen')}>
              <ChefHat size={15} /> Kitchen printer
            </button>
          </div>
        )}
        <div className="p-4 overflow-y-auto">
          {tab === 'receipt'
            ? <ReceiptPrinterSettings />
            : <KitchenPrinterSettings usbReconnected={false} manageStations={false} />}
          <div className="mt-4 flex flex-wrap items-center justify-between gap-2 text-xs text-gray-500">
            <span>Saved on this device only — each till sets up its own printers.</span>
            {canManage && (
              <Link to="/hardware" onClick={onClose} className="flex items-center gap-1 font-semibold text-blue-600 hover:underline">
                <Settings2 size={13} /> All hardware settings
              </Link>
            )}
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}

/**
 * A printer button for the till's top bar, with a dot for the bill printer's
 * state (green ready, amber needs connecting). Opens the Printers window.
 * `className` sets its shape to match the bar it sits in.
 */
export default function PrinterButton({ className = '' }: { className?: string }) {
  const hw = useHardwareStore();
  const [open, setOpen] = useState(false);
  // A printer can drop or reconnect on its own (switched off, back in range): look again now and then.
  const [, setTick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setTick((n) => n + 1), 3000);
    return () => clearInterval(timer);
  }, []);
  const state = receiptReadiness(hw);

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        title={`${READINESS_LABEL[state]} — tap to connect or change printers`}
        aria-label={`Printers: ${READINESS_LABEL[state]}`}
        className={`relative flex items-center justify-center h-11 px-3 flex-shrink-0 text-white hover:brightness-125 touch-manipulation ${className}`}
        style={{ background: '#16305e' }}
      >
        <Printer size={20} className="text-blue-200" />
        {state !== 'dialog' && (
          <span className={`absolute top-1.5 right-1.5 w-2.5 h-2.5 rounded-full ring-2 ring-[#16305e] ${state === 'ready' ? 'bg-emerald-400' : 'bg-amber-400'}`} />
        )}
      </button>
      {open && <PrintersDialog onClose={() => setOpen(false)} />}
    </>
  );
}
