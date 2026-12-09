import { logoSrc, productName, useEdition } from '../lib/edition';

/**
 * The logo — Core's (public/logo.png) or, on a site running Nexa, Nexa's
 * (public/nexa-logo.png); both precached for offline use, see vite.config.ts
 * — drawn `size` px square.
 */
export default function BrandLogo({ size = 36, className = '' }: { size?: number; className?: string }) {
  const edition = useEdition();
  return (
    <img
      src={logoSrc(edition)}
      alt={productName(edition)}
      width={size}
      height={size}
      draggable={false}
      className={`flex-shrink-0 select-none ${className}`}
      style={{ width: size, height: size }}
    />
  );
}
