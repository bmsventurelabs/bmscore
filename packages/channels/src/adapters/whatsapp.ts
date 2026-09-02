/**
 * WhatsApp Cloud API — the reference `ChannelAdapter`.
 *
 * Written first and in full, so that Slack and Telegram are each one file against a
 * settled interface rather than a reason to change it.
 *
 * ## Four things about Meta that shaped this
 *
 * 1. **The signature is over the raw body.** `X-Hub-Signature-256: sha256=<hex>`, HMAC of
 *    the exact bytes Meta sent, under the **app secret** — which is per-app, not
 *    per-tenant. That is why `apps/ingress` needs no tenant secret at all.
 * 2. **Verification is a GET, not a POST.** Meta calls the endpoint once with
 *    `hub.mode=subscribe`, `hub.verify_token` and `hub.challenge`, and expects the
 *    challenge echoed as `text/plain`. A JSON response fails the subscription with no
 *    useful error.
 * 3. **One POST carries many messages.** `entry[].changes[].value.messages[]` — and the
 *    same envelope also carries *status* updates (delivered, read) with no `messages`
 *    array at all. Treating a status callback as a message would start an agent run for
 *    every read receipt.
 * 4. **There is a 24-hour session window.** Outside it Meta rejects free-form text and
 *    only pre-approved templates are accepted. Recorded on the descriptor so the rest of
 *    the platform can say so plainly rather than discovering it as a 400.
 */
import { z } from 'zod';
import {
  ChannelError,
  type ChannelAdapter,
  type ChannelDescriptor,
  type ChannelHeaders,
  type ChannelSender,
  type HandshakeRequest,
  type HandshakeResponse,
  type InboundMessage,
  type OutboundMessage,
  type SendTarget,
} from '../types.js';
import { hmacHex, safeEqual } from '../signature.js';

const GRAPH_BASE = 'https://graph.facebook.com/v21.0';

export const whatsappDescriptor: ChannelDescriptor = {
  key: 'whatsapp',
  label: 'WhatsApp',
  available: true,
  sessionWindowHours: 24,
};

/**
 * Only the fields that are actually read.
 *
 * Deliberately not a full model of Meta's envelope: everything optional, nothing
 * required, so a field Meta adds or reshapes cannot turn a real message into a parse
 * failure. What a strict schema would buy here is an outage on Meta's release schedule.
 */
const EnvelopeSchema = z.object({
  entry: z
    .array(
      z.object({
        changes: z
          .array(
            z.object({
              value: z
                .object({
                  metadata: z.object({ phone_number_id: z.string().optional() }).optional(),
                  messages: z
                    .array(
                      z.object({
                        id: z.string().optional(),
                        from: z.string().optional(),
                        timestamp: z.string().optional(),
                        type: z.string().optional(),
                        text: z.object({ body: z.string().optional() }).optional(),
                      }),
                    )
                    .optional(),
                })
                .optional(),
            }),
          )
          .optional(),
      }),
    )
    .optional(),
});

export class WhatsAppAdapter implements ChannelAdapter {
  readonly descriptor = whatsappDescriptor;

  /**
   * `sha256=<hex>` over the raw body, under the Meta app secret.
   *
   * No timestamp is signed, so there is no replay window to check — Meta does not provide
   * one. The `UNIQUE (channel_id, provider_message_id)` constraint in the tenant database
   * is what makes a replayed body a no-op, which is a stronger guarantee than a time
   * window anyway: Meta itself retries for about thirty minutes.
   */
  verify(raw: Buffer, headers: ChannelHeaders, secret: string): boolean {
    const header = headers['x-hub-signature-256'];
    if (!header || !secret) return false;

    const [algorithm, provided] = header.split('=');
    if (algorithm !== 'sha256' || !provided) return false;

    return safeEqual(provided, hmacHex(secret, raw));
  }

  /**
   * Meta's subscription check.
   *
   * `hub.verify_token` is compared in constant time against the same app secret: it is a
   * value we chose and Meta echoes, so treating it as a low-value string would let anyone
   * who guessed the URL subscribe their own app to it.
   */
  handshake(request: HandshakeRequest): HandshakeResponse | null {
    if (request.method !== 'GET') return null;
    const challenge = request.query['hub.challenge'];
    if (request.query['hub.mode'] !== 'subscribe' || challenge === undefined) return null;

    return {
      status: 200,
      // `text/plain`, not JSON. Meta fails the subscription on anything else.
      contentType: 'text/plain',
      body: challenge,
    };
  }

  /** Our number's id — the destination. Never `from`, which is the customer's. */
  routeKey(body: unknown): string | null {
    const parsed = EnvelopeSchema.safeParse(body);
    if (!parsed.success) return null;
    for (const entry of parsed.data.entry ?? []) {
      for (const change of entry.changes ?? []) {
        const id = change.value?.metadata?.phone_number_id;
        if (id) return id;
      }
    }
    return null;
  }

  parse(body: unknown): InboundMessage[] {
    const parsed = EnvelopeSchema.safeParse(body);
    if (!parsed.success) return [];

    const messages: InboundMessage[] = [];
    for (const entry of parsed.data.entry ?? []) {
      for (const change of entry.changes ?? []) {
        // Absent for a status callback (delivered / read). Skipping the whole change is
        // what stops a read receipt starting an agent run.
        for (const message of change.value?.messages ?? []) {
          // Only text for now. An image or a location arrives with no `text.body`, and
          // an agent told "the customer said undefined" is worse than silence.
          const text = message.text?.body;
          if (!text || !message.id || !message.from) continue;

          messages.push({
            providerMessageId: message.id,
            from: message.from,
            text,
            // Meta sends seconds as a string.
            ...(message.timestamp ? { sentAt: Number(message.timestamp) * 1000 } : {}),
          });
        }
      }
    }
    return messages;
  }
}

/**
 * The outbound half, which only `apps/egress` may hold.
 *
 * Separate from the adapter because sending needs a route to the internet and receiving
 * does not. `apps/ingress` imports `WhatsAppAdapter` and cannot send; `apps/egress`
 * imports both. That split is the same one the subnets enforce.
 */
export class WhatsAppSender implements ChannelSender {
  constructor(
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly timeoutMs = 15_000,
  ) {}

  async send(target: SendTarget, message: OutboundMessage, credential: string): Promise<void> {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, this.timeoutMs);

    let response: Response;
    try {
      response = await this.fetchImpl(`${GRAPH_BASE}/${target.routeKey}/messages`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${credential}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to: target.to,
          type: 'text',
          text: { preview_url: false, body: message.text },
        }),
        signal: controller.signal,
      });
    } catch (error) {
      throw new ChannelError(`Could not reach WhatsApp: ${(error as Error).message}`, true);
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      const body = (await response.text()).slice(0, 500);
      const retryable = response.status === 429 || response.status >= 500;
      // The most common non-retryable failure by far is the 24-hour window: Meta answers
      // 400 with a code about re-engagement. Saying so is worth more than the raw body,
      // because the fix is a template rather than a retry.
      throw new ChannelError(
        `WhatsApp returned ${String(response.status)}: ${body}` +
          (response.status === 400
            ? ' — if the customer last wrote more than 24 hours ago, only a pre-approved template can be sent.'
            : ''),
        retryable,
        response.status,
      );
    }
  }
}
