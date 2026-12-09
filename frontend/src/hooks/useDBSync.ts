/**
 * useDBSync — local-first offline POS
 *
 * Two jobs:
 *  1. Refresh the IndexedDB cache (products/customers/users) from the local
 *     PHP server on mount, so the POS can display data even during the brief
 *     startup window before the server is fully ready.
 *  2. Replay any mutations that were queued while the local server was
 *     briefly unreachable (see lib/offlineMutation.ts) — on mount, and on a
 *     short interval, so a sale/cashup/stocktake made during a hiccup is
 *     never silently lost.
 */
import { useCallback, useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import {
  customersApi, usersApi, suppliersApi, branchesApi, fiscalApi,
} from '../api';
import { db } from '../lib/db';
import { syncPendingMutations } from '../lib/offlineMutation';
import { fetchAllProducts } from '../lib/productSearch';
import { useAuthStore } from '../stores/authStore';
import { hasPart } from '../lib/edition';

const SYNC_INTERVAL_MS = 20000;

export function useDBSync() {
  const qc = useQueryClient();
  const branchId = useAuthStore(s => s.user?.branch?.id);

  const refreshCache = useCallback(async () => {
    // Each list on its own, and only those this user may read: a cashier
    // can't list users or branches, and those two refusals used to fail the
    // lot, so a cashier's till never kept products or customers offline.
    // A list that can't be fetched keeps its previous offline copy.
    const { hasPermission, hasRole } = useAuthStore.getState();
    const may = (perm: string) => hasRole('admin') || hasPermission(perm);
    const settle = <T>(p: Promise<T>): Promise<T | null> => p.then((rows) => rows, () => null);
    const skip = Promise.resolve(null);

    const [products, customers, usersResp, suppliers, branches] = await Promise.all([
      // Every product, so the offline copy can still find all of them.
      settle(fetchAllProducts({ is_active: 1 })),
      settle(customersApi.list({ per_page: 500 }).then(r => r.data?.data?.data ?? [])),
      may('manage_users') ? settle(usersApi.list({ per_page: 500 }).then(r => r.data?.data?.data ?? r.data?.data ?? [])) : skip,
      // Suppliers come with Purchases, one of Core's parts (lib/edition.ts).
      hasPart('purchases') ? settle(suppliersApi.list({ per_page: 500 }).then(r => r.data?.data?.data ?? r.data?.data ?? [])) : skip,
      may('manage_settings') ? settle(branchesApi.list().then(r => r.data?.data?.data ?? r.data?.data ?? [])) : skip,
    ]);
    if (!products && !customers && !usersResp && !suppliers && !branches) return; // server not ready yet

    try {
      await db.transaction('rw', [db.products, db.customers, db.users, db.suppliers, db.branches, db.syncMeta], async () => {
        if (products) { await db.products.clear(); await db.products.bulkPut(products); }
        if (customers) { await db.customers.clear(); await db.customers.bulkPut(customers); }
        if (usersResp) { await db.users.clear(); await db.users.bulkPut(usersResp); }
        if (suppliers) { await db.suppliers.clear(); await db.suppliers.bulkPut(suppliers); }
        if (branches) { await db.branches.clear(); await db.branches.bulkPut(branches); }
        await db.syncMeta.put({ key: 'last_sync', synced_at: Date.now() });
      });
    } catch {
      // IndexedDB unavailable or full — the previous offline copy stays; the POS carries on online.
    }
  }, []);

  const syncPending = useCallback(async () => {
    try {
      const { synced, rejected } = await syncPendingMutations();
      for (const r of rejected) {
        // The server actively rejected this once it came back online (e.g. a
        // validation error) — surface it instead of letting it vanish silently.
        toast.error(`Could not sync an offline ${r.resource} ${r.action}: ${r.error}`, { duration: 8000 });
      }
      if (synced > 0) {
        // Something queued offline just made it to the server — refresh the
        // views most likely to show it without waiting for a manual reload.
        qc.invalidateQueries({ queryKey: ['dashboard'] });
        qc.invalidateQueries({ queryKey: ['sales'] });
        qc.invalidateQueries({ queryKey: ['my-sales'] });
        qc.invalidateQueries({ queryKey: ['inventory'] });
        qc.invalidateQueries({ queryKey: ['inventory-low-count'] });
        qc.invalidateQueries({ queryKey: ['inventory-out-count'] });
        qc.invalidateQueries({ queryKey: ['pos-products'] });
        qc.invalidateQueries({ queryKey: ['stocktakes'] });
        qc.invalidateQueries({ queryKey: ['shift-history'] });
        qc.invalidateQueries({ queryKey: ['suppliers'] });
        qc.invalidateQueries({ queryKey: ['branches'] });
        qc.invalidateQueries({ queryKey: ['purchase-orders'] });
        qc.invalidateQueries({ queryKey: ['customers'] });
        qc.invalidateQueries({ queryKey: ['products'] });
      }
    } catch (err) {
      // syncPendingMutations() already handles per-mutation connectivity
      // failures internally (leaving them queued for the next pass) — landing
      // here means something unexpected broke (e.g. an IndexedDB error), which
      // is worth surfacing rather than silently swallowing forever.
      console.error('syncPendingMutations failed unexpectedly:', err);
    }
  }, [qc]);

  // Retries any ZIMRA fiscal receipts that couldn't reach the government API
  // yet (network blip, ZIMRA outage) — mirrors syncPending's own resilience
  // pattern instead of a separate scheduler. Best-effort: a failure here is
  // exactly "still couldn't reach ZIMRA," which is already logged server-side
  // and simply retried again next interval.
  const syncFiscal = useCallback(async () => {
    if (!branchId) return;
    try {
      await fiscalApi.sync(branchId);
    } catch {
      // ignore — retried on the next interval
    }
  }, [branchId]);

  useEffect(() => {
    void syncPending();
    void refreshCache();
    void syncFiscal();

    const interval = setInterval(() => { void syncPending(); void syncFiscal(); }, SYNC_INTERVAL_MS);
    return () => clearInterval(interval);
  }, [syncFiscal]); // eslint-disable-line react-hooks/exhaustive-deps

  return { isSyncing: false, lastSynced: null as number | null, syncNow: refreshCache };
}
