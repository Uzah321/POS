import type { ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';

/** The Settings page's building blocks, shared by its tabs. */

export function Toggle({ checked, onChange }: { checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      onClick={() => onChange(!checked)}
      className={`relative w-11 h-6 flex-shrink-0 rounded-full transition-colors focus:outline-none ${checked ? 'bg-blue-600' : 'bg-gray-200'}`}
    >
      <span className={`absolute top-0.5 left-0.5 w-5 h-5 rounded-full bg-white shadow transition-transform ${checked ? 'translate-x-5' : 'translate-x-0'}`} />
    </button>
  );
}

export function ToggleRow({ label, description, checked, onChange }: { label: string; description: ReactNode; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <div className="flex items-center justify-between gap-4 py-4 border-b border-gray-50 last:border-0">
      <div>
        <p className="text-sm font-semibold text-gray-900">{label}</p>
        <p className="text-xs text-gray-400 mt-0.5">{description}</p>
      </div>
      <Toggle checked={checked} onChange={onChange} />
    </div>
  );
}

/**
 * Switches two to a row on a wide screen, one under the other on a narrow one.
 * The last row loses its rule, as the last switch of a single column does.
 */
export function ToggleGrid({ children }: { children: ReactNode }) {
  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 lg:gap-x-10 lg:[&>*:nth-child(odd):nth-last-child(-n+2)]:border-0 lg:[&>*:nth-child(odd):nth-last-child(-n+2)~*]:border-0">
      {children}
    </div>
  );
}

/** One card of settings, under a heading. */
export function Section({ icon: Icon, title, bodyClassName = 'p-6', children }: { icon: LucideIcon; title: string; bodyClassName?: string; children: ReactNode }) {
  return (
    <div className="bg-white rounded-lg border border-gray-100 shadow-sm overflow-hidden">
      <div className="flex items-center gap-3 px-6 py-4 border-b border-gray-100">
        <div className="w-8 h-8 bg-blue-50 rounded-lg flex items-center justify-center">
          <Icon size={16} className="text-blue-600" />
        </div>
        <h2 className="font-semibold text-gray-900">{title}</h2>
      </div>
      <div className={bodyClassName}>{children}</div>
    </div>
  );
}

/** A labelled input with a line of help (and the server's complaint, if any) under it. */
export function Field({ label, help, error, children }: { label: string; help?: ReactNode; error?: string; children: ReactNode }) {
  return (
    <div>
      <label className="block text-sm font-semibold text-gray-700 mb-1.5">{label}</label>
      {children}
      {error ? <p className="mt-1 text-xs text-red-600">{error}</p> : help ? <p className="mt-1 text-xs text-gray-400">{help}</p> : null}
    </div>
  );
}
