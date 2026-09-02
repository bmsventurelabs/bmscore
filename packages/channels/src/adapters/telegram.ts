/**
 * Telegram — written, tested, and **not shipped** (`available: false`).
 *
 * The simplest of the three, and useful precisely because it is: it shows the interface
 * does not force a provider to pretend to have machinery it lacks. Telegram has no
 * signature over the body and no endpoint-verification exchange, so `verify` is a
 * constant-time token comparison and `handshake` returns `null`. Neither method needed a
 * "not applicable" escape hatch.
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
import { safeEqual } from '../signature.js';

export const telegramDescriptor: ChannelDescriptor = {
  key: 'telegram',
  label: 'Telegram',
  available: false,
};

const UpdateSchema = z.object({
  update_id: z.number().optional(),
  message: z
    .object({
      message_id: z.number().optional(),
      date: z.number().optional(),
      text: z.string().optional(),
      from: z.object({ id: z.number().optional(), is_bot: z.boolean().optional() }).optional(),
      chat: z.object({ id: z.number().optional() }).optional(),
    })
    .optional(),
});

export class TelegramAdapter implements ChannelAdapter {
  readonly descriptor = telegramDescriptor;

  /**
   * Telegram signs nothing. It echoes a secret token we chose when the webhook was
   * registered, so the check is equality — in constant time, because a plain `===` on a
   * secret is exactly the comparison a timing attack recovers byte by byte.
   */
  verify(_raw: Buffer, headers: ChannelHeaders, secret: string): boolean {
    const provided = headers['x-telegram-bot-api-secret-token'];
    if (!provided || !secret) return false;
    return safeEqual(provided, secret);
  }

  /** None. Telegram accepts `setWebhook` immediately, with no challenge exchange. */
  handshake(_request: HandshakeRequest): HandshakeResponse | null {
    return null;
  }

  /**
   * The chat, which is the closest thing Telegram has to "our address".
   *
   * A bot's own id is not in the update payload, so the chat id is what the endpoint row
   * is keyed on. Still the destination rather than the sender: `message.from.id` is the
   * person, and keying on it is the mistake the interface header warns about.
   */
  routeKey(body: unknown): string | null {
    const parsed = UpdateSchema.safeParse(body);
    if (!parsed.success) return null;
    const chatId = parsed.data.message?.chat?.id;
    return chatId === undefined ? null : String(chatId);
  }

  parse(body: unknown): InboundMessage[] {
    const parsed = UpdateSchema.safeParse(body);
    if (!parsed.success) return [];
    const message = parsed.data.message;
    if (!message?.text || message.message_id === undefined) return [];
    // Another bot in a group chat, including our own messages echoed back.
    if (message.from?.is_bot) return [];

    const from = message.from?.id;
    if (from === undefined) return [];

    return [
      {
        providerMessageId: String(message.message_id),
        from: String(from),
        text: message.text,
        ...(message.date ? { sentAt: message.date * 1000 } : {}),
      },
    ];
  }
}
