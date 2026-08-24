/**
 * Error normalisation is worth testing precisely because its whole job is to tell
 * someone where to look. Bedrock reports two unrelated problems as `AccessDenied` and a
 * third — the Anthropic use-case gate — as a *missing resource*, so the naive mapping
 * sends the reader hunting in the wrong place. Each of these was observed live against
 * af-south-1 while building Phase 3.
 */
import { describe, expect, it } from 'vitest';
import { BadRequestError, ServiceUnavailableError } from '@bmscore/shared';
import { ModelFactory, normaliseModelError } from './model-factory.js';

/** Rebuilds an AWS SDK error, whose `name` carries the exception type. */
function awsError(name: string, message: string): Error {
  const error = new Error(message);
  error.name = name;
  return error;
}

describe('normaliseModelError', () => {
  it('separates an unentitled model from a missing IAM grant', () => {
    const entitlement = normaliseModelError(
      awsError(
        'AccessDeniedException',
        'anthropic.claude-opus-5 is not available for this account. You can explore other available models on Amazon Bedrock.',
      ),
    );
    expect(entitlement).toBeInstanceOf(BadRequestError);
    expect(entitlement.message).toMatch(/Model access/i);
    // Must NOT blame the IAM policy — that is a different fix in a different console.
    expect(entitlement.message).not.toMatch(/empty-region|inference-profile ARN/i);

    const iam = normaliseModelError(
      awsError(
        'AccessDeniedException',
        'User: arn:aws:iam::1234:user/x is not authorized to perform: bedrock:InvokeModel',
      ),
    );
    expect(iam).toBeInstanceOf(ServiceUnavailableError);
    expect(iam.message).toMatch(/empty-region/i);
  });

  it('explains the Anthropic use-case gate rather than passing on "not found"', () => {
    const gated = normaliseModelError(
      awsError(
        'ResourceNotFoundException',
        'Model use case details have not been submitted for this account. Fill out the Anthropic use case details form before using the model.',
      ),
    );
    expect(gated).toBeInstanceOf(BadRequestError);
    expect(gated.message).toMatch(/use case details form/i);
  });

  it('leaves an unrelated ResourceNotFound alone', () => {
    const other = awsError('ResourceNotFoundException', 'No such model id');
    expect(normaliseModelError(other)).toBe(other);
  });

  it('makes throttling and outages retryable', () => {
    expect(normaliseModelError(awsError('ThrottlingException', 'slow down'))).toBeInstanceOf(
      ServiceUnavailableError,
    );
    expect(normaliseModelError(awsError('ModelTimeoutException', 'timed out'))).toBeInstanceOf(
      ServiceUnavailableError,
    );
  });

  it('passes an unrecognised error through unchanged', () => {
    const boom = new Error('something else entirely');
    expect(normaliseModelError(boom)).toBe(boom);
  });
});

describe('ModelFactory', () => {
  const factory = new ModelFactory({
    allowed: undefined,
    defaultModelKey: undefined,
    region: 'af-south-1',
  });

  it('marks exactly one model as the default for the picker', () => {
    expect(factory.listModels().filter((model) => model.default)).toHaveLength(1);
  });

  it('never exposes a raw Bedrock profile id to the UI', () => {
    // The indirection is what keeps the allowlist meaningful.
    for (const model of factory.listModels()) {
      expect(model).not.toHaveProperty('profileId');
      expect(model.key).not.toMatch(/^global\./);
    }
  });

  it('falls back to the default when an agent version names no model', () => {
    expect(factory.resolve(null).key).toBe(factory.defaultModelKey);
    expect(factory.resolve('   ').key).toBe(factory.defaultModelKey);
  });

  it('builds a streaming model bound to the configured region', () => {
    const model = factory.build('claude-sonnet-4-6');
    expect(model.region).toBe('af-south-1');
    expect(model.streaming).toBe(true);
  });
});
