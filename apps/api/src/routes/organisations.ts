/**
 * Organisation routes — the create-and-provision path from plan.md §9 and the
 * status polling the web app uses while a tenant comes up.
 */
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import {
  canAdministerOrganisation,
  createOrganisationWithTenant,
  PlanKeySchema,
  SUBSCRIPTION_PLANS,
  type TenantStatus,
} from '@bmscore/control-plane';
import { ForbiddenError, NotFoundError } from '@bmscore/shared';
import type { AppContext } from '../context.js';
import { requireUser } from '../plugins/auth.js';
import { startTenantProvisioning } from '../services/provisioning.js';

const CreateOrganisationBody = z.object({
  name: z.string().trim().min(1).max(200),
  /**
   * Which subscription plan, and therefore whether this organisation gets an Aurora
   * cluster to itself or a database on the shared one. Optional, and omitting it yields
   * a dedicated tenant exactly as before plans existed — see `DEFAULT_PLAN_KEY`.
   */
  planKey: PlanKeySchema.optional(),
  /**
   * Aurora capacity for this organisation's cluster (plan.md §10). Fully wired since
   * Phase 1 — through `ProvisioningInput` to the engine-version Lambda's
   * `ServerlessV2ScalingConfiguration`.
   *
   * Now an override of whatever the plan already implies, rather than the primary knob.
   * It only changes anything for a dedicated plan: a shared tenant sizes nothing,
   * because the shared cluster's capacity belongs to the cluster.
   */
  capacityPolicy: z.enum(['economy', 'standard', 'enterprise']).optional(),
});

const RenameOrganisationBody = z.object({ name: z.string().trim().min(1).max(200) }).strict();

/**
 * Polling and creation legitimately observe a tenant with no usable data plane yet.
 *
 * Exported for the identity routes, which are control-plane reads for the same reason:
 * naming a colleague has nothing to do with whether the tenant's database is up.
 */
export const OBSERVABLE_STATUSES: readonly TenantStatus[] = [
  'provisioning',
  'active',
  'suspended',
  'failed',
];

