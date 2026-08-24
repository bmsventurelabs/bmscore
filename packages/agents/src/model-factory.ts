/**
 * ModelFactory (plan.md §23, lines 987-1005).
 *
 * Responsibilities the spec asks for: resolve the configured model, build a chat model
 * the agent harness can use, stream, capture usage metadata, normalise errors. The
 * provider is Amazon Bedrock rather than OpenRouter (see the Phase 3 appendix), so
 * "resolve the API key" becomes "sign with the task role" — there is no key.
 *
 * Nothing else in the codebase may construct a chat model. That is what keeps the
 * allowlist meaningful: a raw Bedrock id cannot reach the SDK without passing through
 * `requireAllowedModel` here.
 */
import { ChatBedrockConverse } from '@langchain/aws';
import { optionalEnv, numberEnv, ServiceUnavailableError, BadRequestError } from '@bmscore/shared';
import type { Logger } from '@bmscore/shared';
import {
  requireAllowedModel,
  resolveAllowedModels,
  resolveDefaultModelKey,
  type ModelDescriptor,
} from './models.js';

export interface ModelFactoryOptions {
  region?: string;
  allowed?: readonly ModelDescriptor[];
  defaultModelKey?: string;
  logger?: Logger;
  /** Ceiling on a single response. Not a cost control — a runaway-generation guard. */
  maxTokens?: number;
}

export interface BuildModelOptions {
  /** Streaming is on by default; the agent test UI needs it and it costs nothing. */
  streaming?: boolean;
  temperature?: number;
}

export class ModelFactory {
  readonly allowed: readonly ModelDescriptor[];
  readonly defaultModelKey: string;
  private readonly region: string;
  private readonly maxTokens: number;
  private readonly logger?: Logger;

  constructor(options: ModelFactoryOptions = {}) {
    this.allowed = options.allowed ?? resolveAllowedModels();
    this.defaultModelKey = options.defaultModelKey ?? resolveDefaultModelKey(this.allowed);
    this.region = options.region ?? optionalEnv('BEDROCK_REGION', 'af-south-1');
    this.maxTokens = options.maxTokens ?? numberEnv('BEDROCK_MAX_TOKENS', 4096);
    this.logger = options.logger;
  }

  /** Mirrors the `.fromEnv` convention used by ControlPlane and CognitoTokenVerifier. */
  static fromEnv(env: NodeJS.ProcessEnv = process.env, logger?: Logger): ModelFactory {
    const allowed = resolveAllowedModels(env);
    return new ModelFactory({
      allowed,
      defaultModelKey: resolveDefaultModelKey(allowed, env),
      // Bedrock is reached over a VPC interface endpoint in the application's own
      // region, so this tracks AWS_REGION rather than being independently configured.
      region: optionalEnv('BEDROCK_REGION', optionalEnv('AWS_REGION', 'af-south-1', env), env),
      maxTokens: numberEnv('BEDROCK_MAX_TOKENS', 4096, env),
      logger,
    });
  }

  /** What the Agent Builder's model picker renders. Never exposes profile ids. */
  listModels(): { key: string; label: string; tier: ModelDescriptor['tier']; default: boolean }[] {
    return this.allowed.map((model) => ({
      key: model.key,
      label: model.label,
      tier: model.tier,
      default: model.key === this.defaultModelKey,
    }));
  }

  resolve(modelKey?: string | null): ModelDescriptor {
    return requireAllowedModel(modelKey?.trim() || this.defaultModelKey, this.allowed);
  }

  /**
   * Builds a chat model for one agent run.
   *
   * Credentials are deliberately not passed: the AWS SDK's default provider chain picks
   * up the ECS task role in production and the developer's profile locally, so no key
   * material is ever configured, logged or rotated by this application.
   */
  build(modelKey: string | null | undefined, options: BuildModelOptions = {}): ChatBedrockConverse {
    const descriptor = this.resolve(modelKey);
    const streaming = options.streaming ?? true;

    // plan.md line 1033: capability is recorded, never inferred. An allowlist entry that
    // cannot do what the agent harness requires must fail here, not mid-conversation.
    if (!descriptor.supportsTools) {
      throw new BadRequestError(`Model "${descriptor.key}" does not support tool calling`);
    }
    if (streaming && !descriptor.supportsStreaming) {
      throw new BadRequestError(`Model "${descriptor.key}" does not support streaming`);
    }

    this.logger?.debug('building bedrock model', {
      model_key: descriptor.key,
      region: this.region,
    });

    return new ChatBedrockConverse({
      model: descriptor.profileId,
      region: this.region,
      streaming,
      maxTokens: this.maxTokens,
      ...(options.temperature === undefined ? {} : { temperature: options.temperature }),
    });
  }
}

/**
 * Turns a Bedrock/SDK failure into an AppError the API layer already knows how to
 * render (plan.md line 1005, "normalise errors").
 *
 * Throttling and transient service faults become 503 so a client can sensibly retry;
 * an authorisation failure stays distinct because in this system it almost always means
 * the IAM grant is missing the empty-region `foundation-model` ARN that global inference
 * profiles require, and a generic 500 would send the reader hunting in the wrong place.
 */
export function normaliseModelError(error: unknown): Error {
  if (!(error instanceof Error)) return new Error(String(error));

  const name = error.name;

  if (name === 'ThrottlingException' || name === 'TooManyRequestsException') {
    return new ServiceUnavailableError('The AI provider is rate limiting; please retry shortly');
  }
  if (name === 'ModelTimeoutException' || name === 'ServiceUnavailableException') {
    return new ServiceUnavailableError('The AI provider is temporarily unavailable');
  }
  /*
   * AccessDenied has two quite different causes here, and conflating them sends the
   * reader to the wrong place. "not available for this account" is an entitlement
   * problem fixed in the Bedrock console; anything else is almost always the IAM grant
   * missing the empty-region foundation-model ARN that global profiles require.
   */
  if (name === 'AccessDeniedException') {
    if (/not available for this account/i.test(error.message)) {
      return new BadRequestError(
        'This model is not enabled for the AWS account. Enable it under Bedrock → Model ' +
          'access, or narrow BEDROCK_ALLOWED_MODELS to the models this account can use ' +
          '(`pnpm bedrock:check` lists them).',
      );
    }
    return new ServiceUnavailableError(
      'The platform is not authorised to invoke this model. For a global.* inference ' +
        'profile the IAM policy must grant the inference-profile ARN and the underlying ' +
        'foundation-model ARN, including its empty-region form.',
    );
  }

  /*
   * Bedrock reports the Anthropic use-case gate as a *missing resource*, which reads as
   * a typo in the model id rather than a one-time form nobody has filled in.
   */
  if (name === 'ResourceNotFoundException' && /use case details/i.test(error.message)) {
    return new BadRequestError(
      'Amazon Bedrock requires the Anthropic use case details form to be submitted for ' +
        'this account before this model can be used. Complete it under Bedrock → Model ' +
        'access in the AWS console; access can take a few minutes to propagate.',
    );
  }

  if (name === 'ValidationException') {
    return new BadRequestError(`The AI provider rejected the request: ${error.message}`);
  }

  return error;
}
