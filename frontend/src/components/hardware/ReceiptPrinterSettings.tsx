import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { Printer, Usb, Bluetooth, Cable, Wifi, Smartphone, CheckCircle, WifiOff } from 'lucide-react';
import { settingsApi } from '../../api';
import { companyLogo } from '../../lib/companyLogo';
import { productName } from '../../lib/edition';
import { actualNow } from '../../lib/clock';
import { useHardwareStore } from '../../stores/hardwareStore';
import { useAuthStore } from '../../stores/authStore';
import { useCurrencyStore } from '../../stores/currencyStore';
import {
  connectUsbPrinter, disconnectUsbPrinter, connectBluetoothPrinter, disconnectBluetoothPrinter,
  printReceipt, resolveReceiptPrintMode, canChoosePrinters, isSystemPrintAvailable, isPrinterConnected, companyDetails,
} from '../../lib/hardware/printer';
import PrinterPicker from './PrinterPicker';

// The receipt (bill) printer for this device: how bills print, connecting a
// USB or Bluetooth printer, and a test print. On Hardware > Receipt Printer,
// and in the till's Printers window so a cashier can connect one without a
// manager. Saved on this device only (hardwareStore), like all hardware.

function Card({ title, children }: { title?: string; children: React.ReactNode }) {
  return (
    <div className="bg-white rounded-lg border border-gray-100 shadow-sm p-5">
      {title && <h3 className="text-sm font-semibold text-gray-700 mb-4">{title}</h3>}
      {children}
    </div>
  );
}

