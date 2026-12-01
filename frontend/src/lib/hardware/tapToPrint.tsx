import toast from 'react-hot-toast';

/**
 * A message with one button that does the printing itself, for when a bill
 * couldn't print on its own: the printer was off or out of range ("Try
 * again"), or Core was reopened and the browser only lets a page connect to a
 * Bluetooth printer straight after a tap ("Connect & print"). Shown at the
 * till, so the cashier needn't go to Hardware setup. If the button's job
 * fails too, the message comes back with what went wrong.
 */
export function offerTapToPrint(message: string, label: string, action: () => Promise<void>, id: string): void {
  toast((t) => (
    <span className="flex items-center gap-3">
      <span>{message}</span>
      <button
        type="button"
        onClick={() => {
          toast.dismiss(t.id);
          action().then(
            () => toast.success('Printed', { id: `${id}-done`, duration: 2000 }),
            (e: unknown) => offerTapToPrint(e instanceof Error ? e.message : String(e), 'Try again', action, id),
          );
        }}
        className="px-3 py-1.5 rounded-lg bg-blue-600 text-white font-semibold flex-shrink-0"
      >
        {label}
      </button>
    </span>
  ), { id, duration: 60000 });
}
