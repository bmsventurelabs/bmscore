/**
 * The delivery webhook — bounces and complaints.
 *
 * Reached through a Lambda Function URL rather than a route on the API, and that is the
 * whole reason this file exists separately:
 *
 *   - **The API is inside the VPC and holds tenant credentials.** Adding a public,
 *     unauthenticated route to it to receive a third party's POSTs widens the surface of
 *     the one service that can reach every tenant database.
 *   - **The write belongs here.** The send log is granted to this Lambda and deliberately
 *     to nothing else (see `UNGRANTED_CONTROL_PLANE_TABLES`). Routing bounces through
 *     the API would mean granting it that table for one handler.
 *   - Email stays one deployable, which is what `decisions.md` §2 traded for keeping
 *     `natGateways: 0`.
 *
 * ## Everything answers 200
 *
 * Except a genuinely failed signature. A provider that receives a 4xx or 5xx retries with
 * backoff and eventually disables the endpoint — so returning an error for "an event type
 * we ignore" or "a message we have no record of" would eventually turn a normal
 * condition into a dead webhook. The response says "received", not "acted on".
 *
 * An invalid signature is the exception, and answers 401: that is not a delivery problem
 * to be retried, it is somebody who should not be here.
 */
import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from 'aws-lambda';
import { parseDeliveryEvent, verifyWebhookSignature } from '@bmscore/notifications';
import { getContext } from './context.js';

function reply(statusCode: number, body: string): APIGatewayProxyResultV2 {
  return { statusCode, headers: { 'content-type': 'application/json' }, body };
}

export async function handler(
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyResultV2> {
  const context = await getContext();

  if (!context.webhookSecret) {
    // No secret means nothing can be verified, and an endpoint that accepts unverified
    // status changes is worse than one that is switched off. Refuse rather than trust.
    context.logger.error('delivery webhook called but no secret is configured');
    return reply(503, JSON.stringify({ error: 'webhook is not configured' }));
  }

  // The signature covers the exact bytes sent. Re-serialising a parsed body changes them,
  // so the raw string is what gets verified — and base64 has to be undone first.
  const rawBody = event.isBase64Encoded
    ? Buffer.from(event.body ?? '', 'base64').toString('utf8')
    : (event.body ?? '');

  const verification = verifyWebhookSignature(
    context.webhookSecret,
    {
      id: event.headers['svix-id'],
      timestamp: event.headers['svix-timestamp'],
      signature: event.headers['svix-signature'],
    },
    rawBody,
  );

  if (!verification.ok) {
    context.logger.warn('rejected an unverified delivery webhook', {
      reason: verification.reason,
    });
    return reply(401, JSON.stringify({ error: 'invalid signature' }));
  }

  const delivery = parseDeliveryEvent(rawBody);
  if (!delivery) {
    // `email.delivered`, `email.opened`, `email.clicked` — all real events, none of them
    // something the send log records. See `parseDeliveryEvent` for why open tracking is
    // absent by decision rather than by omission.
    return reply(200, JSON.stringify({ status: 'ignored' }));
  }

  const updated = await context.log.markDelivery(
    delivery.providerMessageId,
    delivery.status,
    delivery.reason,
    new Date().toISOString(),
  );

  if (!updated) {
    // A replay, or another stage sharing the provider account. Recorded, not acted on.
    return reply(200, JSON.stringify({ status: 'unknown_message' }));
  }

  context.logger.info('recorded a delivery event', {
    message_id: updated.message_id,
    status: delivery.status,
    template_key: updated.template_key,
  });

  return reply(200, JSON.stringify({ status: 'recorded' }));
}
