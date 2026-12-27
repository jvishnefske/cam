import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.{js,ts}'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov'],
      // Every script served from this site that runs in the browser.
      include: ['*.js', 'dag/**/*.{js,ts}', 'pkg/**/*.js'],
      exclude: ['dag/build.mjs', 'vitest.config.mjs'],
    },
  },
});
