/**
 * Choosing a provider for **local development only**.
 *
 * The deployed sender does not use this and must never be changed to: it reads its key
 * from Secrets Manager in `apps/email-sender/src/context.ts`, which is the one path that
 * runs on AWS. This file exists for the loop that path cannot serve — "is my Resend key
 * and my domain verification actually right?" — which otherwise takes a fifteen-minute
 * deploy to ask.
 *
 * ## Sending real email from a laptop needs two deliberate acts, not one
 *
 * A real key alone is not enough. `EMAIL_FROM_ADDRESS` still defaults to
 * `no-reply@bmscore.invalid`, and `.invalid` is reserved by RFC 2606 and can never be a
 * verified sending domain — so a developer who exports a key they were handed still
 * cannot mail anybody until they *also* set a from-address on purpose.
 *
 * That is the safety property, and it is worth keeping: local fixtures are full of
 * addresses like `a@example.test`, but they are one careless seed away from being real
 * ones, and a mistake here reaches a stranger's inbox rather than a log file.
 *
 * ## Why it refuses outside local mode
 *
 * `assertLocalMode`, the same guard `DevTokenIssuer` and `DevUserProfileClient` use. A
 * deployed task that somehow reached this code cannot quietly start sending with a key
 * from its environment — it fails loudly instead. The guard is what makes "this does not
 * affect production" a structural fact rather than a promise in a comment.
 */
import { isLocalMode, optionalEnv, type Logger } from '@bmscore/shared';
import { ResendEmailProvider, StubEmailProvider, type EmailProvider } from './resend-client.js';

/** The placeholder domain that cannot be verified, and so cannot send. */
const UNCONFIGURED_SENDER = 'bmscore <no-reply@bmscore.invalid>';

function assertLocalMode(env: NodeJS.ProcessEnv): void {
  if (!isLocalMode(env)) {
    throw new Error(
      'localEmailProvider is for local development only and requires ' +
        'BMSCORE_RUNTIME_MODE=local. Deployed senders read their key from Secrets Manager.',
    );
  }
}

export interface LocalEmailProviderOptions {
  env?: NodeJS.ProcessEnv;
  logger?: Logger;
}

/**
 * A real provider when `RESEND_API_KEY` is set and a sender has been chosen; the stub
 * otherwise.
 *
 * The key is validated by prefix rather than trusted, so a shell that exported an empty
 * variable — or the literal string `re_YOUR_KEY` from a copied command — falls back to
 * the stub instead of failing every send with a 401 from the provider.
 */
export function localEmailProvider(options: LocalEmailProviderOptions = {}): EmailProvider {
  const env = options.env ?? process.env;
  const logger = options.logger;
  assertLocalMode(env);

  const apiKey = env.RESEND_API_KEY?.trim();
  if (!apiKey) return new StubEmailProvider(logger);

  if (!apiKey.startsWith('re_')) {
    logger?.warn('RESEND_API_KEY does not look like a Resend key; using the stub instead');
    return new StubEmailProvider(logger);
  }

  const from = optionalEnv('EMAIL_FROM_ADDRESS', UNCONFIGURED_SENDER, env);
  if (from === UNCONFIGURED_SENDER) {
    logger?.warn(
      'RESEND_API_KEY is set but EMAIL_FROM_ADDRESS is not; using the stub. ' +
        'Set a from-address on a domain you have verified to send for real.',
    );
    return new StubEmailProvider(logger);
  }

  // Loud on purpose. Everything else about local development is inert — the databases
  // are fixtures, the queue is a container, the tokens are self-signed — and this is the
  // one switch that reaches a real person.
  logger?.warn(`SENDING REAL EMAIL from ${from} — RESEND_API_KEY is set`);

  return new ResendEmailProvider({ apiKey, logger });
}
