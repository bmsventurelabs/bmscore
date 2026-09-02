/**
 * The third permission axis, against real DDL.
 *
 * Migration 0010 is applied here by the same harness a tenant gets, so this proves the
 * table PostgreSQL actually accepted rather than the one we meant to write — which is the
 * whole reason this repository runs real DDL in tests.
 *
 * What it is really checking is the property the axis exists for: **an agent cannot reach
 * a customer's accounting system unless somebody granted it that exact operation.** Stage
 * 15 puts a stranger on WhatsApp in front of the same agent, so "the model would not ask"
 * is not an argument that survives.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ForbiddenError, NotFoundError } from '@bmscore/shared';
import { boundQueryable, type Actor } from '@bmscore/records';
import { AgentService } from '../src/agent-service.js';
import { loadPermissions, type PermissionSet } from '../src/permissions.js';
import { buildTools, connectorToolName, summariseToolCall } from '../src/tool-registry.js';
import { ModelFactory } from '../src/model-factory.js';
import type { ConnectorGateway } from '../src/connector-gateway.js';
import { createTestTenant, type TestTenant } from './test-db.js';

const actor: Actor = { type: 'user', id: 'user_admin' };
const mutation = { actor, requestId: 'req_test' };

let tenant: TestTenant;
let agents: AgentService;
let agentKey: string;

/** Records what reached egress, so "was the call made?" is answerable. */
function spyGateway(): ConnectorGateway & { calls: unknown[] } {
  const calls: unknown[] = [];
  return {
    calls,
    call(input) {
      calls.push(input);
      return Promise.resolve({ result: { invoices: [{ InvoiceNumber: 'INV-1' }] } });
    },
  };
}

/** Stands in for a KMS blob. Opaque to this package by design. */
const SEALED = Buffer.from('sealed-xero-credential').toString('base64');

beforeAll(async () => {
  tenant = await createTestTenant('conn');
  agents = new AgentService({
    connections: tenant.connections,
    models: ModelFactory.fromEnv(),
  });

  const agent = await agents.createAgent(
    tenant.scope,
    { name: 'Finance Assistant', instructions: 'Help with invoices.' },
    mutation,
  );
  agentKey = agent.key;

  // A connected provider, with its credential sealed. The tool reads this column and
  // hands the blob to egress; nothing in this package can open it.
  await tenant.client.query(
    `INSERT INTO core.connector_connections
       (connector_key, status, remote_name, credential_ciphertext, credential_key_id,
        credential_updated_at)
     VALUES ('xero', 'connected', 'Demo Company', decode($1, 'base64'), 'local', now())`,
    [SEALED],
  );
}, 60_000);

afterAll(async () => {
  await tenant?.teardown();
});

async function permissionsFor(): Promise<PermissionSet> {
  const db = boundQueryable(tenant.connections, tenant.scope.runtime);
  const detail = await agents.getAgent(tenant.scope, agentKey);
  return loadPermissions(db, tenant.scope, detail.id);
}

