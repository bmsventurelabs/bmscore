export {
  CHANNEL_PROVIDERS,
  ADMISSION_POLICIES,
  isAdmissionPolicy,
  isChannelProvider,
  type AdmissionPolicy,
  type ChannelProvider,
} from './providers.js';

export {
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
} from './types.js';

export { REPLAY_TOLERANCE_SECONDS, hmacHex, safeEqual, withinReplayWindow } from './signature.js';

export { WhatsAppAdapter, WhatsAppSender, whatsappDescriptor } from './adapters/whatsapp.js';
export { SlackAdapter, slackDescriptor } from './adapters/slack.js';
export { TelegramAdapter, telegramDescriptor } from './adapters/telegram.js';

export {
  REPLY_TICKET_TTL_SECONDS,
  mintReplyTicket,
  verifyReplyTicket,
  type ReplyTarget,
  type ReplyTicketVerification,
} from './reply-ticket.js';

export {
  buildChannelRegistry,
  describeChannels,
  resolveAllowedChannels,
  type ChannelRegistry,
} from './registry.js';
