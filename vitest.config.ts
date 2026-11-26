import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      '@stp/contracts': resolve(__dirname, 'packages/contracts/src/index.ts'),
      '@stp/treasury': resolve(__dirname, 'packages/treasury/src/index.ts'),
      '@stp/worker': resolve(__dirname, 'services/worker/src/index.ts'),
      '@stp/api': resolve(__dirname, 'services/api/src/index.ts'),
    },
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    testTimeout: 45_000,
    hookTimeout: 60_000,
  },
});
