/**
 * The operator-controlled model allowlist (plan.md §24, lines 1013-1035).
 *
 * plan.md §23 named OpenRouter. This ships on Amazon Bedrock instead — see the Phase 3
 * appendix for the reasoning — but §24's rules are provider-agnostic and are what this
 * file implements: an operator-controlled allowlist, no model slug hard-coded into
 * application code, and no capability inferred from a model's name.
 *
 * Every entry below was read from `aws bedrock list-foundation-models` and
 * `list-inference-profiles` against `af-south-1`, not from documentation. AWS's
 * published region-compatibility table disagrees with the API and is wrong.
 *
 * The ids are `global.*` *inference profiles*, not bare foundation models. In
 * `af-south-1` every Anthropic model is `INFERENCE_PROFILE`-only — there is no
 * `ON_DEMAND` form to call — and the profile is what keeps the request on the region's
 * own `bedrock-runtime` endpoint, which is why this needs no NAT gateway and no public
 * egress (see `infra/cdk/lib/network-stack.ts`).
 */
import { z } from 'zod';
import { BadRequestError } from '@bmscore/shared';

/**
 * One allowlisted model.
 *
 * `supportsTools` and `supportsStreaming` are recorded per entry rather than derived,
 * because plan.md line 1033 forbids inferring capability from a model name. Both were
 * confirmed for the Anthropic Converse models below; a future entry that lacks either
 * must say so here rather than fail at run time.
 */
export interface ModelDescriptor {
  /** Stable key stored in `core.agent_versions.model`. Never the raw Bedrock id. */
  key: string;
  label: string;
  /** Bedrock inference profile id, resolved only inside ModelFactory. */
  profileId: string;
  /** Underlying foundation model — needed for the IAM grant, not for invocation. */
  foundationModelId: string;
  supportsTools: boolean;
  supportsStreaming: boolean;
  /** Rough positioning for the picker, so the UI need not hard-code an order. */
  tier: 'fast' | 'balanced' | 'frontier';
}

/**
 * Verified present and ACTIVE in af-south-1 on 2026-08-24.
 *
 * TwelveLabs Pegasus is deliberately excluded: it is a video-understanding model, not a
 * conversational tool-calling one, so it cannot back an agent.
 *
 * **This is what the platform supports, not what any given account may invoke.** Bedrock
 * gates models per account in two further ways that no discovery API reports:
 * an entitlement ("not available for this account") and, for Anthropic models, a
 * one-time use-case form. `list-foundation-models` returns gated models all the same.
 * `pnpm bedrock:check` probes them for real; narrow with `BEDROCK_ALLOWED_MODELS`.
 */
export const MODEL_CATALOGUE: readonly ModelDescriptor[] = [
  {
    key: 'claude-haiku-4-5',
    label: 'Claude Haiku 4.5',
    profileId: 'global.anthropic.claude-haiku-4-5-20251001-v1:0',
    foundationModelId: 'anthropic.claude-haiku-4-5-20251001-v1:0',
    supportsTools: true,
    supportsStreaming: true,
    tier: 'fast',
  },
  {
    key: 'claude-sonnet-4-5',
    label: 'Claude Sonnet 4.5',
    profileId: 'global.anthropic.claude-sonnet-4-5-20250929-v1:0',
    foundationModelId: 'anthropic.claude-sonnet-4-5-20250929-v1:0',
    supportsTools: true,
    supportsStreaming: true,
    tier: 'balanced',
  },
  {
    key: 'claude-sonnet-4-6',
    label: 'Claude Sonnet 4.6',
    profileId: 'global.anthropic.claude-sonnet-4-6',
    foundationModelId: 'anthropic.claude-sonnet-4-6',
    supportsTools: true,
    supportsStreaming: true,
    tier: 'balanced',
  },
  {
    key: 'claude-sonnet-5',
    label: 'Claude Sonnet 5',
    profileId: 'global.anthropic.claude-sonnet-5',
    foundationModelId: 'anthropic.claude-sonnet-5',
    supportsTools: true,
    supportsStreaming: true,
    tier: 'balanced',
  },
  {
    key: 'claude-opus-4-5',
    label: 'Claude Opus 4.5',
    profileId: 'global.anthropic.claude-opus-4-5-20251101-v1:0',
    foundationModelId: 'anthropic.claude-opus-4-5-20251101-v1:0',
    supportsTools: true,
    supportsStreaming: true,
    tier: 'frontier',
  },
  {
    key: 'claude-opus-5',
    label: 'Claude Opus 5',
    profileId: 'global.anthropic.claude-opus-5',
    foundationModelId: 'anthropic.claude-opus-5',
    supportsTools: true,
    supportsStreaming: true,
    tier: 'frontier',
  },
];

