import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // The package compiles to dist/ via tsc; never pick up compiled copies.
    exclude: ['**/node_modules/**', '**/dist/**', '**/.git/**'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['src/**/*.test.ts', '**/dist/**'],
      thresholds: { statements: 100, branches: 100, functions: 100, lines: 100 },
    },
  },
});
