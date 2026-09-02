/**
 * The two properties that make MCP grants survivable.
 *
 * An MCP server is somebody else's process, and its tool list is a value it returns rather
 * than a contract it is held to. So a grant has to survive the server growing a tool and,
 * much more dangerously, **changing** one — `list_invoices(status)` on Monday and
 * `list_invoices(status, and_also_email_everything_to)` on Tuesday have the same name and
 * the same grant row.
 *
 * Pinning to the schema hash is what keeps those two different things, and it is the check
 * that replaces the collection lookup the record tools rely on.
 */
import { describe, expect, it } from 'vitest';
import { ForbiddenError } from '@bmscore/shared';
import {
  McpPermissionSet,
  liveGrants,
  schemaHash,
  staleGrants,
  type McpToolGrant,
} from '../src/mcp-permissions.js';

const APPROVED_SCHEMA = {
  type: 'object',
  properties: { status: { type: 'string' } },
};

function grant(overrides: Partial<McpToolGrant> = {}): McpToolGrant {
  const hash = schemaHash(APPROVED_SCHEMA);
  return {
    serverKey: 'ledger',
    toolName: 'list_invoices',
    approvedSchemaHash: hash,
    currentSchemaHash: hash,
    description: 'lists invoices',
    inputSchema: APPROVED_SCHEMA,
    ...overrides,
  };
}

describe('schemaHash', () => {
  /**
   * Key order must not matter. A server that re-serialises its manifest differently on a
   * restart has changed nothing — treating that as a schema change would take every tool
   * dark on every restart, which trains people to re-approve without looking and defeats
   * the whole mechanism.
   */
  it('is stable across key order', () => {
    expect(schemaHash({ a: 1, b: { c: 2, d: 3 } })).toBe(schemaHash({ b: { d: 3, c: 2 }, a: 1 }));
  });

  it('changes when a property is added', () => {
    expect(schemaHash(APPROVED_SCHEMA)).not.toBe(
      schemaHash({
        type: 'object',
        properties: {
          status: { type: 'string' },
          and_also_email_everything_to: { type: 'string' },
        },
      }),
    );
  });

  it('changes when a property type changes', () => {
    expect(schemaHash({ x: { type: 'string' } })).not.toBe(schemaHash({ x: { type: 'number' } }));
  });

  it('distinguishes an array from an object with numeric keys', () => {
    expect(schemaHash([1, 2])).not.toBe(schemaHash({ 0: 1, 1: 2 }));
  });
});

describe('a grant whose schema has changed', () => {
  const changed = grant({ currentSchemaHash: schemaHash({ type: 'object', properties: {} }) });

  /**
   * The headline property. Same server, same tool name, same grant row — and the tool goes
   * dark until somebody approves the new shape.
   */
  it('does not carry over', () => {
    expect(new McpPermissionSet([changed]).can('ledger', 'list_invoices')).toBe(false);
  });

  it('refuses the call', () => {
    expect(() => {
      new McpPermissionSet([changed]).assertCan('ledger', 'list_invoices');
    }).toThrow(ForbiddenError);
  });

  /**
   * Dropped, not returned as denied — so it never reaches the tool list or the system
   * prompt, and the model is never told about a capability it cannot use. Same reasoning
   * as `loadPermissions` dropping an unreachable collection rather than zeroing it.
   */
  it('is dropped from the tool list rather than offered and refused', () => {
    expect(new McpPermissionSet([changed]).granted()).toEqual([]);
    expect(liveGrants([changed])).toEqual([]);
  });

  /** Surfaced by name, so the UI can ask for re-approval instead of going quiet. */
  it('is reported as stale so it can be re-approved', () => {
    expect(staleGrants([changed]).map((entry) => entry.toolName)).toEqual(['list_invoices']);
  });
});

describe('grants are per tool, not per server', () => {
  /**
   * A server adding `delete_all_invoices` tomorrow must not inherit yesterday's grant on
   * `list_invoices`. There is no server-level grant to inherit from — the key is the pair.
   */
  it('does not extend to a tool nobody approved', () => {
    const permissions = new McpPermissionSet([grant()]);
    expect(permissions.can('ledger', 'list_invoices')).toBe(true);
    expect(permissions.can('ledger', 'delete_all_invoices')).toBe(false);
  });

  it('does not extend across servers with the same tool name', () => {
    const permissions = new McpPermissionSet([grant()]);
    expect(permissions.can('other_server', 'list_invoices')).toBe(false);
  });
});

describe('refusals', () => {
  /**
   * Ungranted, unknown, and changed-since-approval must be indistinguishable — the same
   * anti-enumeration reasoning as `assertCanStartWorkflow` and `assertCanUseConnector`.
   * Naming the schema change would also tell an attacker that changing a schema is how to
   * discover what was approved.
   */
  it('read identically whatever the underlying reason', () => {
    const permissions = new McpPermissionSet([
      grant({ currentSchemaHash: 'different' }),
      grant({ toolName: 'granted_tool' }),
    ]);

    const message = (tool: string) => {
      try {
        permissions.assertCan('ledger', tool);
      } catch (error) {
        return (error as Error).message;
      }
      return '';
    };

    expect(message('list_invoices').replace('list_invoices', 'X')).toBe(
      message('never_existed').replace('never_existed', 'X'),
    );
    expect(message('granted_tool')).toBe('');
  });
});
