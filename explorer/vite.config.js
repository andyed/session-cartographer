import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { turboEntryPlugin } from './server/turbo-entry.js';

// Load telemetry as native Node modules: its workers and executable helpers
// must retain their source paths instead of being bundled into Vite's config.
const internalsRouteUrl = new URL('./server/internals-route.js', import.meta.url).href;
const { internalsUiPlugin } = await import(internalsRouteUrl);
const explorerUiUrl = new URL('./server/explorer-ui.js', import.meta.url).href;
const { explorerUiPlugin } = await import(explorerUiUrl);
const trainsRouteUrl = new URL('./server/trains-route.js', import.meta.url).href;
const { trainsUiPlugin } = await import(trainsRouteUrl);
const plansRouteUrl = new URL('./server/plans-route.js', import.meta.url).href;
const { plansUiPlugin } = await import(plansRouteUrl);

const isDemo = process.env.VITE_DEMO === 'true';
// Keep the proxy target in step with the API server, which reads the same var
// (server/index.js). Lets the Explorer sidestep a 2526 already held by a
// headless Turbo server instead of exiting on EADDRINUSE.
const apiPort = process.env.CARTOGRAPHER_API_PORT || '2526';

export default defineConfig({
  plugins: [react(), ...(!isDemo ? [turboEntryPlugin(), internalsUiPlugin(), trainsUiPlugin(), plansUiPlugin(), explorerUiPlugin()] : [])],
  base: isDemo ? '/session-cartographer/' : '/',
  resolve: {
    // The split diff view never highlights syntax; see src/lib/lowlight-stub.js
    // for the measurement that keeps highlight.js out of the bundle.
    // fileURLToPath, not URL.pathname: on Windows .pathname is "/C:/...", which
    // esbuild resolved to C:\C:\... and the dev server exited at startup.
    alias: { lowlight: fileURLToPath(new URL('./src/lib/lowlight-stub.js', import.meta.url)) },
  },
  server: {
    host: '127.0.0.1',
    port: 2527,
    proxy: {
      '/api': `http://127.0.0.1:${apiPort}`,
    },
  },
  preview: {
    host: '127.0.0.1',
    port: 2527,
    proxy: {
      '/api': `http://127.0.0.1:${apiPort}`,
    },
  },
  // SPA fallback — /session/* deep links route to index.html
  appType: 'spa',
});
