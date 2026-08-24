/**
 * The allowlist is the only thing standing between a stored string and a Bedrock
 * invocation, so its failure modes matter more than its happy path.
 */
import { describe, expect, it } from 'vitest';
import { BadRequestError } from '@bmscore/shared';
import {
  MODEL_CATALOGUE,
  requireAllowedModel,
  resolveAllowedModels,
  resolveDefaultModelKey,
} from './models.js';

describe('model catalogue', () => {
  it('uses global inference profiles, which is what keeps traffic on the regional endpoint', () => {
    // Every Anthropic model in af-south-1 is INFERENCE_PROFILE-only — there is no
    // ON_DEMAND form. A bare foundation-model id here would fail at invocation time.
    for (const model of MODEL_CATALOGUE) {
      expect(model.profileId.startsWith('global.')).toBe(true);
      expect(model.foundationModelId.startsWith('global.')).toBe(false);
    }
  });

  it('records capabilities rather than leaving them to be inferred', () => {
    // plan.md line 1033 forbids inferring capability from a model name.
    for (const model of MODEL_CATALOGUE) {
      expect(typeof model.supportsTools).toBe('boolean');
      expect(typeof model.supportsStreaming).toBe('boolean');
    }
  });

  it('has unique keys', () => {
    const keys = MODEL_CATALOGUE.map((model) => model.key);
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe('resolveAllowedModels', () => {
  it('defaults to the whole catalogue when unconfigured', () => {
    expect(resolveAllowedModels({})).toHaveLength(MODEL_CATALOGUE.length);
  });

  it('narrows to the configured subset', () => {
    const allowed = resolveAllowedModels({ BEDROCK_ALLOWED_MODELS: 'claude-haiku-4-5' });
    expect(allowed.map((model) => model.key)).toEqual(['claude-haiku-4-5']);
  });

  it('tolerates whitespace and empty entries', () => {
    const allowed = resolveAllowedModels({
      BEDROCK_ALLOWED_MODELS: ' claude-haiku-4-5 , , claude-opus-5 ',
    });
    expect(allowed.map((model) => model.key)).toEqual(['claude-haiku-4-5', 'claude-opus-5']);
  });

  /**
   * Loudly, at boot. A typo that silently produced a narrower allowlist would surface
   * much later as an agent that mysteriously cannot use the model it was configured with.
   */
  it('refuses an unknown key instead of skipping it', () => {
    expect(() => resolveAllowedModels({ BEDROCK_ALLOWED_MODELS: 'gpt-4o' })).toThrow(/catalogue/);
  });
});

describe('resolveDefaultModelKey', () => {
  it('refuses a default outside the allowlist', () => {
    const allowed = resolveAllowedModels({ BEDROCK_ALLOWED_MODELS: 'claude-haiku-4-5' });
    expect(() =>
      resolveDefaultModelKey(allowed, { BEDROCK_DEFAULT_MODEL: 'claude-opus-5' }),
    ).toThrow(/allowlist/);
  });

  it('falls back to a member of the allowlist when unset', () => {
    const allowed = resolveAllowedModels({ BEDROCK_ALLOWED_MODELS: 'claude-opus-5' });
    expect(resolveDefaultModelKey(allowed, {})).toBe('claude-opus-5');
  });
});

describe('requireAllowedModel', () => {
  const allowed = resolveAllowedModels({ BEDROCK_ALLOWED_MODELS: 'claude-haiku-4-5' });

  it('returns the descriptor for an allowed key', () => {
    expect(requireAllowedModel('claude-haiku-4-5', allowed).profileId).toBe(
      'global.anthropic.claude-haiku-4-5-20251001-v1:0',
    );
  });

  /**
   * A catalogue model that this deployment withholds must fail exactly like one that
   * does not exist — the caller learns what it may use, never what is being withheld.
   */
  it('refuses a real model that this deployment does not allow', () => {
    expect(() => requireAllowedModel('claude-opus-5', allowed)).toThrow(BadRequestError);
    expect(() => requireAllowedModel('nonexistent-model', allowed)).toThrow(BadRequestError);
  });

  it('refuses a raw Bedrock profile id supplied in place of a key', () => {
    // The indirection is the point: a stored string can never become an arbitrary
    // Bedrock invocation.
    expect(() =>
      requireAllowedModel('global.anthropic.claude-haiku-4-5-20251001-v1:0', allowed),
    ).toThrow(BadRequestError);
  });
});
