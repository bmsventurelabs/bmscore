/**
 * Agent routes — the Agent Builder's backend and the Test endpoint (plan.md §26, §45).
 *
 * Two role tiers, matching the split already established for collections. Defining an
 * agent and granting it access to data is an administrative act, so it takes
 * `AGENT_ADMIN_ROLES`; talking to a published agent is ordinary work any member may do.
 * That asymmetry is the point of §28's permission model — a member can use an agent's
 * granted reach but cannot widen it.
 *
 * `POST /messages` is the codebase's first `text/event-stream` response. See
 * `streamAgentReply` for why it is written against `reply.raw` rather than returned as
 * a value.
 */
import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import type { Role } from '@bmscore/control-plane';
import {
  CreateAgentSchema,
  CreateThreadSchema,
  SendMessageSchema,
  SetConnectorPermissionsSchema,
  SetPermissionsSchema,
  SetWorkflowPermissionsSchema,
  UpdateAgentSchema,
  type AgentStreamEvent,
} from '@bmscore/agents';
import { describeDescriptors, CONNECTOR_DESCRIPTORS } from '@bmscore/connectors';
import { isAppError } from '@bmscore/shared';
import type { AppContext } from '../context.js';
import { resolveWorkspace } from '../tenant-access.js';
import { requireUser } from '../plugins/auth.js';

/**
 * plan.md line 725 reserves schema changes for authorised humans; an agent's collection
 * grants are the same kind of decision — they determine what the agent can reach — so
 * they carry the same bar as `SCHEMA_ROLES`.
 */
const AGENT_ADMIN_ROLES: readonly Role[] = ['owner', 'admin'];

interface OrgParams {
  organisationId: string;
  workspaceKey: string;
}
interface AgentParams extends OrgParams {
  agentKey: string;
}
interface ThreadParams extends AgentParams {
  threadId: string;
}

