#!/usr/bin/env tsx
/**
 * Runs one app with its `.env` loaded into the environment.
 *
 * `apps/*` deliberately have no dotenv loader (§3) — a deployed task gets its
 * configuration from the task definition and Secrets Manager, and a loader that read a
 * file would be one more way for a stage to pick up something nobody meant it to.
 *
 * That leaves local development needing to export the variables, and the obvious
 * `set -a; . apps/api/.env` **breaks**: `DEV_AUTH_PUBLIC_JWK` is a JSON object, so the
 * shell splits it on whitespace and strips its braces, and the API then dies in
 * `buildTokenVerifier` with a JSON syntax error that points at the auth code rather than
 * at how the variable was loaded. This reads the file and passes it as an env map, which
 * is the whole of the difference.
 *
 *     pnpm dev:egress
 *     pnpm dev:ingress
 */
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

const app = process.argv[2];
if (!app) {
  console.error('usage: tsx scripts/run-app.ts <app-name> [entry]');
  process.exit(1);
}

const entry = process.argv[3] ?? path.join('apps', app, 'src', 'index.ts');
const envFile = path.join('apps', app, '.env');

const env: NodeJS.ProcessEnv = { ...process.env };
if (existsSync(envFile)) {
  for (const line of readFileSync(envFile, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const at = line.indexOf('=');
    if (at < 1) continue;
    // Everything after the first `=` verbatim, quotes and braces and spaces included.
    env[line.slice(0, at).trim()] = line.slice(at + 1);
  }
  console.log(`[run-app] loaded ${envFile}`);
} else {
  console.log(`[run-app] no ${envFile}; using the ambient environment`);
}

const child = spawn('tsx', ['watch', entry], { env, stdio: 'inherit' });
child.on('exit', (code) => {
  process.exit(code ?? 0);
});