export const organisationRoutes = (context: AppContext): FastifyPluginAsync =>
  async function routes(fastify) {
    /**
     * The plan catalog, for the organisation-creation picker.
     *
     * Authenticated but not tenant-scoped — the plans are the same for everyone, and a
     * signed-in user choosing where to put a new organisation needs them before that
     * organisation exists. Prices are absent because there are none yet; this describes
     * placement, not billing.
     */
    fastify.get('/plans', { preHandler: fastify.requireAuth }, async () => ({
      plans: Object.values(SUBSCRIPTION_PLANS).map((plan) => ({
        key: plan.key,
        name: plan.name,
        infra_mode: plan.infraMode,
        is_trial: plan.isTrial,
        ...(plan.trialDays === undefined ? {} : { trial_days: plan.trialDays }),
      })),
    }));

    fastify.post('/organisations', { preHandler: fastify.requireAuth }, async (request, reply) => {
      const user = requireUser(request);
      const body = CreateOrganisationBody.parse(request.body);

      const result = await createOrganisationWithTenant(context.controlPlane, {
        name: body.name,
        userId: user.userId,
        email: user.email,
        stage: context.stage,
        awsRegion: context.region,
        ...(body.planKey ? { planKey: body.planKey } : {}),
        ...(body.capacityPolicy ? { capacityPolicy: body.capacityPolicy } : {}),
      });

      request.log.info(
        {
          organisation_id: result.organisation.organisation_id,
          tenant_id: result.tenant.tenant_id,
        },
        'organisation created, starting provisioning',
      );

      await startTenantProvisioning(context, result);

      return reply.status(202).send({
        organisation: toOrganisationView(
          result.organisation.organisation_id,
          result.organisation.name,
        ),
        tenant: {
          status: result.tenant.status,
          schema_version: result.tenant.schema_version,
          plan_key: result.tenant.plan_key,
          infra_mode: result.tenant.infra_mode,
        },
        provisioning_job_id: result.job.provisioning_job_id,
      });
    });

    fastify.get('/organisations', { preHandler: fastify.requireAuth }, async (request) => {
      const user = requireUser(request);
      // Driven entirely by membership — a user only ever sees organisations they belong to.
      const memberships = await context.controlPlane.memberships.listForUser(user.userId);

      const organisations = await Promise.all(
        memberships.map(async (membership) => {
          const [organisation, tenant] = await Promise.all([
            context.controlPlane.organisations.get(membership.organisation_id),
            context.controlPlane.tenantRegistry.get(membership.organisation_id),
          ]);
          return {
            ...toOrganisationView(membership.organisation_id, organisation?.name ?? 'Unknown'),
            role: membership.role,
            tenant_status: tenant?.status ?? 'failed',
          };
        }),
      );

      return { organisations };
    });

    fastify.get<{ Params: { organisationId: string } }>(
      '/organisations/:organisationId',
      { preHandler: fastify.requireAuth },
      async (request) => {
        const user = requireUser(request);

        // Every read of a specific organisation goes through the resolver, so the
        // membership check cannot be forgotten on this path (plan.md line 312).
        const { runtime, role } = await context.tenantResolver.resolve(
          user.userId,
          request.params.organisationId,
          { allowStatuses: OBSERVABLE_STATUSES },
        );

        const organisation = await context.controlPlane.organisations.get(runtime.organisationId);
        if (!organisation) throw new NotFoundError('Organisation not found');

        return {
          organisation: toOrganisationView(organisation.organisation_id, organisation.name),
          // Read on every page load by the shell, which is why they live on this row
          // rather than in a table of their own.
          features: organisation.features,
          branding: organisation.branding,
          role,
          tenant: {
            status: runtime.status,
            schema_version: runtime.schemaVersion,
            capacity_policy: runtime.capacityPolicy,
            region: runtime.awsRegion,
            plan_key: runtime.planKey,
            plan_name: SUBSCRIPTION_PLANS[runtime.planKey].name,
            plan_status: runtime.planStatus,
            // Which *kind* of infrastructure, never which cluster: the identifier and
            // endpoint stay server-side (plan.md line 2093).
            infra_mode: runtime.infraMode,
          },
        };
      },
    );

    /**
     * Renames an organisation.
     *
     * The only mutable thing about one, and deliberately so. A name is metadata: the
     * database, the login role and the bucket are all derived from the organisation
     * **id** (§1.4), so this changes what people read and nothing that anything
     * resolves. That is what makes renaming a one-attribute write rather than the
     * migration it looks like it should be.
     *
     * Admin or better. A member seeing the organisation's name change under them with
     * no way to find out who did it would be worse than not offering it — and Stage 9's
     * audit reader is what will eventually answer that question.
     *
     * **There is no delete.** Removing an organisation means tearing down a database, a
     * role and a bucket, and on a shared cluster it is entangled with neighbours it
     * cannot rewind without. That belongs with the workspace-deletion question rather
     * than arriving as a side effect of a settings page.
     */
    fastify.patch<{ Params: { organisationId: string }; Body: unknown }>(
      '/organisations/:organisationId',
      { preHandler: fastify.requireAuth },
      async (request) => {
        const user = requireUser(request);
        const { runtime, role } = await context.tenantResolver.resolve(
          user.userId,
          request.params.organisationId,
          { allowStatuses: OBSERVABLE_STATUSES },
        );

        if (!canAdministerOrganisation(role)) {
          throw new ForbiddenError('Requires admin role');
        }

        const body = RenameOrganisationBody.parse(request.body);
        const organisation = await context.controlPlane.organisations.rename({
          organisationId: runtime.organisationId,
          name: body.name,
          now: new Date().toISOString(),
        });

        request.log.info(
          { organisation_id: runtime.organisationId, user_id: user.userId },
          'organisation renamed',
        );

        return {
          organisation: toOrganisationView(organisation.organisation_id, organisation.name),
        };
      },
    );

    /**
     * Today's metered usage (plan.md §49).
     *
     * Read from the control plane, not the tenant database: `UsageAggregator` has
     * already rolled the numbers up, so this never wakes a paused Aurora cluster just
     * to render a settings page. A tenant whose first sweep has not run yet has no row,
     * which is reported as `null` rather than as zeroes — "not measured yet" and
     * "measured, and nothing happened" are different facts.
     */
    fastify.get<{ Params: { organisationId: string } }>(
      '/organisations/:organisationId/usage',
      { preHandler: fastify.requireAuth },
      async (request) => {
        const user = requireUser(request);
        await context.tenantResolver.resolve(user.userId, request.params.organisationId, {
          allowStatuses: OBSERVABLE_STATUSES,
        });

        const usageDate = new Date().toISOString().slice(0, 10);
        const usage = await context.controlPlane.tenantUsageDaily.get(
          request.params.organisationId,
          usageDate,
        );

        return { usage_date: usageDate, usage: usage ?? null };
      },
    );
  };

/**
 * Deliberately narrow projection. Cluster endpoints, secret ARNs and bucket names
 * are infrastructure detail and must never reach the browser (plan.md line 2093).
 */
function toOrganisationView(organisationId: string, name: string) {
  return { organisation_id: organisationId, name };
}
