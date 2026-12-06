import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { VitePWA } from 'vite-plugin-pwa';

export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    // Custom SW (src/sw.ts): precache + Range streaming of decrypted files (SPEC §9).
    VitePWA({
      strategies: 'injectManifest',
      srcDir: 'src',
      filename: 'sw.ts',
      injectRegister: false,
      registerType: 'autoUpdate',
      injectManifest: {
        globPatterns: ['**/*.{js,css,html,svg,png,webmanifest}'],
        // Lazy extras (password dictionaries, HEIC/zstd/AVIF codecs) load on demand, not at install.
        globIgnores: [
          '**/node_modules/**',
          '**/dist-*.js',
          '**/heic-*.js',
          '**/libheif*',
          '**/*.wasm',
        ],
        maximumFileSizeToCacheInBytes: 3 * 1024 * 1024,
      },
      devOptions: { enabled: true, type: 'module' },
      manifest: {
        name: 'RepoVault',
        short_name: 'RepoVault',
        description:
          'End-to-end encrypted photos, videos and files in your own private GitHub repos.',
        start_url: '/app',
        scope: '/',
        display: 'standalone',
        background_color: '#09090b',
        theme_color: '#09090b',
        icons: [
          { src: '/icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: '/icon-512.png', sizes: '512x512', type: 'image/png' },
          {
            src: '/icon-maskable-512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'maskable',
          },
        ],
      },
    }),
  ],
  server: {
    port: 5173,
    strictPort: true,
    // Same-origin /api in dev: Vite proxies to `wrangler dev` (apps/worker).
    proxy: { '/api': { target: 'http://localhost:8787', changeOrigin: false } },
  },
  build: {
    target: 'es2023',
    sourcemap: true,
  },
});
