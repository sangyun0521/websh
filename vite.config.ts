import { defineConfig } from 'vite';

// Must match the websh server's PORT (server/index.ts defaults to 3100).
const serverPort = process.env.PORT ?? '3100';
const http = `http://127.0.0.1:${serverPort}`;

export default defineConfig({
  // xterm.js and its addons are ~600 kB minified; one chunk is fine for a terminal app.
  build: { chunkSizeWarningLimit: 900 },
  server: {
    proxy: {
      '/ws': { target: `ws://127.0.0.1:${serverPort}`, ws: true },
      '/api': http,
      '/dl': http,
    },
  },
});
