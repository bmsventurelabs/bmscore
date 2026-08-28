/**
 * Import and export.
 *
 * Three shapes, and the differences between them are deliberate:
 *
 *   **Export one collection** — CSV for a spreadsheet, JSON for a machine.
 *   **Import one collection** — a dry run that reports every bad cell, then a commit.
 *   **Export the whole organisation** — every collection in every workspace the caller
 *   can reach, as JSON. This is also what Stage 12's subject-access request rides on.
 *
 * ## Why import is two calls
 *
 * `POST .../import/preview` writes nothing and returns what *would* happen: which header
 * mapped to which field, and every value that will be rejected, with row and column
 * numbers matching what a spreadsheet shows. `POST .../import` then does it.
 *
 * One call would mean discovering on row 812 that a date column is unparseable, after
 * 811 records already exist. Two calls means the whole file is judged before anything is
 * written — which is the difference between "fix your file" and "fix your file, and also
 * find and delete the 811 rows I already made".
 *
 * The commit is still not atomic across rows. `RecordEngine.createRecord` is one
 * transaction per record by construction — it stages an outbox event with each — so a
 * failure part way leaves the rows before it written. The preview is what makes that
 * acceptable: by commit time everything has already been checked.
 */
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import {
  MAX_IMPORT_ROWS,
  ListQuerySchema,
  planImport,
  recordsToCsv,
  recordsToJson,
  rowToValues,
  type RecordPage,
  type RecordView,
} from '@bmscore/records';
import { boundQueryable } from '@bmscore/records';
import { listWorkspacesForUser } from '@bmscore/workspaces';
import { BadRequestError } from '@bmscore/shared';
import type { AppContext } from '../context.js';
import { requireUser } from '../plugins/auth.js';
import { WORKSPACE_ADMIN_ROLES, resolveTenant, resolveWorkspace } from '../tenant-access.js';

/**
 * How many records one export returns.
 *
 * The same reasoning as `MAX_IMPORT_ROWS`: past this an HTTP response is the wrong shape
 * and the work belongs on the queue as a job that produces a file. Being refused with a
 * number beats a response that dies at a proxy after ninety seconds.
 */
const MAX_EXPORT_ROWS = 5_000;

/** One page of the walk. `MAX_PAGE_SIZE` in `ListQuerySchema` is the ceiling. */
const EXPORT_PAGE_SIZE = 200;

const ImportBody = z
  .object({
    /** The file's contents. Sent as a string, not multipart — see the route comment. */
    csv: z.string().min(1).max(5_000_000),
  })
  .strict();

/**
 * Reads up to `MAX_EXPORT_ROWS`, a page at a time.
 *
 * `ListQuerySchema` caps a single page at `MAX_PAGE_SIZE` — 200 — which is right for an
 * API a browser calls and wrong for an export. Asking for 5,000 in one query was
 * rejected by that cap, loudly, which is the guard working: the fix is to page through
 * with the cursor the engine already returns rather than to raise a limit that exists to
 * keep one request bounded.
 *
 * Returns `truncated` rather than silently stopping. A caller who receives 5,000 records
 * has to be able to tell "that was all of them" from "that was the first 5,000".
 */
async function collectRecords(
  context: AppContext,
  scope: Parameters<AppContext['recordEngine']['listRecords']>[0],
  collectionKey: string,
): Promise<{ records: RecordView[]; truncated: boolean }> {
  const records: RecordView[] = [];
  let cursor: string | null = null;

  while (records.length < MAX_EXPORT_ROWS) {
    const page: RecordPage = await context.recordEngine.listRecords(
      scope,
      collectionKey,
      ListQuerySchema.parse({
        limit: Math.min(EXPORT_PAGE_SIZE, MAX_EXPORT_ROWS - records.length),
        ...(cursor === null ? {} : { cursor }),
      }),
    );

    records.push(...page.records);
    if (!page.has_more || page.next_cursor === null) {
      return { records, truncated: false };
    }
    cursor = page.next_cursor;
  }

  return { records, truncated: true };
}

interface CollectionParams {
  organisationId: string;
  workspaceKey: string;
  collectionKey: string;
}