export const agentRoutes = (context: AppContext): FastifyPluginAsync =>
  async function routes(fastify) {
    const auth = { preHandler: fastify.requireAuth };
    const base = '/organisations/:organisationId/workspaces/:workspaceKey/agents';

    // -----------------------------------------------------------------------
    // Catalogue
    // -----------------------------------------------------------------------

    /**
     * The model picker's options. Behind tenant resolution rather than public: the
     * allowlist is deployment configuration, and there is no reason to expose it to
     * someone who is not in an organisation.
     */
    fastify.get<{ Params: OrgParams }>(`${base}/models`, auth, async (request) => {
      await resolveWorkspace(
        context,
        request,
        request.params.organisationId,
        request.params.workspaceKey,
      );
      return { models: context.models.listModels() };
    });

    // -----------------------------------------------------------------------
    // Definitions
    // -----------------------------------------------------------------------

    fastify.get<{ Params: OrgParams }>(base, auth, async (request) => {
      const { scope } = await resolveWorkspace(
        context,
        request,
        request.params.organisationId,
        request.params.workspaceKey,
      );
      return { agents: await context.agents.listAgents(scope) };
    });

    fastify.post<{ Params: OrgParams }>(base, auth, async (request, reply) => {
      const { scope, mutation } = await resolveWorkspace(
        context,
        request,
        request.params.organisationId,
        request.params.workspaceKey,
        AGENT_ADMIN_ROLES,
      );
      const input = CreateAgentSchema.parse(request.body);
      const agent = await context.agents.createAgent(scope, input, mutation);
      return reply.status(201).send({ agent });
    });

    fastify.get<{ Params: AgentParams }>(`${base}/:agentKey`, auth, async (request) => {
      const { scope } = await resolveWorkspace(
        context,
        request,
        request.params.organisationId,
        request.params.workspaceKey,
      );
      return { agent: await context.agents.getAgent(scope, request.params.agentKey) };
    });

    fastify.patch<{ Params: AgentParams }>(`${base}/:agentKey`, auth, async (request) => {
      const { scope, mutation } = await resolveWorkspace(
        context,
        request,
        request.params.organisationId,
        request.params.workspaceKey,
        AGENT_ADMIN_ROLES,
      );
      const input = UpdateAgentSchema.parse(request.body);
      return {
        agent: await context.agents.updateAgent(scope, request.params.agentKey, input, mutation),
      };
    });

    fastify.post<{ Params: AgentParams }>(`${base}/:agentKey/publish`, auth, async (request) => {
      const { scope, mutation } = await resolveWorkspace(
        context,
        request,
        request.params.organisationId,
        request.params.workspaceKey,
        AGENT_ADMIN_ROLES,
      );
      return {
        agent: await context.agents.publishAgent(scope, request.params.agentKey, mutation),
      };
    });

    fastify.post<{ Params: AgentParams }>(`${base}/:agentKey/archive`, auth, async (request) => {
      const { scope, mutation } = await resolveWorkspace(
        context,
        request,
        request.params.organisationId,
        request.params.workspaceKey,
        AGENT_ADMIN_ROLES,
      );
      return {
        agent: await context.agents.archiveAgent(scope, request.params.agentKey, mutation),
      };
    });

    fastify.put<{ Params: AgentParams }>(`${base}/:agentKey/permissions`, auth, async (request) => {
      // Grants are resolved against what the workspace can reach, so this needs a scope.
      const { scope, mutation } = await resolveWorkspace(
        context,
        request,
        request.params.organisationId,
        request.params.workspaceKey,
        AGENT_ADMIN_ROLES,
      );
      const input = SetPermissionsSchema.parse(request.body);
      const permissions = await context.agents.setPermissions(
        scope,
        request.params.agentKey,
        input,
        mutation,
      );
      return { permissions };
    });

    /**
     * The workflow permission axis, which had no route until Stage 14.
     *
     * `setWorkflowPermissions` has existed since Phase 4 with a writer, a reader and an
     * exported schema, and the only caller able to reach it was `TemplateInstaller`. So
     * an agent could be granted the right to start a workflow — which can write anywhere
     * that workflow reaches — by installing a template, and no administrator could then
     * see the grant or revoke it. A complete backend that is half exposed is worse than
     * an absent feature, because it looks like nothing is there.
     */
    fastify.put<{ Params: AgentParams }>(
      `${base}/:agentKey/workflow-permissions`,
      auth,
      async (request) => {
        const { scope, mutation } = await resolveWorkspace(
          context,
          request,
          request.params.organisationId,
          request.params.workspaceKey,
          AGENT_ADMIN_ROLES,
        );
        const input = SetWorkflowPermissionsSchema.parse(request.body);
        const workflows = await context.agents.setWorkflowPermissions(
          scope,
          request.params.agentKey,
          input,
          mutation,
        );
        return { workflows };
      },
    );

    /**
     * The connector permission axis (§2.28).
     *
     * Same bar as the other two: reaching a customer's accounting system is at least as
     * consequential as reading a collection, and Stage 15 puts a stranger on WhatsApp in
     * front of the same agent.
     */
    fastify.put<{ Params: AgentParams }>(
      `${base}/:agentKey/connector-permissions`,
      auth,
      async (request) => {
        const { scope, mutation } = await resolveWorkspace(
          context,
          request,
          request.params.organisationId,
          request.params.workspaceKey,
          AGENT_ADMIN_ROLES,
        );
        const input = SetConnectorPermissionsSchema.parse(request.body);
        const connectors = await context.agents.setConnectorPermissions(
          scope,
          request.params.agentKey,
          input,
          mutation,
        );
        return { connectors };
      },
    );

    /**
     * What the permission grid renders against: every connector operation the platform
     * knows about, with its label, its action and the description the model is given.
     *
     * The compiled catalogue rather than a call to `apps/egress`. The grid must render
     * when egress is unreachable, and — more to the point — the descriptors are the same
     * data on both sides, so a round trip would buy a chance of disagreement and nothing
     * else. Adapters, which hold client secrets, are never imported here; only
     * descriptors are (`packages/connectors/src/descriptors.ts`).
     */
    fastify.get<{ Params: OrgParams }>(`${base}/connector-catalogue`, auth, async (request) => {
      await resolveWorkspace(
        context,
        request,
        request.params.organisationId,
        request.params.workspaceKey,
        AGENT_ADMIN_ROLES,
      );
      return { connectors: describeDescriptors(CONNECTOR_DESCRIPTORS) };
    });

    // -----------------------------------------------------------------------
    // Threads
    // -----------------------------------------------------------------------

    fastify.get<{ Params: AgentParams }>(`${base}/:agentKey/threads`, auth, async (request) => {
      const { scope } = await resolveWorkspace(
        context,
        request,
        request.params.organisationId,
        request.params.workspaceKey,
      );
      const user = requireUser(request);
      return {
        threads: await context.threads.listThreads(scope, request.params.agentKey, user.userId),
      };
    });

    fastify.post<{ Params: AgentParams }>(
      `${base}/:agentKey/threads`,
      auth,
      async (request, reply) => {
        const { scope } = await resolveWorkspace(
          context,
          request,
          request.params.organisationId,
          request.params.workspaceKey,
        );
        const user = requireUser(request);
        const input = CreateThreadSchema.parse(request.body ?? {});
        const thread = await context.threads.createThread(
          scope,
          request.params.agentKey,
          user.userId,
          input,
        );
        return reply.status(201).send({ thread });
      },
    );

    // -----------------------------------------------------------------------
    // Streaming
    // -----------------------------------------------------------------------

    fastify.post<{ Params: ThreadParams }>(
      `${base}/:agentKey/threads/:threadId/messages`,
      auth,
      async (request, reply) => {
        const { scope, actor } = await resolveWorkspace(
          context,
          request,
          request.params.organisationId,
          request.params.workspaceKey,
        );
        const user = requireUser(request);
        const { message } = SendMessageSchema.parse(request.body);

        // Ownership is checked before a single byte is written. Once the stream opens
        // the status code is committed to 200, so every refusal has to happen here.
        await context.threads.requireOwnedThread(
          scope,
          request.params.agentKey,
          request.params.threadId,
          user.userId,
        );
        await context.threads.touchThread(scope, request.params.threadId, message);
        const events = context.agentFactory.stream(
          {
            scope,
            agentKey: request.params.agentKey,
            threadId: request.params.threadId,
            actor,
            requestId: String(request.id),
          },
          message,
        );

        return streamAgentReply(reply, events, (error) => {
          request.log.error({ err: error }, 'agent stream failed');
        });
      },
    );
  };