describe('the grant table', () => {
  it('starts empty — an agent reaches no connector by default', async () => {
    const detail = await agents.getAgent(tenant.scope, agentKey);
    expect(detail.connectors).toEqual([]);
    expect((await permissionsFor()).grantedConnectorOperations()).toEqual([]);
  });

  it('records the action from the descriptor, not from the request', async () => {
    const granted = await agents.setConnectorPermissions(
      tenant.scope,
      agentKey,
      { grants: [{ connector: 'xero', operation: 'create_contact', allow: true }] },
      mutation,
    );
    // `create_contact` is a write in the descriptor. Nothing in the request said so, and
    // nothing in the request could have said otherwise.
    expect(granted).toEqual([
      { connectorKey: 'xero', operationKey: 'create_contact', action: 'write' },
    ]);
  });

  /**
   * Wholesale replacement, exactly like the collection and workflow grids. The grid always
   * knows its complete intended state; a partial update would let two open tabs race into
   * a set neither operator asked for.
   */
  it('revokes what is not in the new set', async () => {
    await agents.setConnectorPermissions(
      tenant.scope,
      agentKey,
      {
        grants: [
          { connector: 'xero', operation: 'list_invoices', allow: true },
          { connector: 'xero', operation: 'get_invoice', allow: true },
        ],
      },
      mutation,
    );
    const detail = await agents.getAgent(tenant.scope, agentKey);
    expect(detail.connectors.map((grant) => grant.operationKey).sort()).toEqual([
      'get_invoice',
      'list_invoices',
    ]);
  });

  it('treats allow:false as a revocation rather than storing a denial row', async () => {
    const granted = await agents.setConnectorPermissions(
      tenant.scope,
      agentKey,
      {
        grants: [
          { connector: 'xero', operation: 'list_invoices', allow: true },
          { connector: 'xero', operation: 'get_invoice', allow: false },
        ],
      },
      mutation,
    );
    expect(granted).toEqual([
      { connectorKey: 'xero', operationKey: 'list_invoices', action: 'read' },
    ]);
  });

  it('refuses an operation no adapter declares', async () => {
    await expect(
      agents.setConnectorPermissions(
        tenant.scope,
        agentKey,
        { grants: [{ connector: 'xero', operation: 'wire_transfer', allow: true }] },
        mutation,
      ),
    ).rejects.toThrow(NotFoundError);
  });

  it('writes an audit row naming the operations and counting the writes', async () => {
    await agents.setConnectorPermissions(
      tenant.scope,
      agentKey,
      {
        grants: [
          { connector: 'xero', operation: 'list_invoices', allow: true },
          { connector: 'xero', operation: 'create_contact', allow: true },
        ],
      },
      mutation,
    );

    const result = await tenant.connections.query<{
      metadata: Record<string, unknown>;
      actor_id: string;
      resource_id: string;
    }>(
      tenant.scope.runtime,
      `SELECT metadata, actor_id, resource_id FROM core.audit_events
        WHERE action = 'agent.connector_permissions_changed'
        ORDER BY id DESC LIMIT 1`,
    );
    const row = result.rows[0];
    expect(row?.actor_id).toBe('user_admin');
    expect(row?.resource_id).toBe(agentKey);
    const payload = row?.metadata;
    expect(payload?.operations).toEqual(['xero.list_invoices', 'xero.create_contact']);
    // Recorded separately so "who gave this agent write access?" is answerable from the
    // log alone, without re-deriving it from a descriptor that may since have changed.
    expect(payload?.writes).toBe(1);
  });
});

