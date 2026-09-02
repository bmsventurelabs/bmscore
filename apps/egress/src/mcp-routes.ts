/**
 * The MCP client — discovery and invocation, from the one process with a route out.
 *
 * ## Why this needs no special architecture any more
 *
 * The original difficulty with MCP was that a session is long-lived and the platform had
 * nothing that could hold one: every task was in an isolated subnet with no egress, and a
 * Lambda has no durable process to keep a session in. `apps/egress` is an ordinary
 * long-lived Fargate service with real network access, so the answer is now boring — an
 * HTTP client over Streamable HTTP, in a service that already exists.
 *
 * ## What egress does and does not decide
 *
 * It **discovers**: `initialize` then `tools/list`, returning the manifest as data.
 * It **invokes**: `tools/call`, after the caller has already checked the grant.
 *
 * It does **not** write the manifest anywhere. That is deliberate and it is the plan's
 * one firm rule about MCP storage: the manifest goes into the *tenant's* database, written
 * by the caller, because a corrupted row in a shared table would change what every other
 * tenant's model is offered. Egress has no database and must not acquire one (§2.28).
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { EgressContext } from './context.js';

const DiscoverSchema = z.object({
  url: z.string().url(),
  /** Optional bearer token for a server that requires one. */
  token: z.string().max(4096).optional(),
});

const CallSchema = DiscoverSchema.extend({
  tool: z.string().min(1).max(128),
  args: z.unknown().optional(),
});

/** Only the fields that are read. A server adding others must not break discovery. */
const ToolsListSchema = z.object({
  result: z
    .object({
      tools: z
        .array(
          z.object({
            name: z.string(),
            description: z.string().optional(),
            inputSchema: z.record(z.string(), z.unknown()).optional(),
          }),
        )
        .optional(),
    })
    .optional(),
  error: z.object({ message: z.string().optional() }).optional(),
});

const PROTOCOL_VERSION = '2025-06-18';

export function mcpRoutes(context: EgressContext) {
  return (fastify: FastifyInstance): Promise<void> => {
    /**
     * `initialize` then `tools/list`, returned as data for the caller to store.
     *
     * The two calls are not merged: a server that fails `initialize` has told us it will
     * not talk to us, and reporting that as "no tools" would look like an empty server
     * rather than a broken connection.
     */
    fastify.post('/mcp/discover', async (request, reply) => {
      const input = DiscoverSchema.parse(request.body);

      try {
        await rpc(input.url, input.token, 'initialize', {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'bmscore', version: '1' },
        });

        const listed = ToolsListSchema.parse(await rpc(input.url, input.token, 'tools/list', {}));

        if (listed.error) {
          return reply
            .status(502)
            .send({ error: { message: listed.error.message ?? 'Server refused tools/list' } });
        }

        return {
          tools: (listed.result?.tools ?? []).map((tool) => ({
            name: tool.name,
            description: tool.description ?? '',
            inputSchema: tool.inputSchema ?? {},
          })),
        };
      } catch (error) {
        context.logger.warn('mcp discovery failed', { error: (error as Error).message });
        return reply.status(502).send({
          error: { message: `Could not reach the MCP server: ${(error as Error).message}` },
        });
      }
    });

    /**
     * Invokes one tool.
     *
     * The grant was checked in the agent tier, against the schema hash recorded when the
     * tool was approved (`mcp-permissions.ts`). Egress does not re-check it and could not:
     * it has no tenant database and therefore no agent, no workspace and no grant table.
     * A second, weaker check here would look like authorisation and would eventually be
     * used as a reason to drop the real one.
     */
    fastify.post('/mcp/call', async (request, reply) => {
      const input = CallSchema.parse(request.body);

      try {
        const response = (await rpc(input.url, input.token, 'tools/call', {
          name: input.tool,
          arguments: input.args ?? {},
        })) as { result?: unknown; error?: { message?: string } };

        if (response.error) {
          return reply
            .status(400)
            .send({ error: { message: response.error.message ?? 'The tool returned an error' } });
        }
        return { result: response.result ?? null };
      } catch (error) {
        return reply.status(502).send({
          error: { message: `Could not reach the MCP server: ${(error as Error).message}` },
        });
      }
    });

    return Promise.resolve();
  };
}

let nextId = 1;

/**
 * One JSON-RPC call over Streamable HTTP.
 *
 * Streamable HTTP allows the server to answer either `application/json` or an SSE stream.
 * Both are accepted, and an SSE response is drained for its first `data:` frame — a server
 * that streams a single result is common and refusing it would rule out real servers for
 * no benefit.
 */
async function rpc(
  url: string,
  token: string | undefined,
  method: string,
  params: unknown,
): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, 30_000);

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': PROTOCOL_VERSION,
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, params }),
      signal: controller.signal,
    });

    if (!response.ok) {
      throw new Error(`${String(response.status)} ${(await response.text()).slice(0, 200)}`);
    }

    const text = await response.text();
    if (response.headers.get('content-type')?.includes('text/event-stream')) {
      const frame = text
        .split('\n')
        .find((line) => line.startsWith('data:'))
        ?.slice(5)
        .trim();
      if (!frame) throw new Error('SSE response carried no data frame');
      return JSON.parse(frame);
    }
    return JSON.parse(text);
  } finally {
    clearTimeout(timer);
  }
}
