/**
 * Starter templates (plan.md §39-§42).
 *
 * Browse what the platform offers, and install one into an already-provisioned tenant.
 * Installation is not part of organisation creation: a tenant starts empty and an
 * owner chooses, later and repeatedly, what to add.
 *
 * Both routes are per organisation, so install state is always read through the same
 * membership check as everything else — a member of organisation B learns nothing about
 * organisation A's templates.
 */
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import type { Role } from '@bmscore/control-plane';
import { isTemplateKey, listTemplates, type TemplateKey } from '@bmscore/templates';
import { BadRequestError, ConflictError } from '@bmscore/shared';
import type { AppContext } from '../context.js';
import { resolveWorkspace } from '../tenant-access.js';
import { requireUser } from '../plugins/auth.js';
import { startTemplateInstallation } from '../services/template-installation.js';

/**
 * Installing a template creates collections, an agent and a workflow — every one of
 * which is an admin action on its own route, so the bar here is the same.
 */
const TEMPLATE_ADMIN_ROLES: readonly Role[] = ['owner', 'admin'];

const TemplateParams = z.object({
  organisationId: z.string().min(1),
  workspaceKey: z.string().min(1),
  templateKey: z.string().min(1),
});

interface TemplateListParams {
  organisationId: string;
  workspaceKey: string;
}
interface TemplateRouteParams extends TemplateListParams {
  templateKey: string;
}

export const templateRoutes = (context: AppContext): FastifyPluginAsync =>
  async function routes(fastify) {
    const auth = { preHandler: fastify.requireAuth };
    const base = '/organisations/:organisationId/workspaces/:workspaceKey/templates';

    /**
     * The catalog, annotated with what *this workspace* has already installed.
     *
     * The catalog itself is identical for everyone; the install state is not, which is
     * why this is workspace-scoped. Resolving the workspace is what enforces access —
     * any member of it may look.
     *
     * The listing is still one Query on the organisation partition, then filtered: rows
     * for every workspace come back together, and a tenant has a handful of workspaces
     * and three templates.
     */
    fastify.get<{ Params: TemplateListParams }>(base, auth, async (request) => {
      const { scope } = await resolveWorkspace(
        context,
        request,
        request.params.organisationId,
        request.params.workspaceKey,
      );

      const installations = await context.controlPlane.templateInstallations.listForOrganisation(
        request.params.organisationId,
      );
      const byKey = new Map(
        installations
          .filter((row) => row.workspace_key === scope.workspaceKey)
          .map((row) => [row.template_key, row]),
      );

      return {
        templates: listTemplates().map((template) => {
          const installed = byKey.get(template.key);
          return {
            ...template,
            status: installed?.status ?? null,
            installed_at: installed?.status === 'installed' ? installed.updated_at : null,
            error: installed?.error ?? null,
          };
        }),
      };
    });

    /**
     * Installs a template.
     *
     * Returns 202: on AWS the work continues in a Step Functions execution after this
     * response, and the UI polls the catalog for the terminal status. Locally the
     * install has already finished by the time this returns, but the status the client
     * reads is the same either way.
     */
    fastify.post<{ Params: TemplateRouteParams }>(
      `${base}/:templateKey/install`,
      auth,
      async (request, reply) => {
        const params = TemplateParams.parse(request.params);
        const user = requireUser(request);

        if (!isTemplateKey(params.templateKey)) {
          throw new BadRequestError(`No such template: "${params.templateKey}"`);
        }
        const templateKey: TemplateKey = params.templateKey;

        // Requires an *active* tenant — the default `allowStatuses` — because the
        // installer connects to the tenant database directly.
        const { scope } = await resolveWorkspace(
          context,
          request,
          params.organisationId,
          params.workspaceKey,
          TEMPLATE_ADMIN_ROLES,
        );

        // The conditional write is the idempotency boundary: a double-click, or two
        // operators at once, race here and exactly one proceeds. An already-installed
        // template is a conflict rather than a silent re-run, so nobody is surprised by
        // an install they did not ask for.
        const existing = await context.controlPlane.templateInstallations.get(
          params.organisationId,
          scope.workspaceKey,
          templateKey,
        );
        if (existing?.status === 'installed') {
          throw new ConflictError(
            `Template "${templateKey}" is already installed in this workspace.`,
          );
        }

        await context.controlPlane.templateInstallations.claim({
          organisationId: params.organisationId,
          workspaceKey: scope.workspaceKey,
          templateKey,
          requestedBy: user.userId,
        });

        const result = await startTemplateInstallation(context, {
          organisationId: params.organisationId,
          tenantId: scope.runtime.tenantId,
          templateKey,
          runtime: scope.runtime,
          scope,
          requestedBy: user.userId,
        });

        const installation = await context.controlPlane.templateInstallations.get(
          params.organisationId,
          scope.workspaceKey,
          templateKey,
        );

        return reply.status(202).send({
          template_key: templateKey,
          status: installation?.status ?? 'installing',
          mode: result.mode,
        });
      },
    );
  };
