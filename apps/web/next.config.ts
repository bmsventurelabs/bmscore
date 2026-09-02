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

  /**
   * Next writes `AGENTS.md` and `CLAUDE.md` into this directory on every dev start.
   *
   * The repository already has a hand-written `CLAUDE.md` at the root, which is the file
   * this codebase's conventions actually live in. A generated one beside it competes with
   * that, says nothing the root file does not, and reappears after every `next dev` — so
   * it is either committed churn or permanent noise in `git status`.
   */
  agentRules: false,
};

export default nextConfig;
