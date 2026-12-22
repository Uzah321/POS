import { useQuery } from '@tanstack/react-query';
import { branchesApi } from '../api';
import { useAuthStore } from '../stores/authStore';

/**
 * Whether a list should name each row's branch: an admin looking at all
 * branches at once, where every branch has its own copy of a product (the
 * same name, code and barcode), would otherwise see what looks like the same
 * product twice. `branchId` is the list's branch filter; empty means all.
 */
export function useShowBranchNames(branchId: string): boolean {
  const isAdmin = useAuthStore((s) => s.hasRole('admin'));
  const { data: branches = [] } = useQuery({
    queryKey: ['branches'],
    queryFn: () => branchesApi.list().then(r => r.data?.data || []),
    staleTime: 120000,
    enabled: isAdmin,
  });
  return isAdmin && !branchId && Array.isArray(branches) && branches.length > 1;
}
