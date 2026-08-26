import {
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
  type DynamoDBDocumentClient,
} from '@aws-sdk/lib-dynamodb';
import { ConflictError } from '@bmscore/shared';
import {
  TemplateInstallationSchema,
  type TemplateInstallation,
  type TemplateInstallationStatus,
} from '../types.js';

/**
 * Table `template_installations`: PK `organisation_id`, SK `workspace_template`.
 *
 * One row per (organisation, workspace, template). The key is the idempotency mechanism:
 * `claim` is a conditional write, so two clicks on Install race for the same row and
 * exactly one wins.
 *
 * The sort key gained the workspace when templates became workspace-addressed. Keyed on
 * the template alone, Operations installing Maintenance would have collided with Sales'
 * row and been refused as "already installed" — an install it never performed, into a
 * workspace with none of the collections.
 */

/** The sort key. One place builds it, so no caller invents a different separator. */
export function workspaceTemplateKey(workspaceKey: string, templateKey: string): string {
  return `${workspaceKey}#${templateKey}`;
}
export class TemplateInstallationsRepository {
  constructor(
    private readonly client: DynamoDBDocumentClient,
    private readonly tableName: string,
  ) {}

  async get(
    organisationId: string,
    workspaceKey: string,
    templateKey: string,
  ): Promise<TemplateInstallation | undefined> {
    const result = await this.client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: {
          organisation_id: organisationId,
          workspace_template: workspaceTemplateKey(workspaceKey, templateKey),
        },
        ConsistentRead: true,
      }),
    );
    return result.Item ? TemplateInstallationSchema.parse(result.Item) : undefined;
  }

  async listForOrganisation(organisationId: string): Promise<TemplateInstallation[]> {
    const result = await this.client.send(
      new QueryCommand({
        TableName: this.tableName,
        KeyConditionExpression: '#organisation_id = :organisation_id',
        ExpressionAttributeNames: { '#organisation_id': 'organisation_id' },
        ExpressionAttributeValues: { ':organisation_id': organisationId },
      }),
    );
    return (result.Items ?? []).map((item) => TemplateInstallationSchema.parse(item));
  }

  /**
   * Marks a template as installing, refusing if it is already installed or in flight.
   *
   * The condition is what makes a double-click safe: a second concurrent request fails
   * here rather than starting a second installation. A previously *failed* row is
   * allowed through, because retrying a failure is exactly what an operator wants —
   * and `TemplateInstaller` is idempotent, so a partial first attempt converges.
   */
  async claim(input: {
    organisationId: string;
    workspaceKey: string;
    templateKey: string;
    requestedBy: string;
    now?: string;
  }): Promise<TemplateInstallation> {
    const now = input.now ?? new Date().toISOString();
    const entry: TemplateInstallation = TemplateInstallationSchema.parse({
      organisation_id: input.organisationId,
      workspace_template: workspaceTemplateKey(input.workspaceKey, input.templateKey),
      workspace_key: input.workspaceKey,
      template_key: input.templateKey,
      status: 'installing',
      requested_by: input.requestedBy,
      created_at: now,
      updated_at: now,
    });

    try {
      await this.client.send(
        new PutCommand({
          TableName: this.tableName,
          Item: entry,
          ConditionExpression:
            'attribute_not_exists(organisation_id) OR #status = :failed',
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: { ':failed': 'failed' },
        }),
      );
    } catch (error) {
      if ((error as { name?: string }).name === 'ConditionalCheckFailedException') {
        throw new ConflictError(
          `Template "${input.templateKey}" is already installed in this workspace, ` +
            'or is currently installing.',
        );
      }
      throw error;
    }

    return entry;
  }

  async setStatus(
    organisationId: string,
    workspaceKey: string,
    templateKey: string,
    status: TemplateInstallationStatus,
    details: { error?: string; executionArn?: string } = {},
  ): Promise<void> {
    const sets = ['#status = :status', 'updated_at = :now'];
    const names: Record<string, string> = { '#status': 'status' };
    const values: Record<string, unknown> = {
      ':status': status,
      ':now': new Date().toISOString(),
    };

    if (details.error !== undefined) {
      sets.push('#error = :error');
      names['#error'] = 'error';
      // DynamoDB has a 400KB item limit and a stack trace can be long; the useful part
      // is the head of the message.
      values[':error'] = details.error.slice(0, 1000);
    }
    if (details.executionArn !== undefined) {
      sets.push('execution_arn = :execution_arn');
      values[':execution_arn'] = details.executionArn;
    }

    await this.client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: {
          organisation_id: organisationId,
          workspace_template: workspaceTemplateKey(workspaceKey, templateKey),
        },
        UpdateExpression: `SET ${sets.join(', ')}`,
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: values,
        ConditionExpression: 'attribute_exists(organisation_id)',
      }),
    );
  }
}
