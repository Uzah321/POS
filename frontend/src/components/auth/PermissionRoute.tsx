import { Link, Navigate } from 'react-router-dom';
import { ShieldOff } from 'lucide-react';
import { useAuthStore } from '../../stores/authStore';

// What a strict permission opens, for the note shown without it.
const STRICT_LABELS: Record<string, { what: string; tick: string }> = {
  use_advanced_pos: { what: 'The Advanced POS', tick: 'Advanced POS → Use' },
};

/**
 * Gates a single route by permission — admins always pass, everyone else needs
 * the given permission string. Mirrors AppLayout's `canSee()` nav-link check so a
 * page hidden from the sidebar can't be reached by typing its URL directly.
 *
 * `strict`: the permission itself is needed, admin or not (the restaurant till
 * is for cashiers and waiters), and without it the page says how to get it —
 * a redirect could send a till-only role round in a circle.
 */
export default function RequirePermission({ perm, strict = false, children }: { perm: string; strict?: boolean; children: React.ReactNode }) {
  const { hasPermission, hasRole } = useAuthStore();
  if (hasPermission(perm) || (!strict && hasRole('admin'))) return <>{children}</>;
  if (!strict) return <Navigate to="/" replace />;

  const label = STRICT_LABELS[perm] ?? { what: 'This page', tick: perm };
  const canManage = hasRole('admin') || hasPermission('manage_settings');
  const canDashboard = hasRole('admin') || hasPermission('view_dashboard');
  return (
    <div className="min-h-[60vh] flex items-center justify-center p-6">
      <div className="max-w-md text-center bg-white border border-gray-100 rounded-lg shadow-sm p-8">
        <ShieldOff size={36} className="mx-auto text-gray-300 mb-3" />
        <h1 className="text-lg font-bold text-gray-900">{label.what} isn&apos;t switched on for your role</h1>
        <p className="text-sm text-gray-500 mt-2">
          An admin can switch it on in <b>Roles &amp; Permissions</b>: tick <b>{label.tick}</b> for your role and save.
        </p>
        <div className="mt-5 flex flex-wrap justify-center gap-2">
          {canManage && (
            <Link to="/roles-permissions" className="px-4 py-2 rounded-md bg-blue-600 text-white text-sm font-semibold hover:bg-blue-700">Roles &amp; Permissions</Link>
          )}
          {canDashboard && (
            <Link to="/" className="px-4 py-2 rounded-md border border-gray-300 text-gray-700 text-sm font-semibold hover:bg-gray-50">Dashboard</Link>
          )}
        </div>
      </div>
    </div>
  );
}
