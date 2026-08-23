/**
 * Small typed accessors over `process.env`.
 *
 * Deliberately not a global config singleton — each package reads exactly the
 * variables it needs, so a missing variable fails at the boundary that cares.
 */
import { z } from 'zod';

export function requireEnv(name: string, env: NodeJS.ProcessEnv = process.env): string {
  const value = env[name];
  if (value === undefined || value === '') {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

export function optionalEnv(
  name: string,
  fallback: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const value = env[name];
  return value === undefined || value === '' ? fallback : value;
}

export function numberEnv(
  name: string,
  fallback: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Environment variable ${name} must be a number, received: ${raw}`);
  }
  return parsed;
}

export function booleanEnv(
  name: string,
  fallback: boolean,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  return raw === 'true' || raw === '1';
}

export const RuntimeModeSchema = z.enum(['aws', 'local']);
export type RuntimeMode = z.infer<typeof RuntimeModeSchema>;

/**
 * Selects the AWS-backed or local-development implementations of TenantRuntime,
 * the control plane and auth (plan.md §53).
 *
 * Defaults to `aws` so that a misconfigured production container fails closed
 * rather than silently booting into development adapters.
 */
export function runtimeMode(env: NodeJS.ProcessEnv = process.env): RuntimeMode {
  return RuntimeModeSchema.parse(optionalEnv('BMSCORE_RUNTIME_MODE', 'aws', env));
}

export function isLocalMode(env: NodeJS.ProcessEnv = process.env): boolean {
  return runtimeMode(env) === 'local';
}
