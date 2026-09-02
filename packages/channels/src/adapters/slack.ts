/**
 * Slack — written, tested, and **not shipped**.
 *
 * `available: false` on the descriptor, and the UI says so in words rather than greying
 * out a control. `agent-config.tsx` already argues the case for that: "a stub that lies
 * about its own state is worse than an absent menu item."
 *
 * It exists now because the point of `ChannelAdapter` was that a second provider is one
 * file. An interface that has only ever had one implementation is a guess; this is the
 * evidence. The three places Slack genuinely differs from WhatsApp are exactly the three
 * the interface has methods for.
 *
 * ## The three-second deadline is why the architecture is what it is
 *
 * Slack disables an endpoint that repeatedly fails to acknowledge within three seconds.
 * An agent turn takes seconds. So `apps/ingress` verifies, enqueues and returns 200, and
 * the worker does the work — which is not a Slack accommodation bolted on later but the
 * reason the queue is in the path at all.
 */
import { z } from 'zod';
import type {
  ChannelAdapter,
  ChannelDescriptor,
  ChannelHeaders,
  HandshakeRequest,
  HandshakeResponse,
  InboundMessage,
} from '../types.js';
import { hmacHex, safeEqual, withinReplayWindow } from '../signature.js';

export const slackDescriptor: ChannelDescriptor = {
  key: 'slack',
  label: 'Slack',
  available: false,
};

const EnvelopeSchema = z.object({
  type: z.string().optional(),
  challenge: z.string().optional(),
  team_id: z.string().optional(),
  api_app_id: z.string().optional(),
  event: z
    .object({
      type: z.string().optional(),
      subtype: z.string().optional(),
      bot_id: z.string().optional(),
      client_msg_id: z.string().optional(),
      ts: z.string().optional(),
      thread_ts: z.string().optional(),
      user: z.string().optional(),
      text: z.string().optional(),
    })
    .optional(),
});

export class SlackAdapter implements ChannelAdapter {
  readonly descriptor = slackDescriptor;

  /**
   * `v0=<hex>` over `v0:{timestamp}:{raw body}`, under the signing secret.
   *
   * Unlike Meta, Slack signs a timestamp — so the replay window is a real check here
   * rather than a formality, and it is the reason `withinReplayWindow` exists in shared
   * code instead of inside this file.
   */
  verify(raw: Buffer, headers: ChannelHeaders, secret: string): boolean {
    const provided = headers['x-slack-signature'];
    const timestamp = headers['x-slack-request-timestamp'];
    if (!provided || !timestamp || !secret) return false;
    if (!withinReplayWindow(Number(timestamp))) return false;

    const expected = `v0=${hmacHex(secret, `v0:${timestamp}:${raw.toString('utf8')}`)}`;
    return safeEqual(provided, expected);
  }

  /** Slack verifies over POST with a JSON body, where Meta uses a GET query string. */
  handshake(request: HandshakeRequest): HandshakeResponse | null {
    if (request.method !== 'POST') return null;
    const parsed = EnvelopeSchema.safeParse(request.body);
    if (!parsed.success) return null;
    if (parsed.data.type !== 'url_verification' || !parsed.data.challenge) return null;

    return {
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ challenge: parsed.data.challenge }),
    };
  }

  /**
   * The workspace plus the app, because one Slack app can be installed in many workspaces
   * and one workspace can hold several of our apps. Neither half identifies us alone.
   */
  routeKey(body: unknown): string | null {
    const parsed = EnvelopeSchema.safeParse(body);
    if (!parsed.success) return null;
    const { team_id: team, api_app_id: app } = parsed.data;
    return team && app ? `${team}:${app}` : null;
  }

  parse(body: unknown): InboundMessage[] {
    const parsed = EnvelopeSchema.safeParse(body);
    if (!parsed.success) return [];
    const event = parsed.data.event;
    if (!event || event.type !== 'message') return [];

    // A message we sent, coming back as an event. Without this the agent answers itself,
    // and each answer is another event — Slack's version of a mail loop.
    if (event.bot_id) return [];
    // Edits, deletions and joins all arrive as `message` with a subtype.
    if (event.subtype) return [];
    if (!event.text || !event.user || !event.ts) return [];

    return [
      {
        // `client_msg_id` is absent on some message types; `ts` is unique per channel and
        // is what Slack itself uses to address a message.
        providerMessageId: event.client_msg_id ?? event.ts,
        from: event.user,
        text: event.text,
        ...(event.thread_ts ? { providerThreadId: event.thread_ts } : {}),
        sentAt: Math.round(Number(event.ts) * 1000),
      },
    ];
  }
}
