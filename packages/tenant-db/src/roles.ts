/**
 * Idempotent creation of a tenant's login role.
 *
 * Postgres has no `CREATE ROLE IF NOT EXISTS`, and neither `CREATE ROLE` nor a
 * `DO $$ ... $$` block accepts bind parameters — a `$1` inside a dollar-quoted body
 * is part of the string, not a placeholder, and the server rejects the bind with
 * "prepared statement requires 0 parameters".
 *
 * So we ask Postgres to build the statement for us: `format()` with `%I`/`%L` applies
 * the server's own identifier and literal quoting rules to values that *are* passed as
 * bind parameters. The password is never string-concatenated into SQL by us.
 */
import type { ClientBase } from 'pg';

export async function roleExists(client: ClientBase, roleName: string): Promise<boolean> {
  const result = await client.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [roleName]);
  return (result.rowCount ?? 0) > 0;
}

/**
 * Creates the role, or resets its password if a previous provisioning attempt already
 * created it. Resetting matters: the caller's stored secret is authoritative, and a
 * half-finished earlier attempt must not leave the database and the secret disagreeing.
 */
export async function ensureLoginRole(
  client: ClientBase,
  roleName: string,
  password: string,
): Promise<'created' | 'updated'> {
  const exists = await roleExists(client, roleName);
  // Fixed keyword, never user input.
  const verb = exists ? 'ALTER' : 'CREATE';

  const built = await client.query<{ statement: string }>(
    `SELECT format('${verb} ROLE %I LOGIN PASSWORD %L', $1::text, $2::text) AS statement`,
    [roleName, password],
  );

  const statement = built.rows[0]?.statement;
  if (!statement) throw new Error(`Could not build ${verb} ROLE statement for ${roleName}`);

  await client.query(statement);
  return exists ? 'updated' : 'created';
}

/**
 * `CREATE DATABASE` cannot run inside a transaction or a DO block either.
 *
 * The connected role must be a *member* of `ownerRole` before it can hand a database
 * over to it — Postgres refuses with `must be able to SET ROLE "..."` otherwise. On a
 * dedicated cluster this never came up: RDS creates the tenant's database itself from
 * the `DatabaseName` parameter, so nothing here runs. On a shared cluster the database
 * is created here, by `bmscore_master`, which RDS does *not* make a superuser — so the
 * grant is required, and every shared tenant failed to provision without it.
 *
 * Local development never saw it either, because the Docker Postgres superuser can set
 * any role. This is a difference between the two tenancy modes *and* between local and
 * AWS, which is why it survived until the shared path first ran on real infrastructure.
 */
export async function ensureDatabase(
  client: ClientBase,
  databaseName: string,
  ownerRole: string,
): Promise<boolean> {
  const exists = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [databaseName]);
  if ((exists.rowCount ?? 0) > 0) return false;

  // Idempotent: granting a role one is already a member of is a no-op, and the
  // connected role is the cluster master, which is entitled to grant it.
  await executeFormatted(client, 'GRANT %I TO CURRENT_USER', [ownerRole]);

  const built = await client.query<{ statement: string }>(
    `SELECT format('CREATE DATABASE %I OWNER %I', $1::text, $2::text) AS statement`,
    [databaseName, ownerRole],
  );

  const statement = built.rows[0]?.statement;
  if (!statement) throw new Error(`Could not build CREATE DATABASE statement for ${databaseName}`);

  await client.query(statement);
  return true;
}

/** Runs a statement built from `format()`, for grants that need quoted identifiers. */
export async function executeFormatted(
  client: ClientBase,
  template: string,
  params: readonly string[],
): Promise<void> {
  const built = await client.query<{ statement: string }>(
    `SELECT format($1::text, ${params.map((_, i) => `$${i + 2}::text`).join(', ')}) AS statement`,
    [template, ...params],
  );

  const statement = built.rows[0]?.statement;
  if (!statement) throw new Error(`Could not build statement from template: ${template}`);

  await client.query(statement);
}
