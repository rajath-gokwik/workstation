import fs from 'node:fs';
import path from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

const dataDir = process.env.ONCALL_DATA_DIR ?? path.resolve(import.meta.dirname, 'data');

// Dev only: inject the server's bearer token into the page, as the server does in production.
const injectToken = (): Plugin => ({
  name: 'oncall-token',
  apply: 'serve',
  transformIndexHtml(html) {
    const file = path.join(dataDir, 'token');
    const token = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim() : '';
    return html.replace('</head>', `<script>window.__ONCALL_TOKEN__=${JSON.stringify(token)}</script></head>`);
  },
});

export default defineConfig({
  root: 'web',
  plugins: [react(), injectToken()],
  build: { outDir: '../dist', emptyOutDir: true },
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    proxy: { '/api': { target: 'http://127.0.0.1:4310', changeOrigin: true }, '/ws': { target: 'ws://127.0.0.1:4310', ws: true, changeOrigin: true } },
  },
});
