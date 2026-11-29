/** The Settings page's shared values (kept apart from its components for fast refresh). */

export const field = 'w-full border border-gray-200 rounded-md px-4 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 bg-gray-50 focus:bg-white transition-colors';

export const isOn = (v: unknown) => v === true || v === 'true';
export const isNotOff = (v: unknown) => v !== false && v !== 'false';
