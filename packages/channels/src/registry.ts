/**
 * The channel registry and the deployment allowlist.
 *
 * Same shape as `packages/connectors/src/registry.ts`, and for the same reasons: an
 * operator-controlled list validated at boot, so a typo fails the deployment rather than
 * the first webhook. Unset means **none** — putting a public writer in front of the
 * worker's queue is opt-in per stage.
 *
 * One extra rule this registry has and the connector one does not: an adapter whose
 * descriptor says `available: false` cannot be allowlisted at all. Slack and Telegram are
 * written and tested but not shipped, and the way to prevent "it compiled, so we turned it
 * on" is to make turning it on fail.
 */
import { SlackAdapter } from './adapters/slack.js';
import { TelegramAdapter } from './adapters/telegram.js';
import { WhatsAppAdapter } from './adapters/whatsapp.js';
import { isChannelProvider, type ChannelProvider } from './providers.js';
import type { ChannelAdapter } from './types.js';

export type ChannelRegistry = ReadonlyMap<ChannelProvider, ChannelAdapter>;

/**
 * Every adapter compiled into the platform.
 *
 * All three are registered, including the two that are not available. Registration is
 * what makes them testable and what makes `available` the single place shipping is
 * decided — an unregistered adapter would move that decision into an import statement.
 */
export function buildChannelRegistry(
  adapters: readonly ChannelAdapter[] = [
    new WhatsAppAdapter(),
    new SlackAdapter(),
    new TelegramAdapter(),
  ],
): ChannelRegistry {
  const map = new Map<ChannelProvider, ChannelAdapter>();
  for (const adapter of adapters) {
    if (map.has(adapter.descriptor.key)) {
      throw new Error(`Two channel adapters claim the key "${adapter.descriptor.key}"`);
    }
    map.set(adapter.descriptor.key, adapter);
  }
  return map;
}

export function resolveAllowedChannels(
  registry: ChannelRegistry,
  env: NodeJS.ProcessEnv = process.env,
): ChannelAdapter[] {
  const configured = (env.CHANNEL_ALLOWLIST ?? '')
    .split(',')
    .map((key) => key.trim())
    .filter(Boolean);

  if (configured.length === 0) return [];

  const malformed = configured.filter((key) => !isChannelProvider(key));
  if (malformed.length > 0) {
    throw new Error(
      `CHANNEL_ALLOWLIST names providers that are not in the catalogue: ${malformed.join(', ')}`,
    );
  }

  const resolved: ChannelAdapter[] = [];
  for (const key of configured) {
    const adapter = registry.get(key as ChannelProvider);
    if (!adapter) {
      throw new Error(`CHANNEL_ALLOWLIST names a provider with no compiled adapter: ${key}`);
    }
    if (!adapter.descriptor.available) {
      throw new Error(
        `CHANNEL_ALLOWLIST names "${key}", which is an adapter stub rather than a shipped ` +
          `provider. It is written and tested but not verified end to end against a real ` +
          `account, so enabling it would put an unproven signature check in front of the ` +
          `worker's queue.`,
      );
    }
    resolved.push(adapter);
  }
  return resolved;
}

/** Every provider and whether it ships, for the UI to render honestly. */
export function describeChannels(registry: ChannelRegistry) {
  return [...registry.values()].map((adapter) => ({
    key: adapter.descriptor.key,
    label: adapter.descriptor.label,
    available: adapter.descriptor.available,
    ...(adapter.descriptor.sessionWindowHours === undefined
      ? {}
      : { sessionWindowHours: adapter.descriptor.sessionWindowHours }),
  }));
}
