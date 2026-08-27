/**
 * Workspace administration.
 *
 * Two different authorities are exercised here, and keeping them straight is most of the
 * design:
 *
 *   **Creating a workspace, and sharing a collection between two of them, are
 *   organisation actions.** You cannot create a workspace from inside one — you do not
 *   belong to it yet — and a share crosses a boundary, so the person authorising it needs
 *   authority over both sides. Both are gated by `resolveTenant(..., SCHEMA_ROLES)`.
 *
 *   **Everything else is a workspace action**, gated by `resolveWorkspace`, which proves
 *   the caller may enter the workspace before the handler sees it.
 *
 * That split is why this file uses both resolvers, and it is the only file that should.
 */
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { BadRequestError, NotFoundError } from '@bmscore/shared';
import { boundQueryable, withTransaction } from '@bmscore/records';
import {
  createWorkspace,
  grantShare,
  listMembers,
  listShares,
  listWorkspacesForUser,
  putMember,
  removeMember,
  renameWorkspace,
  revokeShare,
  type WorkspaceSummary,
} from '@bmscore/workspaces';
import { canAdministerOrganisation } from '@bmscore/control-plane';
import type { AppContext } from '../context.js';
import { requireUser } from '../plugins/auth.js';
import {
  SCHEMA_ROLES,
  WORKSPACE_ADMIN_ROLES,
  resolveTenant,
  resolveWorkspace,
} from '../tenant-access.js';

interface OrgParams {
  organisationId: string;
}
interface WorkspaceParams extends OrgParams {
  workspaceKey: string;
}
interface MemberParams extends WorkspaceParams {
  userId: string;
}

const CreateWorkspaceSchema = z
  .object({
    name: z.string().min(1).max(120),
    description: z.string().max(500).optional(),
  })
  .strict();

const RenameWorkspaceSchema = z
  .object({
    name: z.string().min(1).max(120).optional(),
    description: z.string().max(500).nullish(),
  })
  .strict()
  .refine((body) => body.name !== undefined || body.description !== undefined, {
    message: 'Provide a name or a description to change',
  });

const PutMemberSchema = z.object({ role: z.enum(['owner', 'admin', 'member']) }).strict();

const GrantShareSchema = z
  .object({
    collection_id: z.number().int().positive(),
    grantee_workspace_key: z.string().min(1),
    can_read: z.boolean().optional(),
    can_create: z.boolean().optional(),
    can_update: z.boolean().optional(),
    can_delete: z.boolean().optional(),
  })
  .strict();

