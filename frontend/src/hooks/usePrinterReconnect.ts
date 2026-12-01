import { useEffect, useState } from 'react';
import { useHardwareStore } from '../stores/hardwareStore';
import { reconnectBluetoothPrinter, reconnectUsbPrinter } from '../lib/hardware/printer';

/**
 * Reopens this device's saved receipt/kitchen printers on page load.
 * The browser remembers USB permission but not the open connection, so without
 * this a reload would silently fall back to the print dialog until someone
 * re-clicked Connect in Hardware setup. A Bluetooth printer is found again
 * where the browser remembers it (navigator.bluetooth.getDevices); where it
 * doesn't, the till offers a one-tap "Connect & print" when the first bill
 * is ready.
 * Returns which roles ended up connected over USB.
 */
export function usePrinterReconnect(): { receipt: boolean; kitchen: boolean } {
  const hw = useHardwareStore();
  const [connected, setConnected] = useState({ receipt: false, kitchen: false });

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const receipt = hw.printerMode === 'webusb'
        && await reconnectUsbPrinter('receipt', hw.printerVendorId, hw.printerProductId);
      const kitchen = hw.kitchenPrinterEnabled && hw.kitchenPrinterMode === 'webusb'
        && await reconnectUsbPrinter('kitchen', hw.kitchenPrinterVendorId, hw.kitchenPrinterProductId);
      if (hw.printerMode === 'webbluetooth') await reconnectBluetoothPrinter('receipt', hw.printerBluetoothId);
      if (hw.kitchenPrinterEnabled && hw.kitchenPrinterMode === 'webbluetooth') await reconnectBluetoothPrinter('kitchen', hw.kitchenPrinterBluetoothId);
      if (!cancelled) setConnected({ receipt, kitchen });
    })();
    return () => { cancelled = true; };
  }, [hw.printerMode, hw.printerVendorId, hw.printerProductId, hw.printerBluetoothId,
    hw.kitchenPrinterEnabled, hw.kitchenPrinterMode, hw.kitchenPrinterVendorId, hw.kitchenPrinterProductId, hw.kitchenPrinterBluetoothId]);

  return connected;
}
