import path from 'node:path';
import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  /**
   * `standalone` emits a self-contained server bundle with only the traced
   * dependencies, which is what the Fargate image runs. Without it the runtime
   * image would need the whole pnpm symlink farm copied in, which is the trap
   * the previous SvelteKit Dockerfile documented at length.
   */
  output: 'standalone',

  /**
   * pnpm hoists to the workspace root, so dependency tracing has to start there
   * rather than at `apps/web` — otherwise the standalone bundle omits anything
   * resolved through the root `.pnpm` store (the Cognito SDK, most obviously).
   */
  outputFileTracingRoot: path.join(import.meta.dirname, '../..'),
};

export default nextConfig;