export const workspaceRoutes = (context: AppContext): FastifyPluginAsync =>
  async function routes(fastify) {
    const auth = { preHandler: fastify.requireAuth };
    const base = '/organisations/:organisationId/workspaces';

    /**
     * The workspaces this caller may enter — not every workspace in the tenant.
     *
     * An organisation admin sees all of them, which is the same implicit access
     * `effectiveWorkspaceRole` grants when resolving one. The predicate lives in SQL so
     * the listing and the resolver cannot disagree about who reaches what: a workspace
     * appearing here that `resolveWorkspace` then refuses would be a UI dead end.
     */
    fastify.get<{ Params: OrgParams }>(base, auth, async (request) => {
      const { runtime, role } = await resolveTenant(context, request, request.params.organisationId);
      const db = boundQueryable(context.connections, runtime);

      const workspaces = await listWorkspacesForUser(
        db,
        requireUser(request).userId,
        canAdministerOrganisation(role),
      );

      return { workspaces: workspaces.map(toView) };
    });

    /**
     * Creates a workspace. Organisation owner/admin only.
     *
     * The plan limit is enforced inside `createWorkspace`, in the same transaction as the
     * count that informs it — see the advisory lock there. It surfaces as a 403 with
     * `plan_limit_exceeded` and the numbers in `details`, so the UI can offer an upgrade
     * rather than a shrug.
     */
    fastify.post<{ Params: OrgParams }>(base, auth, async (request, reply) => {
      const { runtime, actor } = await resolveTenant(
        context,
        request,
        request.params.organisationId,
        SCHEMA_ROLES,
      );
      const body = CreateWorkspaceSchema.parse(request.body);

      const created = await withTransaction(context.connections, runtime, (client) =>
        createWorkspace(client, runtime, body, {
          actorId: actor.id,
          requestId: String(request.id),
        }),
      );

      return reply.status(201).send({ workspace: toView(created) });
    });

    /**
     * One workspace.
     *
     * Resolving it *is* the check — a caller who cannot enter gets the same 404 as one
     * asking for a workspace that does not exist. There is nothing to look up afterwards
     * that the scope does not already carry.
     */
    fastify.get<{ Params: WorkspaceParams }>(`${base}/:workspaceKey`, auth, async (request) => {
      const { scope } = await resolveWorkspace(
        context,
        request,
        request.params.organisationId,
        request.params.workspaceKey,
      );

      return {
        workspace: {
          id: scope.workspaceId,
          key: scope.workspaceKey,
          name: scope.workspaceName,
        },
        role: scope.role,
        // What this workspace can see of other workspaces' collections. Cheap to include
        // and it saves the UI a second call to explain why a foreign collection is visible.
        shared_collection_ids: scope.reachable.sharedCollectionIds(),
      };
    });

    /**
     * Renames a workspace. Workspace admin, not organisation admin — the department
     * knows what its own department is called.
     *
     * The key is untouched: it is how every URL, agent grant and share addresses this
     * workspace, and re-deriving it from the new name would change what a stored path
     * resolves to.
     */
    fastify.patch<{ Params: WorkspaceParams }>(
      `${base}/:workspaceKey`,
      auth,
      async (request) => {
        const { scope, workspaceMutation } = await resolveWorkspace(
          context,
          request,
          request.params.organisationId,
          request.params.workspaceKey,
          WORKSPACE_ADMIN_ROLES,
        );
        const body = RenameWorkspaceSchema.parse(request.body);
        const db = boundQueryable(context.connections, scope.runtime);

        return {
          workspace: toView(
            await renameWorkspace(db, scope.workspaceId, body, workspaceMutation),
          ),
        };
      },
    );

    // --- Membership --------------------------------------------------------

    fastify.get<{ Params: WorkspaceParams }>(
      `${base}/:workspaceKey/members`,
      auth,
      async (request) => {
        const { scope } = await resolveWorkspace(
          context,
          request,
          request.params.organisationId,
          request.params.workspaceKey,
          WORKSPACE_ADMIN_ROLES,
        );
        const db = boundQueryable(context.connections, scope.runtime);
        return { members: await listMembers(db, scope.workspaceId) };
      },
    );

    /**
     * Adds a member, or changes one's role. Idempotent, so a UI does not have to know
     * which it is doing.
     */
    fastify.put<{ Params: MemberParams }>(
      `${base}/:workspaceKey/members/:userId`,
      auth,
      async (request) => {
        const { scope, workspaceMutation } = await resolveWorkspace(
          context,
          request,
          request.params.organisationId,
          request.params.workspaceKey,
          WORKSPACE_ADMIN_ROLES,
        );
        const { role } = PutMemberSchema.parse(request.body);
        const db = boundQueryable(context.connections, scope.runtime);

        return {
          member: await putMember(
            db,
            scope.workspaceId,
            request.params.userId,
            role,
            workspaceMutation,
          ),
        };
      },
    );

    fastify.delete<{ Params: MemberParams }>(
      `${base}/:workspaceKey/members/:userId`,
      auth,
      async (request, reply) => {
        const { scope, workspaceMutation } = await resolveWorkspace(
          context,
          request,
          request.params.organisationId,
          request.params.workspaceKey,
          WORKSPACE_ADMIN_ROLES,
        );
        const db = boundQueryable(context.connections, scope.runtime);

        await removeMember(db, scope.workspaceId, request.params.userId, workspaceMutation);
        return reply.status(204).send();
      },
    );

    // --- Shares ------------------------------------------------------------
    //
    // Organisation-level, not nested under a workspace, because a share is a statement
    // about two workspaces and belongs to neither. Gated by the organisation role for
    // the same reason: the granter needs authority over both sides.

    const shareBase = '/organisations/:organisationId/shares';

    fastify.get<{ Params: OrgParams }>(shareBase, auth, async (request) => {
      const { runtime } = await resolveTenant(
        context,
        request,
        request.params.organisationId,
        SCHEMA_ROLES,
      );
      const db = boundQueryable(context.connections, runtime);
      return { shares: await listShares(db) };
    });

    fastify.post<{ Params: OrgParams }>(shareBase, auth, async (request, reply) => {
      const { runtime, actor } = await resolveTenant(
        context,
        request,
        request.params.organisationId,
        SCHEMA_ROLES,
      );
      const body = GrantShareSchema.parse(request.body);
      const db = boundQueryable(context.connections, runtime);

      const grantee = await workspaceIdForKey(db, body.grantee_workspace_key);

      const share = await grantShare(
        db,
        {
          collectionId: body.collection_id,
          granteeWorkspaceId: grantee,
          canRead: body.can_read ?? true,
          canCreate: body.can_create,
          canUpdate: body.can_update,
          canDelete: body.can_delete,
        },
        { actorId: actor.id, requestId: String(request.id) },
      );

      return reply.status(201).send({ share });
    });

    fastify.delete<{ Params: OrgParams & { collectionId: string; granteeWorkspaceKey: string } }>(
      `${shareBase}/:collectionId/:granteeWorkspaceKey`,
      auth,
      async (request, reply) => {
        const { runtime, actor } = await resolveTenant(
          context,
          request,
          request.params.organisationId,
          SCHEMA_ROLES,
        );
        const db = boundQueryable(context.connections, runtime);

        const collectionId = Number(request.params.collectionId);
        if (!Number.isSafeInteger(collectionId) || collectionId <= 0) {
          throw new BadRequestError('collectionId must be a positive integer');
        }
        const grantee = await workspaceIdForKey(db, request.params.granteeWorkspaceKey);

        await revokeShare(db, collectionId, grantee, {
          actorId: actor.id,
          requestId: String(request.id),
        });
        return reply.status(204).send();
      },
    );
  };

/**
 * Workspace keys travel in request bodies and paths; ids do not.
 *
 * Resolved here rather than accepted as an id for the same reason collections are
 * addressed by key everywhere else: an id is an internal detail, and letting a caller
 * name one invites them to guess.
 */
async function workspaceIdForKey(
  db: { query: (text: string, values?: readonly unknown[]) => Promise<{ rows: { id: string }[] }> },
  key: string,
): Promise<number> {
  const result = await db.query(`SELECT id::text AS id FROM core.workspaces WHERE key = $1`, [key]);
  const id = result.rows[0]?.id;
  if (!id) throw new NotFoundError(`No such workspace: "${key}"`);
  return Number(id);
}

function toView(workspace: WorkspaceSummary) {
  return {
    id: workspace.id,
    key: workspace.key,
    name: workspace.name,
    description: workspace.description,
    is_default: workspace.isDefault,
    created_at: workspace.createdAt,
  };
}
