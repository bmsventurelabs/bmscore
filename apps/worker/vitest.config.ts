import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    name: 'worker',
    environment: 'node',
    include: ['src/**/*.test.ts', 'test/**/*.test.ts'],
    // Redelivery is a wall-clock property: these suites wait out real visibility
    // timeouts against ElasticMQ rather than faking the clock, because the thing under
    // test is what SQS does, not what we believe it does.
    testTimeout: 60_000,
    hookTimeout: 60_000,
    env: { LOG_LEVEL: 'silent' },
  },
});