export const transferRoutes = (context: AppContext): FastifyPluginAsync =>
  async function routes(fastify) {
    const auth = { preHandler: fastify.requireAuth };
    const base =
      '/organisations/:organisationId/workspaces/:workspaceKey/collections/:collectionKey';

    /**
     * One collection, as CSV or JSON.
     *
     * Ordinary workspace access: this returns exactly the records `POST /records/query`
     * already returns to the same caller, in a different encoding. Gating it harder
     * would protect nothing.
     */
    fastify.get<{ Params: CollectionParams; Querystring: { format?: string; system?: string } }>(
      `${base}/export`,
      auth,
      async (request, reply) => {
        const { scope } = await resolveWorkspace(
          context,
          request,
          request.params.organisationId,
          request.params.workspaceKey,
        );

        const collection = await context.schemaManager.getCollection(
          scope,
          request.params.collectionKey,
        );
        const page = await collectRecords(context, scope, request.params.collectionKey);

        if (request.query.format === 'json') {
          return reply
            .header(
              'content-disposition',
              `attachment; filename="${collection.key}.json"`,
            )
            .send(recordsToJson(collection, page.records));
        }

        const csv = recordsToCsv(collection, page.records, {
          includeSystemColumns: request.query.system === 'true',
        });

        return reply
          .header('content-type', 'text/csv; charset=utf-8')
          .header('content-disposition', `attachment; filename="${collection.key}.csv"`)
          .send(csv);
      },
    );

    /**
     * What an import would do, without doing it.
     *
     * The body is a JSON string rather than a multipart upload. Multipart would mean
     * registering `@fastify/multipart` and a second body-size mechanism for one route;
     * the web app reads the file in the browser and posts its text, which is the same
     * bytes with one less moving part. The 5 MB cap on the field is what bounds it.
     */
    /**
     * 8 MB, against the platform's 256 KB default.
     *
     * The one route in the API that legitimately carries megabytes. Raised here rather
     * than globally so every other path keeps the tighter cap — a body limit is only
     * useful where it is the *lowest* number that still works.
     */
    const importBody = { ...auth, bodyLimit: 8 * 1024 * 1024 };

    fastify.post<{ Params: CollectionParams; Body: unknown }>(
      `${base}/import/preview`,
      importBody,
      async (request) => {
        const { scope } = await resolveWorkspace(
          context,
          request,
          request.params.organisationId,
          request.params.workspaceKey,
          WORKSPACE_ADMIN_ROLES,
        );

        const body = ImportBody.parse(request.body);
        const collection = await context.schemaManager.getCollection(
          scope,
          request.params.collectionKey,
        );
        const plan = planImport(collection, body.csv);

        return {
          columns: plan.columns.map((column) => ({
            header: column.header,
            field_key: column.fieldKey,
          })),
          row_count: plan.rows.length,
          max_rows: MAX_IMPORT_ROWS,
          problems: plan.problems,
          // The first few rows as they would be written, so somebody can eyeball the
          // mapping rather than trust it.
          sample: plan.rows.slice(0, 5).map((row) => rowToValues(plan.columns, row)),
        };
      },
    );

    fastify.post<{ Params: CollectionParams; Body: unknown }>(
      `${base}/import`,
      importBody,
      async (request) => {
        const { scope, mutation } = await resolveWorkspace(
          context,
          request,
          request.params.organisationId,
          request.params.workspaceKey,
          WORKSPACE_ADMIN_ROLES,
        );

        const body = ImportBody.parse(request.body);
        const collection = await context.schemaManager.getCollection(
          scope,
          request.params.collectionKey,
        );
        const plan = planImport(collection, body.csv);

        // Refused on any problem, not just fatal ones. The preview exists so a caller
        // arrives here with a clean file; letting a "mostly fine" import through would
        // put the caller back in the position the preview was built to avoid.
        if (plan.problems.length > 0) {
          throw new BadRequestError(
            `That file has ${String(plan.problems.length)} problem${plan.problems.length === 1 ? '' : 's'}. Preview it first.`,
            { problems: plan.problems.slice(0, 20) },
          );
        }

        let created = 0;
        const failures: { row: number; message: string }[] = [];

        for (const [index, row] of plan.rows.entries()) {
          try {
            await context.recordEngine.createRecord(
              scope,
              request.params.collectionKey,
              rowToValues(plan.columns, row),
              mutation,
            );
            created += 1;
          } catch (error) {
            // A unique-constraint collision is the realistic one, and it cannot be seen
            // in a preview — the value may be free when previewed and taken by the time
            // the import runs. Recorded per row and reported at the end rather than
            // aborting, so one duplicate does not discard 900 good rows.
            failures.push({
              row: index + 2,
              message: error instanceof Error ? error.message : 'Could not create the record.',
            });
          }
        }

        request.log.info(
          {
            organisation_id: request.params.organisationId,
            collection_key: request.params.collectionKey,
            created,
            failed: failures.length,
          },
          'csv import complete',
        );

        return { created, failed: failures.length, failures: failures.slice(0, 50) };
      },
    );

    /**
     * Everything, as one JSON document.
     *
     * Organisation admin, because it is every table in every workspace at once — a
     * different thing from exporting the one collection you are looking at, and the
     * shape a subject-access request or a "we are leaving, give us our data" takes.
     *
     * Deliberately not paginated and deliberately capped per collection. A tenant with
     * more than `MAX_EXPORT_ROWS` in a table needs the queued version of this, and
     * `truncated` says so per collection rather than silently returning a prefix.
     */
    fastify.get<{ Params: { organisationId: string } }>(
      '/organisations/:organisationId/export',
      auth,
      async (request, reply) => {
        const { runtime } = await resolveTenant(
          context,
          request,
          request.params.organisationId,
          WORKSPACE_ADMIN_ROLES,
        );

        // Resolved per workspace through the ordinary path rather than by reading the
        // tables directly. It costs a resolve per workspace on a route somebody runs
        // once, and it means the export can never include a workspace the caller could
        // not have opened — the same gate, not a parallel one.
        const db = boundQueryable(context.connections, runtime);
        const workspaces = await listWorkspacesForUser(db, requireUser(request).userId, true);
        const exported: unknown[] = [];

        for (const workspace of workspaces) {
          const { scope } = await resolveWorkspace(
            context,
            request,
            request.params.organisationId,
            workspace.key,
          );

          const collections = await context.schemaManager.listCollections(scope);

          for (const collection of collections) {
            if (collection.isSystem) continue;

            const page = await collectRecords(context, scope, collection.key);

            exported.push({
              workspace: workspace.key,
              ...(recordsToJson(collection, page.records) as Record<string, unknown>),
              truncated: page.truncated,
            });
          }
        }

        return reply
          .header(
            'content-disposition',
            `attachment; filename="${request.params.organisationId}-export.json"`,
          )
          .send({
            organisation_id: request.params.organisationId,
            exported_at: new Date().toISOString(),
            collections: exported,
          });
      },
    );
  };
