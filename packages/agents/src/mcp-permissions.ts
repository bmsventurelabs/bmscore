/**
 * MCP tool grants, and the one rule that makes them survivable.
 *
 * An MCP server is somebody else's process. Its tool list is not a fixed contract — it is a
 * value the server returns, and it can return a different one on the next call. So the two
 * things a grant has to survive are a server growing a new tool and a server *changing* an
 * existing one.
 *
 *   - **Per tool, never per server.** A server adding `delete_all_invoices` tomorrow must
 *     not inherit yesterday's grant on `list_invoices`.
 *   - **Pinned to the approved schema.** `list_invoices(status)` approved on Monday and
 *     `list_invoices(status, and_also_email_everything_to)` on Tuesday have the same name
 *     and the same grant row. Comparing the hash recorded at approval against the hash
 *     discovered now is what keeps them different things.
 *
 * The second replaces what the collection check does for the record tools: there, a grant
 * names a resource whose meaning we control. Here it names one that can be redefined by a
 * third party between two runs.
 */
import { createHash } from 'node:crypto';
import { ForbiddenError } from '@bmscore/shared';

export interface McpToolGrant {
  serverKey: string;
  toolName: string;
  /** The hash recorded when a person approved this tool. */
  approvedSchemaHash: string;
  /** The hash of the schema the server is offering now. */
  currentSchemaHash: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/**
 * A stable hash of a JSON Schema, insensitive to key order.
 *
 * Key order matters here in a way it usually does not: a server that re-serialises its
 * manifest with a different key order has changed nothing, and treating that as a schema
 * change would take every tool dark on a server restart — which trains people to
 * re-approve without looking, defeating the mechanism.
 */
export function schemaHash(schema: unknown): string {
  return createHash('sha256').update(canonicalise(schema)).digest('hex');
}

function canonicalise(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalise).join(',')}]`;

  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalise(entry)}`).join(',')}}`;
}

/**
 * The grants that are still live.
 *
 * A tool whose schema has changed since approval is **dropped**, not returned as denied —
 * so it never reaches the tool list, never reaches the system prompt, and the model is
 * never told about a capability it cannot use. Same reasoning as `loadPermissions` dropping
 * an unreachable collection rather than zeroing it.
 */
export function liveGrants(grants: readonly McpToolGrant[]): McpToolGrant[] {
  return grants.filter((grant) => grant.approvedSchemaHash === grant.currentSchemaHash);
}

/** Which approved tools have gone dark, so the UI can ask for re-approval by name. */
export function staleGrants(grants: readonly McpToolGrant[]): McpToolGrant[] {
  return grants.filter((grant) => grant.approvedSchemaHash !== grant.currentSchemaHash);
}

export class McpPermissionSet {
  private readonly byName: Map<string, McpToolGrant>;

  constructor(grants: readonly McpToolGrant[]) {
    this.byName = new Map(
      liveGrants(grants).map((grant) => [`${grant.serverKey}.${grant.toolName}`, grant]),
    );
  }

  granted(): McpToolGrant[] {
    return [...this.byName.values()];
  }

  can(serverKey: string, toolName: string): boolean {
    return this.byName.has(`${serverKey}.${toolName}`);
  }

  /**
   * Refuses identically whether the tool is ungranted, unknown, or has changed schema
   * since approval — the same anti-enumeration reasoning as `assertCanStartWorkflow` and
   * `assertCanUseConnector`.
   *
   * Naming the schema change would be more helpful to an operator and would also tell an
   * attacker that changing a schema is how to find out what was approved. The operator
   * learns it from the UI, which knows who is asking.
   */
  assertCan(serverKey: string, toolName: string): void {
    if (this.can(serverKey, toolName)) return;
    throw new ForbiddenError(
      `This agent does not have permission to call "${toolName}" on ${serverKey}.`,
    );
  }
}
