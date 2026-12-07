import { useState } from 'react';
import { Clock, X } from 'lucide-react';
import { useClockProblem } from '../lib/clock';

/**
 * Shown across the app while this device's clock or time zone is wrong.
 * Receipts and the till's clocks keep to the actual time (lib/clock); this
 * gets the device itself put right, so its own clock says the same.
 */
export default function ClockBanner() {
  const problem = useClockProblem();
  const [dismissed, setDismissed] = useState(false);
  if (!problem || dismissed) return null;

  const zone = problem.shopZone ? ` and choose the ${problem.shopZone} time zone` : '';
  return (
    <div className="flex items-start gap-3 px-4 py-2.5 text-sm font-medium bg-amber-100 text-amber-900 border-b border-amber-200">
      <Clock size={16} className="mt-0.5 flex-shrink-0" />
      <span className="flex-1">
        <span className="font-semibold">This device's date &amp; time are wrong.</span> {problem.problems.join(' ')}{' '}
        Receipts and the till show the actual time, so this device's own clock won't match them until it's fixed: in its
        Date &amp; time settings, turn on “Set time automatically”{zone}.
      </span>
      <button type="button" onClick={() => setDismissed(true)} className="p-0.5 rounded hover:bg-amber-200" aria-label="Hide until the page is reloaded" title="Hide until the page is reloaded">
        <X size={16} />
      </button>
    </div>
  );
}
