import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The built dashboard is served by the gateway at /dashboard (same origin, so
// no CORS). In development, Vite serves it and proxies API calls to the gateway.
export default defineConfig({
  base: '/dashboard/',
  plugins: [react()],
  server: {
    port: 5173,
    proxy: { '/admin': 'http://localhost:3000' },
  },
});
