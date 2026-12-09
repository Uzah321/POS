import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import legacy from '@vitejs/plugin-legacy'
import { VitePWA } from 'vite-plugin-pwa'

// https://vite.dev/config/
export default defineConfig({
  plugins: [
    react(),
    // Shop devices don't always get browser updates: the Posiflex tills run
    // Edge 92, and Android handheld POS terminals (built-in receipt printer)
    // ship a Chrome of 60–90 that often can't be updated. Browsers from
    // Chrome/Edge 105 get the normal build; older ones load a second copy with
    // the newer syntax compiled away and the missing built-ins filled in.
    // Without it they stop on the first `?.` and show a blank white page.
    legacy({
      targets: ['chrome >= 49', 'edge >= 79', 'firefox >= 60', 'safari >= 11', 'ios_saf >= 11', 'samsung >= 5'],
    }),
    VitePWA({
      registerType: 'autoUpdate',
      // Register the service worker manually so localhost installs can opt out.
      injectRegister: false,
      // logo.png is the Core logo inside the app (BrandLogo): precached so it shows offline too.
      // nexa-logo.png / nexa-icon-192.png: the same for a site running Nexa (lib/edition.ts).
      includeAssets: ['favicon.ico', 'apple-touch-icon.png', 'logo.png', 'nexa-logo.png', 'nexa-icon-192.png'],
      manifest: {
        name: 'Core',
        short_name: 'Core',
        description: 'Point of Sale System',
        theme_color: '#2563eb',
        background_color: '#ffffff',
        // Installed on a till tablet it should own the whole screen — no browser
        // bar, no Android status/nav bars. Falls back to standalone where
        // fullscreen isn't supported.
        display: 'fullscreen',
        display_override: ['fullscreen', 'standalone'],
        // No fixed orientation: tablets lock landscape, phones portrait, at
        // runtime (see main.tsx) — the manifest can't tell them apart.
        start_url: '/',
        scope: '/',
        icons: [
          { src: '/pwa-192x192.png', sizes: '192x192', type: 'image/png' },
          { src: '/pwa-512x512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
          // Full-bleed (navy to the edges) for launchers that cut the icon to their own shape.
          { src: '/pwa-maskable-512x512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      },
      workbox: {
        // jsPDF (added for the stock-sheet export) pushed the main bundle past the
        // default 2 MiB precache limit — raise it so the build doesn't fail.
        maximumFileSizeToCacheInBytes: 6 * 1024 * 1024,
        // Remove caches from previous SW versions so old data does not serve stale responses
        cleanupOutdatedCaches: true,
        // Take control immediately without waiting for tabs to close
        skipWaiting: true,
        clientsClaim: true,
        runtimeCaching: [
          {
            urlPattern: /\/api\/products(\?.*)?$/,
            handler: 'NetworkFirst',
            options: { cacheName: 'api-products', networkTimeoutSeconds: 3, expiration: { maxEntries: 10, maxAgeSeconds: 86400 } },
          },
          {
            urlPattern: /\/api\/categories(\?.*)?$/,
            handler: 'NetworkFirst',
            options: { cacheName: 'api-categories', networkTimeoutSeconds: 3, expiration: { maxEntries: 5, maxAgeSeconds: 86400 } },
          },
          {
            urlPattern: /\/api\/settings(\?.*)?$/,
            handler: 'NetworkFirst',
            options: { cacheName: 'api-settings', networkTimeoutSeconds: 3, expiration: { maxEntries: 5, maxAgeSeconds: 86400 } },
          },
          {
            urlPattern: /\/api\/currencies(\?.*)?$/,
            handler: 'NetworkFirst',
            options: { cacheName: 'api-currencies', networkTimeoutSeconds: 3, expiration: { maxEntries: 5, maxAgeSeconds: 86400 } },
          },
          {
            urlPattern: /\/api\/warehouses(\?.*)?$/,
            handler: 'NetworkFirst',
            options: { cacheName: 'api-warehouses', networkTimeoutSeconds: 3, expiration: { maxEntries: 5, maxAgeSeconds: 86400 } },
          },
          {
            urlPattern: /\/api\/customers(\?.*)?$/,
            handler: 'NetworkFirst',
            options: { cacheName: 'api-customers', networkTimeoutSeconds: 3, expiration: { maxEntries: 5, maxAgeSeconds: 86400 } },
          },
          {
            urlPattern: /\/api\/branches(\?.*)?$/,
            handler: 'NetworkFirst',
            options: { cacheName: 'api-branches', networkTimeoutSeconds: 3, expiration: { maxEntries: 5, maxAgeSeconds: 86400 } },
          },
          {
            urlPattern: /\/api\/tax-rates(\?.*)?$/,
            handler: 'NetworkFirst',
            options: { cacheName: 'api-tax-rates', networkTimeoutSeconds: 3, expiration: { maxEntries: 5, maxAgeSeconds: 86400 } },
          },
          {
            urlPattern: /\/api\/auth\/me$/,
            handler: 'NetworkFirst',
            options: { cacheName: 'api-auth', networkTimeoutSeconds: 3, expiration: { maxEntries: 2, maxAgeSeconds: 3600 } },
          },
        ],
        navigateFallback: '/index.html',
        // Exclude API routes and any server-rendered paths from the SW navigation fallback
        navigateFallbackDenylist: [/^\/api/, /^\/storage/],
      },
    }),
  ],
  build: {
    // No build.target: the legacy plugin above sets it (Chrome/Edge 105 for the
    // normal build) and covers older browsers with its own copy.
    outDir: '../backend/public',
    emptyOutDir: false,
  },
  server: {
    host: true,
    proxy: {
      // Native dev: frontend and backend share the same localhost, so the
      // default is right. Dockerized dev sets VITE_DEV_PROXY_TARGET to the
      // backend service's Compose DNS name, since 127.0.0.1 inside the
      // frontend container would otherwise mean "this container", not the
      // backend one.
      '/api': {
        target: process.env.VITE_DEV_PROXY_TARGET || 'http://127.0.0.1:8080',
        changeOrigin: true,
      },
    },
  },
})