/**
 * Used when an agent version does not name one. Overridable per environment.
 *
 * A middle-tier model, because the default should be a reasonable choice for the
 * majority of operational agents rather than the cheapest or the most capable.
 *
 * Note that presence in this catalogue does **not** mean an account can invoke it —
 * Bedrock gates some models per account (see `resolveAllowedModels`). Run
 * `pnpm bedrock:check` to find out what a given account actually has, and set
 * `BEDROCK_ALLOWED_MODELS` accordingly.
 */
export const DEFAULT_MODEL_KEY = 'claude-sonnet-4-6';

export const ModelKeySchema = z.string().min(1).max(100);

/**
 * The subset of the catalogue this deployment permits, in catalogue order.
 *
 * `BEDROCK_ALLOWED_MODELS` is a comma-separated list of keys; unset means the whole
 * catalogue. An unknown key is a deployment error and is refused loudly rather than
 * skipped — silently serving a smaller allowlist than the operator asked for is the
 * kind of thing nobody notices until an agent stops working.
 */
export function resolveAllowedModels(env: NodeJS.ProcessEnv = process.env): ModelDescriptor[] {
  const configured = (env.BEDROCK_ALLOWED_MODELS ?? '')
    .split(',')
    .map((key) => key.trim())
    .filter(Boolean);

  if (configured.length === 0) return [...MODEL_CATALOGUE];

  const unknown = configured.filter((key) => !MODEL_CATALOGUE.some((m) => m.key === key));
  if (unknown.length > 0) {
    throw new Error(
      `BEDROCK_ALLOWED_MODELS names models that are not in the catalogue: ${unknown.join(', ')}`,
    );
  }

  return MODEL_CATALOGUE.filter((model) => configured.includes(model.key));
}

export function resolveDefaultModelKey(
  allowed: readonly ModelDescriptor[],
  env: NodeJS.ProcessEnv = process.env,
): string {
  const configured = env.BEDROCK_DEFAULT_MODEL?.trim();
  const fallback = allowed.find((model) => model.key === DEFAULT_MODEL_KEY) ?? allowed[0];

  if (!configured) {
    if (!fallback) throw new Error('No Bedrock models are allowed; check BEDROCK_ALLOWED_MODELS');
    return fallback.key;
  }

  if (!allowed.some((model) => model.key === configured)) {
    throw new Error(
      `BEDROCK_DEFAULT_MODEL "${configured}" is not in the allowlist: ${allowed
        .map((model) => model.key)
        .join(', ')}`,
    );
  }
  return configured;
}

/**
 * Resolves a stored/requested model key against the allowlist.
 *
 * A key that exists in the catalogue but is not allowed here fails the same way as one
 * that does not exist at all: the caller learns what it may use, never what the
 * deployment happens to be withholding.
 */
export function requireAllowedModel(
  key: string,
  allowed: readonly ModelDescriptor[],
): ModelDescriptor {
  const found = allowed.find((model) => model.key === key);
  if (!found) {
    throw new BadRequestError(
      `Unknown or unavailable model "${key}". Available: ${allowed.map((m) => m.key).join(', ')}`,
    );
  }
  return found;
}
