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
import { resolveDefaultWorkspace } from '../tenant-access.js';
import { requireUser } from '../plugins/auth.js';
import { startTemplateInstallation } from '../services/template-installation.js';

/**
 * Installing a template creates collections, an agent and a workflow — every one of
 * which is an admin action on its own route, so the bar here is the same.
 */
const TEMPLATE_ADMIN_ROLES: readonly Role[] = ['owner', 'admin'];

const TemplateParams = z.object({
  organisationId: z.string().min(1),
  templateKey: z.string().min(1),
});

interface OrgParams {
  organisationId: string;
}
interface TemplateRouteParams extends OrgParams {
  templateKey: string;
}

export const templateRoutes = (context: AppContext): FastifyPluginAsync =>
  async function routes(fastify) {
    const auth = { preHandler: fastify.requireAuth };
    const base = '/organisations/:organisationId/templates';

    /**
     * The catalog, annotated with what this organisation has already installed.
     *
     * Any member may look. Resolving the tenant first is what enforces membership; the
     * catalog itself is identical for everyone.
     */
    fastify.get<{ Params: OrgParams }>(base, auth, async (request) => {
      const user = requireUser(request);
      await context.tenantResolver.resolve(user.userId, request.params.organisationId);

      const installations = await context.controlPlane.templateInstallations.listForOrganisation(
        request.params.organisationId,
      );
      const byKey = new Map(installations.map((row) => [row.template_key, row]));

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
        // Installs into the default workspace until this route takes a workspace
        // segment of its own. Installing a template is the most powerful write in the
        // product, so it is the first thing that should become workspace-addressed.
        const { scope } = await resolveDefaultWorkspace(
          context,
          request,
          params.organisationId,
          TEMPLATE_ADMIN_ROLES,
        );

        // The conditional write is the idempotency boundary: a double-click, or two
        // operators at once, race here and exactly one proceeds. An already-installed
        // template is a conflict rather than a silent re-run, so nobody is surprised by
        // an install they did not ask for.
        const existing = await context.controlPlane.templateInstallations.get(
          params.organisationId,
          templateKey,
        );
        if (existing?.status === 'installed') {
          throw new ConflictError(`Template "${templateKey}" is already installed.`);
        }

        await context.controlPlane.templateInstallations.claim({
          organisationId: params.organisationId,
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
