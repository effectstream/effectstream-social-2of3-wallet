import { defineConfig } from 'vite';
import { resolve } from 'path';
import wasm from 'vite-plugin-wasm';
import topLevelAwait from 'vite-plugin-top-level-await';
import { nodePolyfills } from 'vite-plugin-node-polyfills';

// Port 9000 is mandatory in dev: it's the only origin authorized in the Google
// OAuth client. For deployed environments, add the deployed origin to the
// "Authorized JavaScript origins" list in Google Cloud Console.
export default defineConfig({
  plugins: [
    // Lucid Evolution → pbkdf2 / readable-stream / hash-base pull in Node-only
    // globals (process, Buffer, global) and modules (events, util, stream).
    nodePolyfills({
      globals: { Buffer: true, global: true, process: true },
      protocolImports: true,
    }),
    wasm(),
    topLevelAwait(),
  ],
  server: {
    port: 9000,
    strictPort: true,
    host: 'localhost',
  },
  preview: {
    port: 9000,
    strictPort: true,
  },
  build: {
    rollupOptions: {
      input: {
        // Standalone wallet UI at /
        main: resolve(__dirname, 'index.html'),
        // Iframe-targeted embed at /embed/
        embed: resolve(__dirname, 'embed/index.html'),
        // Top-level popup that reads unpartitioned IDB and posts back to opener
        syncHelper: resolve(__dirname, 'sync-helper/index.html'),
      },
    },
    commonjsOptions: {
      // Force every CommonJS module behind a lazy proxy. Required for
      // Lucid Evolution's @harmoniclabs/cbor packages whose ESM-interop has
      // a circular dep that Rollup's default ('auto') wrapper resolves to
      // an empty placeholder, breaking `class SubCborRef extends CborString`.
      strictRequires: true,
      transformMixedEsModules: true,
    },
  },
  optimizeDeps: {
    // Midnight ledger ships ESM-integrated WASM; exclude from prebundle so
    // vite-plugin-wasm can fetch+instantiate at runtime.
    exclude: ['@midnight-ntwrk/ledger-v8'],
  },
});
