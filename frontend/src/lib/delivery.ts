import { useQuery } from '@tanstack/react-query';
import { suppliersApi } from '../api';

export interface SupplierOption { id: number; name: string }

/** Every supplier — an admin's chosen branch's, or the user's own — for a list to choose from. */
export function useSuppliers(branchId = '', enabled = true) {
  return useQuery({
    queryKey: ['suppliers', 'all', branchId],
    queryFn: () => suppliersApi.list({ per_page: 1000, ...(branchId ? { branch_id: Number(branchId) } : {}) })
      .then((r) => (r.data?.data?.data ?? []) as SupplierOption[]),
    staleTime: 60000,
    enabled,
  });
}

export interface Delivery { supplierId: string; invoiceNumber: string }

export const NO_DELIVERY: Delivery = { supplierId: '', invoiceNumber: '' };

/** What Add Stock sends of a delivery's details: only what was filled in. */
export const deliveryPayload = (d: Delivery) => ({
  ...(d.supplierId ? { supplier_id: Number(d.supplierId) } : {}),
  ...(d.invoiceNumber.trim() ? { invoice_number: d.invoiceNumber.trim() } : {}),
});
