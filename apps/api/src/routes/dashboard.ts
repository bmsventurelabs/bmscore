/**
 * Dashboard routes.
 *
 * `GET /organisations/:organisationId/dashboard` is the executable form of Phase 1's
 * final acceptance criterion, "API connects to correct tenant DB" (plan.md line 2252):
 * it resolves the runtime, borrows a pooled connection, and reads from the tenant's
 * own database — proving the whole chain in one request.
 */
import type { FastifyPluginAsync } from 'fastify';
import type { AppContext } from '../context.js';
import { requireUser } from '../plugins/auth.js';

interface IdentityRow {
  database_name: string;
  current_role: string;
  migrations_applied: string;
}

export const dashboardRoutes = (context: AppContext): FastifyPluginAsync =>
  async function routes(fastify) {
    fastify.get<{ Params: { organisationId: string } }>(
      '/organisations/:organisationId/dashboard',
      { preHandler: fastify.requireAuth },
      async (request) => {
        const user = requireUser(request);

        // Default `allowStatuses` — anything touching tenant data requires `active`.
        const { runtime, role } = await context.tenantResolver.resolve(
          user.userId,
          request.params.organisationId,
        );

        const result = await context.connections.query<IdentityRow>(
          runtime,
          `SELECT current_database() AS database_name,
                  current_user      AS current_role,
                  (SELECT count(*) FROM core.schema_migrations)::text AS migrations_applied`,
        );

        const row = result.rows[0];
        if (!row) throw new Error('tenant identity query returned no rows');

        request.log.info(
          {
            organisation_id: runtime.organisationId,
            tenant_id: runtime.tenantId,
            database_name: row.database_name,
          },
          'tenant database reached',
        );

        return {
          organisation_id: runtime.organisationId,
          role,
          tenant: {
            // Echoing the database the connection actually landed in is what makes
            // this a real proof rather than a restatement of the registry.
            database_name: row.database_name,
            connected_as: row.current_role,
            migrations_applied: Number(row.migrations_applied),
            schema_version: runtime.schemaVersion,
          },
        };
      },
    );
  };