function Status({ ok, label }: { ok: boolean; label: string }) {
  return (
    <span className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold ${ok ? 'bg-green-100 text-green-700' : 'bg-gray-100 text-gray-500'}`}>
      {ok ? <CheckCircle size={12} /> : <WifiOff size={12} />}
      {label}
    </span>
  );
}

const message = (e: unknown, fallback: string) => (e instanceof Error && e.message) || fallback;

export default function ReceiptPrinterSettings({ usbReconnected = false }: { usbReconnected?: boolean }) {
  const hw = useHardwareStore();
  const { user } = useAuthStore();
  const { activeCurrency } = useCurrencyStore();

  // For the company details and logo on the test print.
  const { data: storeSettings } = useQuery({
    queryKey: ['settings'],
    queryFn: () => settingsApi.get().then(r => r.data?.data || {}),
    staleTime: 5 * 60 * 1000,
  });

  // USB printer — reopened automatically (usePrinterReconnect) if it was connected before;
  // once someone connects or disconnects here, that's what shows.
  const [usbChanged, setUsbConnected] = useState<boolean | null>(null);
  const usbConnected = usbChanged ?? (usbReconnected || isPrinterConnected('receipt', 'webusb'));
  const [bleConnected, setBleConnected] = useState(() => isPrinterConnected('receipt', 'webbluetooth'));

  // Choosing printers from the ones Windows has installed: the desktop app
  // lists them itself, a browser through QZ Tray or the Core Bridge.
  const choosePrintersAvailable = canChoosePrinters();

  useEffect(() => {
    if (hw.printerMode === 'none') hw.update({ printerMode: 'browser' });
  }, [hw]);

  const handleConnectUsb = async () => {
    try {
      const info = await connectUsbPrinter();
      hw.update({ printerMode: 'webusb', printerName: info.name, printerVendorId: info.vendorId, printerProductId: info.productId });
      setUsbConnected(true);
      toast.success(`Connected: ${info.name}`);
    } catch (e) {
      toast.error(message(e, 'Could not connect printer'));
    }
  };

  const handleDisconnectUsb = async () => {
    await disconnectUsbPrinter();
    setUsbConnected(false);
    hw.update({ printerMode: 'browser', printerName: '' });
    toast.success('Printer disconnected');
  };

  const handleConnectBluetooth = async () => {
    try {
      const info = await connectBluetoothPrinter();
      hw.update({ printerMode: 'webbluetooth', printerName: info.name, printerBluetoothId: info.id });
      setBleConnected(true);
      toast.success(`Connected: ${info.name}`);
    } catch (e) {
      toast.error(message(e, 'Could not connect Bluetooth printer'));
    }
  };

  const handleDisconnectBluetooth = async () => {
    await disconnectBluetoothPrinter();
    setBleConnected(false);
    hw.update({ printerMode: 'browser', printerName: '', printerBluetoothId: null });
    toast.success('Printer disconnected');
  };

  const handleTestPrint = () => {
    // The business details saved in Settings, as a real bill prints them.
    const { storeName, ...company } = companyDetails(storeSettings);
    // A restaurant's bills carry the order number large at the top — so does its test.
    const restaurant = (user?.business_type ?? storeSettings?.business_type) === 'restaurant';
    void printReceipt({
      ...company,
      ...(restaurant ? { restaurant, orderNum: '1' } : {}),
      storeName: storeName ?? productName(),
      reference: 'TEST-001',
      cashier: user?.name ?? 'Cashier',
      date: actualNow().toISOString(),
      items: [
        { name: 'Test Item A', qty: 2, price: 10.00, total: 20.00 },
        { name: 'Test Item B', qty: 1, price: 15.50, total: 15.50 },
      ],
      subtotal: 35.50,
      tax: 4.97,
      discount: 0,
      total: 40.47,
      paymentMethod: 'cash',
      amountTendered: 50,
      change: 9.53,
      currency: activeCurrency?.symbol ?? '$',
      logo: companyLogo(storeSettings),
      footer: '*** TEST RECEIPT — NOT A VALID RECEIPT ***',
    }, resolveReceiptPrintMode(hw.printerMode), hw.receiptPrinters).catch((error: unknown) => {
      toast.error(message(error, 'Could not print test receipt'));
    });
  };

  return (
    <div className="space-y-4">
      <Card title="Printer Mode">
        <div className="space-y-2">
          <label className={`flex items-center gap-3 p-3 rounded-md border border-gray-100 hover:bg-gray-50 ${choosePrintersAvailable ? 'cursor-pointer' : 'opacity-50 cursor-not-allowed'}`}>
            <input type="radio" name="printerMode" value="system" checked={hw.printerMode === 'system'}
              disabled={!choosePrintersAvailable}
              onChange={() => hw.update({ printerMode: 'system' })} className="accent-blue-600" />
            <div>
              <p className="text-sm font-medium text-gray-900">Choose Printers (recommended)</p>
              <p className="text-xs text-gray-500">
                {!choosePrintersAvailable
                  ? "This browser can't reach printers — use Chrome or Edge, or the Core desktop app"
                  : isSystemPrintAvailable()
                    ? "Tick one or more of this computer's printers, once — every bill then prints on each of them silently, with no dialog and nothing for the cashier to select"
                    : "Tick one or more of this computer's printers, once — every bill then prints on each of them silently, through QZ Tray (or the Core Bridge) on this computer"}
              </p>
            </div>
          </label>
          <label className="flex items-center gap-3 p-3 rounded-md border border-gray-100 hover:bg-gray-50 cursor-pointer">
            <input type="radio" name="printerMode" value="rawbt" checked={hw.printerMode === 'rawbt'}
              onChange={() => hw.update({ printerMode: 'rawbt' })} className="accent-blue-600" />
            <div>
              <p className="text-sm font-medium text-gray-900">Built-in Printer (Android POS handheld)</p>
              <p className="text-xs text-gray-500">For a handheld with its own receipt printer, or a Bluetooth printer paired with an Android tablet: every bill prints straight away, with no dialog, through the free RawBT app</p>
            </div>
          </label>
          {(['browser', 'webusb', 'webbluetooth'] as const).map((mode) => (
            <label key={mode} className="flex items-center gap-3 p-3 rounded-md border border-gray-100 hover:bg-gray-50 cursor-pointer">
              <input type="radio" name="printerMode" value={mode} checked={hw.printerMode === mode}
                onChange={() => hw.update({ printerMode: mode })} className="accent-blue-600" />
              <div>
                <p className="text-sm font-medium text-gray-900">
                  {mode === 'browser' ? 'System Print Dialog' : mode === 'webusb' ? 'Direct USB / ESC-POS' : 'Direct Bluetooth / ESC-POS'}
                </p>
                <p className="text-xs text-gray-500">
                  {mode === 'browser'
                    ? 'Opens the print dialog on every sale — the cashier must pick a printer and click Print each time'
                    : mode === 'webusb'
                      ? 'Prints instantly without a dialog (Chrome/Edge only, requires USB thermal printer)'
                      : 'Prints instantly without a dialog, straight from this browser tab (Chrome/Edge only, requires a Bluetooth LE thermal printer)'}
                </p>
              </div>
            </label>
          ))}
        </div>
      </Card>

      {hw.printerMode === 'system' && (
        <Card title="Bill Printers">
          <PrinterPicker role="receipt" chosen={hw.receiptPrinters} onChange={(receiptPrinters) => hw.update({ receiptPrinters })}
            otherRole={hw.kitchenPrinterEnabled && hw.kitchenPrinterMode === 'system' ? hw.kitchenPrinters : []} />
          <div className="mt-4 pt-4 border-t border-gray-100 space-y-1.5 text-xs text-gray-500">
            <div className="flex gap-2 items-start"><Cable size={13} className="mt-0.5 flex-shrink-0" /><p>USB thermal printers: plug in, install its Windows driver once, then Refresh list.</p></div>
            <div className="flex gap-2 items-start"><Bluetooth size={13} className="mt-0.5 flex-shrink-0" /><p>Bluetooth printers: pair it in Windows Bluetooth settings first (it'll show up as an installed printer), then Refresh list.</p></div>
            <div className="flex gap-2 items-start"><Wifi size={13} className="mt-0.5 flex-shrink-0" /><p>Network printers (e.g. one in the kitchen): add it in Windows Settings → Printers &amp; scanners, then Refresh list.</p></div>
          </div>
        </Card>
      )}

      {hw.printerMode === 'browser' && (
        <Card title="Bluetooth Printer Setup">
          <div className="space-y-2 text-sm text-gray-600">
            <p>Pair the thermal printer in Windows Bluetooth settings first, then choose that printer in the print dialog when you print a test receipt or complete a sale.</p>
            <p className="text-xs text-gray-400">This is the most reliable path for Bluetooth receipt printers because the browser prints through the operating system printer list.</p>
          </div>
        </Card>
      )}

      {hw.printerMode === 'rawbt' && (
        <Card title="Built-in Printer Setup (once on this device)">
          <ol className="space-y-2 text-sm text-gray-600 list-decimal pl-5">
            <li>Install <b>RawBT</b> from the Play Store (search &quot;RawBT&quot;). Android browsers can&apos;t reach a built-in printer themselves; RawBT prints for Core.</li>
            <li>Open RawBT, choose the printer (a handheld&apos;s built-in one is often listed as a Bluetooth printer called InnerPrinter; a separate Bluetooth printer must be paired in Android&apos;s Bluetooth settings first), set the paper to 58 mm, and print RawBT&apos;s own test page.</li>
            <li>Come back here and tap <b>Print Test Receipt</b> below.</li>
          </ol>
          <div className="flex gap-2 items-start mt-3 text-xs text-gray-500">
            <Smartphone size={13} className="mt-0.5 flex-shrink-0" />
            <p>RawBT may show for a moment while it prints, then Core comes back. If a receipt ever doesn&apos;t go to the printer, a <b>Print</b> button appears on screen — one tap sends it.</p>
          </div>
        </Card>
      )}

      {hw.printerMode === 'webusb' && (
        <Card title="USB Printer">
          <div className="flex items-center gap-3 flex-wrap">
            <Status ok={usbConnected} label={usbConnected ? (hw.printerName || 'Connected') : 'Not connected'} />
            {!usbConnected
              ? <button type="button" onClick={handleConnectUsb} className="flex items-center gap-2 px-4 py-2 bg-blue-600 text-white text-sm rounded-lg hover:bg-blue-700"><Usb size={14} />Connect Printer</button>
              : <button type="button" onClick={handleDisconnectUsb} className="px-4 py-2 bg-red-100 text-red-700 text-sm rounded-lg hover:bg-red-200">Disconnect</button>}
          </div>
          <p className="text-xs text-gray-400 mt-3">Plug in your thermal printer, then click Connect. Chrome/Edge will show a USB device picker.</p>
        </Card>
      )}

      {hw.printerMode === 'webbluetooth' && (
        <Card title="Bluetooth Printer">
          <div className="flex items-center gap-3 flex-wrap">
            <Status ok={bleConnected} label={bleConnected ? (hw.printerName || 'Connected') : 'Not connected'} />
            {!bleConnected
              ? <button type="button" onClick={handleConnectBluetooth} className="flex items-center gap-2 px-4 py-2 bg-blue-600 text-white text-sm rounded-lg hover:bg-blue-700"><Bluetooth size={14} />Connect Printer</button>
              : (
                <>
                  <button type="button" onClick={handleConnectBluetooth} className="flex items-center gap-2 px-4 py-2 border border-gray-300 text-gray-700 text-sm rounded-lg hover:bg-gray-50"><Bluetooth size={14} />Connect another</button>
                  <button type="button" onClick={handleDisconnectBluetooth} className="px-4 py-2 bg-red-100 text-red-700 text-sm rounded-lg hover:bg-red-200">Disconnect</button>
                </>
              )}
          </div>
          <p className="text-xs text-gray-400 mt-3">Switch the printer on, then click Connect — Chrome/Edge shows the Bluetooth printers nearby to choose from.</p>
          <p className="text-xs text-gray-400 mt-1">Covers the common ESC/POS Bluetooth LE printer profile. A handful of vendor-proprietary printers aren&apos;t compatible — use RawBT or System Print Dialog for those instead.</p>
          <p className="text-xs text-gray-500 mt-2">If the printer is switched off and on, Core connects again by itself on the next bill. After the tablet restarts, the first bill may show a <b>Connect &amp; print</b> button — one tap and it prints.</p>
        </Card>
      )}

      <Card title="Test">
        <button type="button" onClick={handleTestPrint} className="flex items-center gap-2 px-4 py-2 bg-gray-900 text-white text-sm rounded-lg hover:bg-gray-800">
          <Printer size={14} />Print Test Receipt
        </button>
        <p className="text-xs text-gray-400 mt-2">Every completed sale prints its receipt this way. The test prints on every ticked printer.</p>
      </Card>
    </div>
  );
}
