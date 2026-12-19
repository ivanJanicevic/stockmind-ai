import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

// The API (apps/api) serves /api/*, including better-auth at /api/auth/*.
// The proxy keeps the browser on one origin, so the session cookie is
// first-party. API_URL overrides the target.
const api = process.env.API_URL ?? 'http://localhost:3001';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: { '/api': { target: api } },
  },
  test: {
    environment: 'jsdom',
    include: ['test/**/*.test.{ts,tsx}'],
    restoreMocks: true,
  },
});
