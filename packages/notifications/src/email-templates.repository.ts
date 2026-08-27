/**
 * Table `email-templates`: PK `template_key`.
 *
 * Lives in this package rather than on the `ControlPlane` handle, and that is a
 * deliberate boundary: the one thing that reads this table at delivery time is the
 * email sender, which runs **outside the VPC** and has no business carrying a client for
 * the tenant registry, the memberships table or anything else `ControlPlane` bundles.
 * Keeping the repository here lets `apps/email-sender` depend on `@bmscore/notifications`
 * and nothing wider.
 *
 * The table itself is still control-plane infrastructure, declared in
 * `ControlPlaneStack` beside every other table. Where the CDK construct lives and where
 * the client lives are different questions.
 */
import {
  DynamoDBClient,
  type DynamoDBClientConfig,
} from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  ScanCommand,
} from '@aws-sdk/lib-dynamodb';
import { controlPlaneTableName, optionalEnv, type Logger } from '@bmscore/shared';
import { getEmailTemplateDefinition, toEmailTemplate } from './definitions/index.js';
import { EmailTemplateSchema, type EmailTemplate, type EmailTemplateKey } from './types.js';

export function resolveEmailTableNames(env: NodeJS.ProcessEnv = process.env): {
  emailTemplates: string;
  emailLog: string;
} {
  const stage = optionalEnv('BMSCORE_STAGE', 'dev', env);
  return {
    emailTemplates: optionalEnv(
      'CONTROL_PLANE_TABLE_EMAIL_TEMPLATES',
      controlPlaneTableName(stage, 'email-templates'),
      env,
    ),
    emailLog: optionalEnv(
      'CONTROL_PLANE_TABLE_EMAIL_LOG',
      controlPlaneTableName(stage, 'email-log'),
      env,
    ),
  };
}

/**
 * A document client, pointed at DynamoDB Local when one is configured.
 *
 * Duplicated from `@bmscore/control-plane`'s rather than imported, so this package does
 * not pull the whole control plane in behind one helper — see the note at the top.
 */
export function createEmailDocumentClient(
  env: NodeJS.ProcessEnv = process.env,
): DynamoDBDocumentClient {
  const endpoint = env.DYNAMODB_ENDPOINT;
  const config: DynamoDBClientConfig = {
    region: optionalEnv('AWS_REGION', 'af-south-1', env),
    ...(endpoint
      ? {
          endpoint,
          credentials: {
            accessKeyId: optionalEnv('AWS_ACCESS_KEY_ID', 'local', env),
            secretAccessKey: optionalEnv('AWS_SECRET_ACCESS_KEY', 'local', env),
          },
        }
      : {}),
  };

  return DynamoDBDocumentClient.from(new DynamoDBClient(config), {
    marshallOptions: { removeUndefinedValues: true },
  });
}

export class EmailTemplatesRepository {
  constructor(
    private readonly client: DynamoDBDocumentClient,
    private readonly tableName: string,
    private readonly logger?: Logger,
  ) {}

  async get(templateKey: string): Promise<EmailTemplate | undefined> {
    const result = await this.client.send(
      new GetCommand({ TableName: this.tableName, Key: { template_key: templateKey } }),
    );
    return result.Item ? EmailTemplateSchema.parse(result.Item) : undefined;
  }

  /**
   * The template to send with — the stored row, or the shipped default.
   *
   * **Never throws for a missing row, and never returns undefined.** This is the whole
   * contract: a deployment that has not been seeded, or a row somebody deleted from the
   * console, must still send mail. A verification email that silently never arrives is
   * indistinguishable from a provider outage, and is diagnosed nowhere near the missing
   * row that caused it.
   *
   * A row that fails to *parse* is treated the same way and logged loudly. That is the
   * one case where falling back hides a real fault — but the alternative is refusing to
   * send, and the fault is recorded either way.
   */
  async resolve(templateKey: EmailTemplateKey): Promise<EmailTemplate> {
    const definition = getEmailTemplateDefinition(templateKey);

    try {
      const stored = await this.get(templateKey);
      if (stored) return stored;
      this.logger?.info('no stored email template; using the shipped default', {
        template_key: templateKey,
      });
    } catch (error) {
      this.logger?.error('could not read the email template; using the shipped default', {
        template_key: templateKey,
        error,
      });
    }

    return toEmailTemplate(definition, new Date().toISOString());
  }

  async put(template: EmailTemplate): Promise<EmailTemplate> {
    const parsed = EmailTemplateSchema.parse(template);
    await this.client.send(new PutCommand({ TableName: this.tableName, Item: parsed }));
    return parsed;
  }

  /**
   * Every stored template.
   *
   * A Scan, and correctly so: the table holds one row per template the platform ships —
   * four today — and a Query would need a partition key that exists only to avoid a scan
   * over a table that will never need paginating.
   */
  async listStored(): Promise<EmailTemplate[]> {
    const result = await this.client.send(new ScanCommand({ TableName: this.tableName }));
    return (result.Items ?? []).map((item) => EmailTemplateSchema.parse(item));
  }
}
