import { Building2 } from 'lucide-react';

/** The branch a product belongs to, beside its name when a list shows every branch. */
export default function BranchTag({ name }: { name?: string | null }) {
  if (!name) return null;
  return (
    <span className="inline-flex items-center gap-1 text-[10px] font-semibold px-1.5 py-0.5 rounded-full bg-indigo-50 text-indigo-700 whitespace-nowrap" title={`This product belongs to ${name}`}>
      <Building2 size={10} /> {name}
    </span>
  );
}
