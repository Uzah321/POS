import type { ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useLocation, useNavigate } from 'react-router-dom';
import api from '../lib/axios';
import BrandLogo from './BrandLogo';
import { corePartOf, PART_LABEL, setEdition, useEdition, type CorePart } from '../lib/edition';

/**
 * Asks the server which version this site runs — public, so the sign-in page
 * gets the right name and logo too — and remembers it (lib/edition.ts).
 */
function useEditionSync() {
  useQuery({
    queryKey: ['edition'],
    queryFn: () => api.get('/edition').then((r) => { setEdition(r.data?.edition); return r.data ?? null; }),
    staleTime: 5 * 60 * 1000,
    refetchInterval: 15 * 60 * 1000,
  });
}

/**
 * On a Nexa site, a Core-only screen opened by its address (the menu doesn't
 * offer them) says so instead — the server refuses its data anyway.
 */
export default function EditionGate({ children }: { children: ReactNode }) {
  useEditionSync();
  const edition = useEdition();
  const { pathname } = useLocation();
  const part = edition === 'nexa' ? corePartOf(pathname) : null;
  return part ? <NotInNexa part={part} /> : <>{children}</>;
}

function NotInNexa({ part }: { part: CorePart }) {
  const navigate = useNavigate();
  return (
    <div className="min-h-screen flex items-center justify-center bg-slate-50 p-6">
      <div className="max-w-md w-full bg-white border border-gray-200 rounded-2xl shadow-sm p-8 text-center">
        <BrandLogo size={56} className="mx-auto" />
        <h1 className="mt-4 text-xl font-bold text-gray-900">{PART_LABEL[part]} isn't part of Nexa</h1>
        <p className="mt-2 text-sm text-gray-600">
          It comes with Core, the full system. Ask us about moving up: your sales, stock and settings all carry over.
        </p>
        <button type="button" onClick={() => navigate('/', { replace: true })}
          className="mt-6 bg-blue-600 hover:bg-blue-700 text-white text-sm font-semibold px-5 py-2.5 rounded-lg">
          Back
        </button>
      </div>
    </div>
  );
}