/**
 * Writes an async event stream to the response as SSE.
 *
 * Written against `reply.raw` rather than returning a stream because SSE needs the
 * headers flushed *before* the first event — the browser's `EventSource`/fetch reader
 * only starts delivering once it sees them, and a buffered response would make a
 * streaming agent look like a slow one.
 *
 * `X-Accel-Buffering: no` is there for the proxies in front of this (CloudFront, ALB):
 * without it an intermediary is free to buffer the whole body and defeat the point.
 *
 * Errors are emitted as a final `error` event rather than thrown, because the status
 * line is long gone by the time anything can fail. The generator's own error path
 * already yields one; this catch covers a failure in the transport itself.
 */
async function streamAgentReply(
  reply: FastifyReply,
  events: AsyncGenerator<AgentStreamEvent, void, undefined>,
  onError: (error: unknown) => void,
): Promise<void> {
  reply.raw.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });

  // A client that navigates away should stop the model, not leave it generating into a
  // socket nobody is reading.
  let clientGone = false;
  reply.raw.on('close', () => {
    clientGone = true;
  });

  try {
    for await (const event of events) {
      if (clientGone) break;
      reply.raw.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    }
  } catch (error) {
    onError(error);
    if (!clientGone) {
      const payload = {
        type: 'error',
        message: isAppError(error) ? error.message : 'The agent run failed unexpectedly.',
        code: isAppError(error) ? error.code : 'agent_stream_failed',
      };
      reply.raw.write(`event: error\ndata: ${JSON.stringify(payload)}\n\n`);
    }
  } finally {
    if (!clientGone) reply.raw.end();
  }
}
