/**
 * @bmscore/agents — OpenRouter-shaped agent runtime, on Amazon Bedrock (plan.md §23-§29).
 *
 * plan.md §23 named OpenRouter as the MVP provider. This ships on Bedrock instead; the
 * reasoning is recorded in the Phase 3 appendix and in the README's deviation table.
 * Every rule §23-§24 imposed on the provider integration still holds: no model slug
 * hard-coded in application code, an operator-controlled allowlist, capability recorded
 * rather than inferred, and per-run usage captured.
 */
export * from './types.js';
export * from './models.js';
export * from './model-factory.js';
export * from './permissions.js';
export * from './tool-registry.js';
export * from './connector-gateway.js';
export * from './mcp-permissions.js';
export * from './agent-service.js';
export * from './thread-service.js';
export * from './agent-factory.js';
