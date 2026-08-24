import { defineConfig } from 'vitest/config';

/**
 * Unit tests only, and deliberately so.
 *
 * What is worth testing here is the pure logic that sits between the browser's strings
 * and the API's JSON — form parsing, value coercion, query building. Component and
 * end-to-end tests would need jsdom or a browser driver, neither of which exists in
 * this repo yet; adding that harness is its own piece of work rather than a rider on
 * Phase 2.
 */
export default defineConfig({
  test: {
    name: 'web',
    environment: 'node',
    include: ['src/**/*.test.ts'],
  },
});