describe('the tools an agent is offered', () => {
  /**
   * The tool list *is* the grant. Nothing has to explain to the model what it may not do,
   * and no refusal has to be phrased carefully to avoid confirming an operation exists.
   */
  it('is exactly the granted operations, namespaced', async () => {
    await agents.setConnectorPermissions(
      tenant.scope,
      agentKey,
      { grants: [{ connector: 'xero', operation: 'list_invoices', allow: true }] },
      mutation,
    );

    const tools = buildTools({
      scope: tenant.scope,
      permissions: await permissionsFor(),
      recordEngine: undefined as never,
      metadata: undefined as never,
      db: boundQueryable(tenant.connections, tenant.scope.runtime),
      actor,
      connectors: spyGateway(),
    });

    const names = tools.map((tool) => tool.name);
    expect(names).toContain('xero__list_invoices');
    expect(names).not.toContain('xero__create_contact');
    expect(names).not.toContain('xero__get_invoice');
  });

  /**
   * A deployment with no egress service offers no connector tools, rather than tools that
   * fail when the model reaches for them — the same choice `tool-registry.ts` already
   * makes for the workflow engine.
   */
  it('is empty when no egress gateway is configured', async () => {
    const tools = buildTools({
      scope: tenant.scope,
      permissions: await permissionsFor(),
      recordEngine: undefined as never,
      metadata: undefined as never,
      db: boundQueryable(tenant.connections, tenant.scope.runtime),
      actor,
    });
    expect(tools.filter((tool) => tool.name.includes('__'))).toEqual([]);
  });

  it('calls egress with the organisation, connector and operation fixed', async () => {
    const gateway = spyGateway();
    const tools = buildTools({
      scope: tenant.scope,
      permissions: await permissionsFor(),
      recordEngine: undefined as never,
      metadata: undefined as never,
      db: boundQueryable(tenant.connections, tenant.scope.runtime),
      actor,
      connectors: gateway,
    });

    const tool = tools.find((candidate) => candidate.name === 'xero__list_invoices');
    expect(tool).toBeDefined();
    await tool?.invoke({ status: 'AUTHORISED' });

    expect(gateway.calls).toEqual([
      {
        organisationId: tenant.scope.organisationId,
        connectorKey: 'xero',
        operationKey: 'list_invoices',
        args: { status: 'AUTHORISED' },
        // Ciphertext read from this tenant's own database. `packages/agents` holds no
        // KMS grant, so it passes through a blob it cannot read (§2.28).
        credential: SEALED,
      },
    ]);
  });

  /**
   * A grant is not a connection.
   *
   * An agent can hold a perfectly valid grant for an organisation that has never
   * authorised the provider, or has revoked it — and revoking destroys the ciphertext, so
   * the row survives for the audit trail with nothing usable in it. That is a
   * configuration gap an admin can act on, not a permission failure, and the two send
   * somebody to completely different screens.
   */
  it('refuses with a connection error, not a permission error, when nothing is connected', async () => {
    await tenant.client.query(`UPDATE core.connector_connections SET status = 'revoked'`);
    try {
      const tools = buildTools({
        scope: tenant.scope,
        permissions: await permissionsFor(),
        recordEngine: undefined as never,
        metadata: undefined as never,
        db: boundQueryable(tenant.connections, tenant.scope.runtime),
        actor,
        connectors: spyGateway(),
      });
      const tool = tools.find((candidate) => candidate.name === 'xero__list_invoices');
      await expect(tool?.invoke({})).rejects.toThrow(/no active xero connection/i);
    } finally {
      await tenant.client.query(`UPDATE core.connector_connections SET status = 'connected'`);
    }
  });
});

describe('assertCanUseConnector', () => {
  it('refuses an ungranted operation', async () => {
    const permissions = await permissionsFor();
    expect(() => {
      permissions.assertCanUseConnector('xero', 'create_contact');
    }).toThrow(ForbiddenError);
  });

  /**
   * Ungranted, unknown and not-offered-by-this-deployment must be indistinguishable.
   * The same anti-enumeration argument as `assertCanStartWorkflow` — and here the thing
   * doing the asking may be a stranger on a public channel, mapping a business's finance
   * stack one refusal at a time.
   */
  it('refuses an unknown connector identically to an ungranted one', async () => {
    const permissions = await permissionsFor();
    const message = (connector: string, operation: string) => {
      try {
        permissions.assertCanUseConnector(connector, operation);
      } catch (error) {
        return (error as Error).message;
      }
      return '';
    };

    expect(message('xero', 'create_contact')).toBe(
      'This agent does not have permission to perform "create_contact" on xero.',
    );
    expect(message('sage', 'create_contact')).toBe(
      'This agent does not have permission to perform "create_contact" on sage.',
    );
    expect(message('xero', 'no_such_operation')).toBe(
      'This agent does not have permission to perform "no_such_operation" on xero.',
    );
  });
});

describe('summariseToolCall', () => {
  it('renders a connector tool from the descriptor, not from its name', () => {
    expect(summariseToolCall(connectorToolName('xero', 'list_invoices'), {})).toBe(
      'List invoices in Xero',
    );
  });

  /**
   * A grant can outlive the operation it names. The summary degrades to something
   * readable rather than to `xero  list reports`, with the doubled space the separator
   * would otherwise leave behind.
   */
  it('degrades readably for an operation no descriptor knows', () => {
    expect(summariseToolCall('xero__list_reports', {})).toBe('list reports in xero');
  });
});
