import { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { settingsApi } from '../api';
import { useAuthStore } from '../stores/authStore';
import BusinessTypeModal from '../components/BusinessTypeModal';
import RestaurantDashboard from './RestaurantDashboard';
import SupermarketDashboard from './SupermarketDashboard';
import { Loader2 } from 'lucide-react';
import { SUPERMARKET_ENABLED, effectiveShop } from '../lib/shops';

type BizType = 'restaurant' | 'supermarket';

export default function DashboardPage() {
  const [overrideType, setOverrideType] = useState<BizType | null>(null);
  const assignedShop = useAuthStore((s) => s.user?.business_type) as BizType | null | undefined;
  const qc = useQueryClient();

  const { data: settings, isLoading } = useQuery({
    queryKey: ['settings'],
    queryFn: () => settingsApi.get().then(r => r.data?.data || {}),
  });

  const changeMutation = useMutation({
    mutationFn: (type: BizType) => settingsApi.update({ business_type: type }),
    onSuccess: (_, type) => {
      // Instantly update nav without waiting for a round-trip refetch
      qc.setQueryData(['settings'], (old: any) => old ? { ...old, business_type: type } : { business_type: type });
      // The backend scopes products/categories/reports/notifications to
      // whichever mode is active, but every one of those queries was cached
      // under the old mode — without a full-cache invalidation here, the
      // rest of the app keeps showing pre-switch data until the page is
      // manually reloaded. Invalidating everything (not just ['settings'])
      // is what actually makes the switch take effect immediately.
      qc.invalidateQueries();
    },
  });

  const businessType: BizType | null = effectiveShop((assignedShop ?? overrideType ?? settings?.business_type ?? null) as BizType | null);

  const handleModalSelect = (type: BizType) => {
    setOverrideType(type);
  };

  if (isLoading) {
    return (
      <div className="flex items-center justify-center h-64 gap-2 text-gray-400">
        <Loader2 size={20} className="animate-spin" /> Loading dashboard...
      </div>
    );
  }

  return (
    <div>
      {/* Business type not set — show first-run modal */}
      {!businessType && (
        <BusinessTypeModal onSelect={handleModalSelect} />
      )}

      {/* Switch business type link — always visible in top-right corner */}
      {businessType && !assignedShop && SUPERMARKET_ENABLED && (
        <div className="flex justify-end mb-1">
          <div className="flex items-center gap-2 text-xs text-gray-400">
            <span className="capitalize">{businessType} mode</span>
            <span className="text-gray-300">·</span>
            <button
              type="button"
              onClick={() => {
                const next: BizType = businessType === 'restaurant' ? 'supermarket' : 'restaurant';
                // This switches the whole shop, for everyone not assigned to one, and
                // hides what belongs to the other mode: on 14 Dec 2026 three taps on a
                // phone took Msilisi's restaurant products off the tills and its sales
                // out of the reports. So it asks first and says what it does.
                const name = (t: BizType) => (t === 'restaurant' ? 'Restaurant' : 'Supermarket');
                if (!window.confirm(
                  `Switch the whole shop to ${name(next)} mode?\n\n`
                  + `Products and sales recorded in ${name(businessType)} mode won't show on the tills or in the reports `
                  + `until someone switches back.\n\nOnly switch if you also run a ${next} here.`,
                )) return;
                setOverrideType(next);
                changeMutation.mutate(next);
              }}
              className="text-blue-500 hover:text-blue-600 font-medium transition-colors"
            >
              Switch to {businessType === 'restaurant' ? 'Supermarket' : 'Restaurant'}
            </button>
          </div>
        </div>
      )}

      {/* Render the correct dashboard */}
      {businessType === 'restaurant'  && <RestaurantDashboard />}
      {businessType === 'supermarket' && <SupermarketDashboard />}

      {/* If type selected in modal but API hasn't updated yet */}
      {!businessType && <div className="h-64" />}
    </div>
  );
}
