import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import {
  createDynamoDocumentClient,
  resolveTableNames,
  type ControlPlaneTables,
} from './client.js';
import { ApiKeysRepository } from './repositories/api-keys.repository.js';
import { InvitationsRepository } from './repositories/invitations.repository.js';
import { MembershipsRepository } from './repositories/memberships.repository.js';
import { OrganisationsRepository } from './repositories/organisations.repository.js';
import { ProvisioningJobsRepository } from './repositories/provisioning-jobs.repository.js';
import { SharedClustersRepository } from './repositories/shared-clusters.repository.js';
import { ChannelEndpointsRepository } from './repositories/channel-endpoints.repository.js';
import { TemplateInstallationsRepository } from './repositories/template-installations.repository.js';
import { TenantRegistryRepository } from './repositories/tenant-registry.repository.js';
import { TenantUsageDailyRepository } from './repositories/tenant-usage-daily.repository.js';
import { UsersRepository } from './repositories/users.repository.js';

/**
 * One handle carrying every control-plane repository, so callers construct the
 * DynamoDB client once per process instead of per request.
 */
export class ControlPlane {
  readonly organisations: OrganisationsRepository;
  readonly memberships: MembershipsRepository;
  /** The identity projection — who a `user_id` is, never what they may reach. */
  readonly users: UsersRepository;
  /** Pending and spent invitations. Holds token *hashes*, never tokens. */
  readonly invitations: InvitationsRepository;
  /** Programmatic credentials. Also hashes, never tokens. */
  readonly apiKeys: ApiKeysRepository;
  readonly tenantRegistry: TenantRegistryRepository;
  readonly provisioningJobs: ProvisioningJobsRepository;
  readonly tenantUsageDaily: TenantUsageDailyRepository;
  readonly templateInstallations: TemplateInstallationsRepository;
  readonly sharedClusters: SharedClustersRepository;
  readonly channelEndpoints: ChannelEndpointsRepository;

  constructor(
    readonly client: DynamoDBDocumentClient,
    readonly tables: ControlPlaneTables,
  ) {
    this.organisations = new OrganisationsRepository(client, tables.organisations);
    this.memberships = new MembershipsRepository(client, tables.memberships);
    this.users = new UsersRepository(client, tables.users);
    this.invitations = new InvitationsRepository(client, tables.invitations);
    this.apiKeys = new ApiKeysRepository(client, tables.apiKeys);
    this.tenantRegistry = new TenantRegistryRepository(client, tables.tenantRegistry);
    this.provisioningJobs = new ProvisioningJobsRepository(client, tables.provisioningJobs);
    this.tenantUsageDaily = new TenantUsageDailyRepository(client, tables.tenantUsageDaily);
    this.templateInstallations = new TemplateInstallationsRepository(
      client,
      tables.templateInstallations,
    );
    this.sharedClusters = new SharedClustersRepository(client, tables.sharedClusters);
    this.channelEndpoints = new ChannelEndpointsRepository(client, tables.channelEndpoints);
  }

  static fromEnv(env: NodeJS.ProcessEnv = process.env): ControlPlane {
    return new ControlPlane(createDynamoDocumentClient(env), resolveTableNames(env));
  }
}
