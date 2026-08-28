/**
 * Control-plane entity schemas (plan.md §6).
 *
 * DynamoDB holds shared platform routing/identity metadata only. Operational
 * customer data lives exclusively in the tenant's own Aurora cluster and never
 * here (plan.md line 223).
 */
import { z } from 'zod';
import { DEFAULT_PLAN_KEY, InfraModeSchema, PlanKeySchema, PlanStatusSchema } from './plans.js';

/** 26-character lowercase base32, see @bmscore/shared ids.ts. */
const IdSchema = z.string().regex(/^[0-9a-z]{26}$/, 'must be a 26-character bmscore id');
const IsoDateSchema = z.string().datetime();

// ---------------------------------------------------------------------------
// organisations
// ---------------------------------------------------------------------------

/**
 * Per-organisation feature flags.
 *
 * A closed set of named booleans rather than a free-form map, so a flag that no longer
 * exists in the code cannot linger as a string nobody recognises, and a typo in a flag
 * name is a compile error rather than a silently-off feature.
 *
 * **Absent means off**, always. A flag read as `?? false` cannot be accidentally enabled
 * by a missing row, which is the failure mode that matters: the flags here gate things
 * that are unfinished, and defaulting an unfinished feature *on* for a tenant whose row
 * predates it is how a customer finds a half-built screen.
 */
export const FeatureFlagsSchema = z
  .object({
    /** Show the CSV import control on a table. The export half needs no flag. */
    csv_import: z.boolean().optional(),
    /** The security log page. Off until an organisation has enough history to read. */
    security_log: z.boolean().optional(),
    /** Programmatic access. Off by default — a key is a credential, not a convenience. */
    api_keys: z.boolean().optional(),
  })
  .strict();
export type FeatureFlags = z.infer<typeof FeatureFlagsSchema>;

/**
 * What a tenant's own users see instead of the defaults.
 *
 * Deliberately minimal, and deliberately not a theme: a display name and an accent
 * colour, both of which the app already has somewhere to put. Letting a tenant supply
 * CSS or a stylesheet would mean rendering customer-supplied styling in a page that also
 * renders other customers' names — which is a cross-tenant injection surface dressed as
 * a branding feature.
 */
export const BrandingSchema = z
  .object({
    /** Replaces "bmscore" in the sidebar. The organisation's name is shown separately. */
    product_name: z.string().min(1).max(60).optional(),
    /** A hex colour. Validated here so it can never reach a stylesheet as arbitrary text. */
    accent: z
      .string()
      .regex(/^#[0-9a-fA-F]{6}$/, 'must be a hex colour like #1a73e8')
      .optional(),
  })
  .strict();
export type Branding = z.infer<typeof BrandingSchema>;

export const OrganisationSchema = z.object({
  organisation_id: IdSchema,
  name: z.string().min(1).max(200),
  created_by: z.string().min(1),
  /**
   * Flags and branding live on the organisation row rather than in a table of their own.
   *
   * Both are read on *every* page load — the flags decide what renders, the branding
   * decides how — and the organisation row is already fetched on every one of those
   * loads. A separate table would be a second round trip in front of the whole app to
   * hold two small objects.
   */
  features: FeatureFlagsSchema.default({}),
  branding: BrandingSchema.default({}),
  created_at: IsoDateSchema,
  updated_at: IsoDateSchema,
});
export type Organisation = z.infer<typeof OrganisationSchema>;

// ---------------------------------------------------------------------------
// memberships
// ---------------------------------------------------------------------------

/** plan.md §8, line 350. No custom RBAC beyond these three in MVP (§55). */
export const RoleSchema = z.enum(['owner', 'admin', 'member']);
export type Role = z.infer<typeof RoleSchema>;

export const MembershipSchema = z.object({
  /** Cognito `sub`. Users may belong to many organisations (plan.md line 346). */
  user_id: z.string().min(1),
  organisation_id: IdSchema,
  role: RoleSchema,
  email: z.string().email().optional(),
  created_at: IsoDateSchema,
  updated_at: IsoDateSchema,
});
export type Membership = z.infer<typeof MembershipSchema>;

// ---------------------------------------------------------------------------
// invitations
// ---------------------------------------------------------------------------

/**
 * The roles an invitation may carry.
 *
 * `owner` is deliberately absent, and that absence is the design. An organisation gains
 * an owner in exactly two ways — it is created, or ownership is transferred by an owner
 * who is looking at the person they are handing it to. Neither is an email to an address
 * that may not have an account yet. §4 is untouched: still three roles, still one total
 * order; this narrows *who may be invited as what*, not the vocabulary.
 */
export const InvitableRoleSchema = z.enum(['admin', 'member']);
export type InvitableRole = z.infer<typeof InvitableRoleSchema>;

/**
 * Where an invitation is in its life.
 *
 * Expiry is deliberately **not** one of these. A row is `pending` until somebody acts on
 * it, and whether it has expired is decided by comparing `expires_at` at read time — so
 * an expired invitation needs no sweep to reclassify it, and there is no window in which
 * the stored status and the clock disagree.
 */
export const InvitationStatusSchema = z.enum(['pending', 'accepted', 'revoked']);
export type InvitationStatus = z.infer<typeof InvitationStatusSchema>;

/**
 * Table `invitations`: PK `organisation_id`, SK `invitation_id`.
 * GSI `by-token-hash`: PK `token_hash`. GSI `by-email`: PK `email`, SK `organisation_id`.
 *
 * **The token itself is never stored.** `token_hash` is a SHA-256 of it, and the only
 * copy of the plaintext leaves in the email. That is what makes a leaked table dump
 * unable to join anybody's organisation, and it is why `resend` mints a *new* token
 * rather than re-sending the old one: nothing here could recover the old one to send.
 *
 * `email` is stored lowered, for the same reason `users.email` is — a GSI partition key
 * is case-sensitive and a mail address, for this purpose, is not.
 */
export const InvitationSchema = z.object({
  organisation_id: IdSchema,
  invitation_id: IdSchema,
  email: z.string().email(),
  role: InvitableRoleSchema,
  /** SHA-256 of the token, hex. 64 characters, and never the token. */
  token_hash: z.string().regex(/^[0-9a-f]{64}$/, 'must be a sha-256 hex digest'),
  /** The `user_id` who sent it. Rendered through the same projection as everyone else. */
  invited_by: z.string().min(1),
  status: InvitationStatusSchema,
  expires_at: IsoDateSchema,
  created_at: IsoDateSchema,
  updated_at: IsoDateSchema,
  /** Set together, when somebody accepts. `accepted_by` is the account that did. */
  accepted_at: IsoDateSchema.optional(),
  accepted_by: z.string().min(1).optional(),
  revoked_at: IsoDateSchema.optional(),
  revoked_by: z.string().min(1).optional(),
});
export type Invitation = z.infer<typeof InvitationSchema>;

// ---------------------------------------------------------------------------
// users — the identity projection
// ---------------------------------------------------------------------------

/**
 * Per-user settings. Every field optional, and absence means "the client decides".
 *
 * Stored here rather than in Cognito because these are the platform's own settings, not
 * identity: Cognito owns what proves who you are (email, password, MFA), and a custom
 * attribute per preference would need a user-pool schema change — which is one-way, as
 * Cognito custom attributes can never be removed — every time a new one is wanted.
 *
 * Nothing reads these yet. They are written by `PATCH /api/me` and are where Stage 5's
 * appearance and locale controls put their answers; declaring the shape now is what
 * stops that stage from being a schema change as well as a UI one.
 */
export const UserPreferencesSchema = z
  .object({
    theme: z.enum(['system', 'light', 'dark']).optional(),
    /** BCP 47, e.g. `en-ZA`. */
    locale: z.string().min(2).max(35).optional(),
    /**
     * IANA zone, e.g. `Africa/Johannesburg`.
     *
     * **Applies to instants, never to calendar dates.** §3 records why: a `DATE` column
     * is cast to text in SQL because node-postgres parses it at local midnight, so
     * `2025-03-01` arrives as the string `2025-03-01`. Handing that string to anything
     * timezone-aware re-introduces the exact bug the cast was added to remove, one
     * layer up. A `date` is formatted by rearranging its parts; a `datetime` is
     * formatted in this zone.
     */
    timezone: z.string().min(1).max(64).optional(),
    date_format: z.enum(['iso', 'day_first', 'month_first']).optional(),
    /**
     * Which emails this person wants. Absent means "not chosen", which every reader
     * treats as on — a notification preference nobody has visited should not silently
     * mute an approval request.
     *
     * Stage 7 owns the notification centre and is what will read these. Declaring them
     * with the rest of the preferences means that stage adds senders rather than a
     * schema, exactly as `organisation.invitation` was declared a stage early.
     */
    notifications: z
      .object({
        approvals: z.boolean().optional(),
        workflow_failures: z.boolean().optional(),
        membership_changes: z.boolean().optional(),
        product_updates: z.boolean().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

/**
 * What this person has agreed to, and when.
 *
 * On the profile rather than in a table of its own because the question is only ever
 * asked about one person at a time — "has this user accepted the current terms?" — and a
 * table would be a join to answer it on every page load.
 *
 * **The version matters more than the boolean.** Terms change, and "they accepted"
 * without saying *what* is worth nothing at the moment somebody asks. Recording the
 * version means a change to the terms re-prompts by comparing two strings, with no
 * migration and no flag to reset.
 *
 * Cookie consent is here for the same reason and with one honest caveat: a signed-out
 * visitor has no profile, so their choice can only live in a cookie. This is where it is
 * remembered *once they have an account*, so it follows them to their next browser
 * rather than being asked again on every device.
 */
export const ComplianceSchema = z
  .object({
    /** The terms version accepted, e.g. `2026-08-01`. Absent means never accepted. */
    terms_version: z.string().min(1).max(32).optional(),
    terms_accepted_at: IsoDateSchema.optional(),
    /**
     * Non-essential cookies. Absent means not asked; `false` means asked and declined.
     *
     * The distinction is the whole point — a platform that cannot tell "declined" from
     * "not asked yet" either nags somebody who already said no, or treats silence as
     * consent, and the second is the one regulators care about.
     */
    analytics_cookies: z.boolean().optional(),
    cookies_decided_at: IsoDateSchema.optional(),
  })
  .strict();
export type Compliance = z.infer<typeof ComplianceSchema>;
export type UserPreferences = z.infer<typeof UserPreferencesSchema>;

/**
 * Table `users`: PK `user_id`, GSI `by-email`.
 *
 * A **projection** of Cognito, not a second source of truth. Cognito remains the only
 * place a credential lives (plan.md line 368); this holds the parts of a person that
 * have to be readable to render a screen — a display name beside an audit row, a member
 * list, a `user` field cell — without every such render becoming an `AdminGetUser`.
 *
 * That distinction decides the write paths. A PostConfirmation trigger writes the row at
 * registration, and `PATCH /api/me` writes Cognito first and this second, so the
 * projection can only ever lag; it can never hold a name Cognito rejected. Reading a
 * stale display name is a cosmetic fault. Treating this table as authorisation would not
 * be, which is why it holds no role and no organisation — those live in `memberships`
 * and are the only thing §1.3 lets turn an id into access.
 *
 * `email` is duplicated from `memberships` deliberately: that copy is per organisation
 * and written at join time, this one is per person and follows the account.
 */
export const UserProfileSchema = z.object({
  /** Cognito `sub`, the same identifier `memberships` partitions on. */
  user_id: z.string().min(1),
  email: z.string().email(),
  /**
   * Cognito's `name` standard attribute, which the register form has always collected
   * and nothing has ever been able to read back. Optional because a user created by any
   * path that does not ask for one still has to have a row.
   */
  display_name: z.string().min(1).max(120).optional(),
  preferences: UserPreferencesSchema.default({}),
  /**
   * Terms acceptance and cookie choice.
   *
   * Separate from `preferences` deliberately: a preference is something a person may
   * change freely and nothing depends on, while these are a **record that something
   * happened** — and `PATCH /api/me` replaces preferences wholesale, which would
   * silently erase an acceptance if the two shared a field.
   */
  compliance: ComplianceSchema.default({}),
  created_at: IsoDateSchema,
  updated_at: IsoDateSchema,
});
export type UserProfile = z.infer<typeof UserProfileSchema>;

// ---------------------------------------------------------------------------
// tenant_registry
// ---------------------------------------------------------------------------

/** plan.md lines 272-281. */
export const TenantStatusSchema = z.enum([
  'provisioning',
  'active',
  'suspended',
  'failed',
  'deleting',
  'deleted',
]);
export type TenantStatus = z.infer<typeof TenantStatusSchema>;

/** plan.md §10, lines 449-453. Conceptual tiers; ACU values are deliberately not fixed here. */
export const CapacityPolicySchema = z.enum(['economy', 'standard', 'enterprise']);
export type CapacityPolicy = z.infer<typeof CapacityPolicySchema>;

/**
 * plan.md lines 244-269.
 *
 * Fields describing physical infrastructure are optional because a row is written
 * at `provisioning` time, before the cluster exists, and filled in as the Step
 * Functions workflow progresses. `runtime_secret_arn` is a *reference* — the
 * password itself is never stored here (line 283).
 */
export const TenantRegistryEntrySchema = z.object({
  tenant_id: IdSchema,
  organisation_id: IdSchema,

  aws_region: z.string().min(1),

  cluster_identifier: z.string().min(1),
  cluster_arn: z.string().min(1).optional(),
  writer_endpoint: z.string().min(1).optional(),

  database_name: z.string().min(1),
  runtime_secret_arn: z.string().min(1).optional(),

  s3_bucket: z.string().min(1),

  engine_version: z.string().min(1).optional(),

  capacity_policy: CapacityPolicySchema,

  /**
   * Whether this tenant owns its Aurora cluster or shares one.
   *
   * Defaulted rather than required so that a registry row written before plans existed
   * still parses — and it defaults to `dedicated`, which is what those rows actually
   * are. `cluster_identifier` needs no uniqueness relaxation to support `shared`: it was
   * never unique, and the "a second cluster per org is unrepresentable" property the
   * registry's partition key gives us is about one org holding two clusters, not about
   * one cluster serving many orgs.
   */
  infra_mode: InfraModeSchema.default('dedicated'),

  plan_key: PlanKeySchema.default(DEFAULT_PLAN_KEY),
  plan_status: PlanStatusSchema.default('active'),

  /** Which `shared_clusters` row this tenant sits on. Absent when `infra_mode` is dedicated. */
  shared_cluster_id: z.string().min(1).optional(),

  schema_version: z.number().int().nonnegative(),

  status: TenantStatusSchema,

  /**
   * Reserved for future horizontal partitioning of the control plane across
   * cells. Every Phase 1 tenant lands in the single default cell.
   */
  cell_id: z.string().min(1),

  created_at: IsoDateSchema,
  updated_at: IsoDateSchema,
});
export type TenantRegistryEntry = z.infer<typeof TenantRegistryEntrySchema>;

/**
 * An `active` tenant must have every physical attribute populated — this is what
 * TenantRuntime hands to the connection manager, so a partially provisioned row
 * reaching `active` is a bug we want surfaced loudly rather than a null deref later.
 */
export const ActiveTenantRegistryEntrySchema = TenantRegistryEntrySchema.extend({
  status: z.literal('active'),
  cluster_arn: z.string().min(1),
  writer_endpoint: z.string().min(1),
  runtime_secret_arn: z.string().min(1),
  engine_version: z.string().min(1),
});
export type ActiveTenantRegistryEntry = z.infer<typeof ActiveTenantRegistryEntrySchema>;

// ---------------------------------------------------------------------------
// shared_clusters
// ---------------------------------------------------------------------------

/**
 * An Aurora cluster hosting many tenants' databases at once.
 *
 * `full` is an operator-set stop sign — "place no new tenants here" — and exists so the
 * placement decision has somewhere to look before a cluster is actually in trouble. It
 * does not affect tenants already resident.
 */
export const SharedClusterStatusSchema = z.enum(['provisioning', 'active', 'full', 'deleting']);
export type SharedClusterStatus = z.infer<typeof SharedClusterStatusSchema>;

/**
 * Platform infrastructure, not tenant infrastructure: bootstrapped once by
 * `scripts/provision-shared-cluster.ts` rather than created per organisation at runtime,
 * and it outlives every tenant placed on it.
 *
 * A table with one row today. plan.md line 2036 keeps one shared VPC rather than one per
 * customer for the same reason this is a table rather than an environment variable —
 * the shape has to admit a second one without a redesign, even when only one exists.
 *
 * `master_secret_arn` is the RDS-managed master credential, needed to create each new
 * tenant's database and role. Like the tenant registry, this stores a *reference* and
 * never a password (plan.md line 283).
 */
export const SharedClusterSchema = z.object({
  shared_cluster_id: z.string().min(1),

  aws_region: z.string().min(1),

  cluster_identifier: z.string().min(1),
  cluster_arn: z.string().min(1).optional(),
  writer_endpoint: z.string().min(1).optional(),
  port: z.number().int().positive().default(5432),

  master_secret_arn: z.string().min(1).optional(),

  /**
   * Database the master user connects to in order to create each new tenant's database.
   * `CREATE DATABASE` cannot run from inside the database being created, and on a shared
   * cluster there is no tenant database to connect to yet.
   */
  admin_database: z.string().min(1).default('postgres'),

  engine_version: z.string().min(1).optional(),
  capacity_policy: CapacityPolicySchema,

  status: SharedClusterStatusSchema,

  /**
   * Advisory, not a constraint. Maintained by the placement and cutover paths so an
   * operator can see occupancy at a glance; the authoritative answer is the registry
   * itself, via `TenantRegistryRepository.listOnSharedCluster`, when the number actually
   * has to be right.
   */
  tenant_count: z.number().int().nonnegative().default(0),

  created_at: IsoDateSchema,
  updated_at: IsoDateSchema,
});
export type SharedCluster = z.infer<typeof SharedClusterSchema>;

/** A shared cluster a tenant can actually be placed on and connected to. */
export const ReadySharedClusterSchema = SharedClusterSchema.extend({
  cluster_arn: z.string().min(1),
  writer_endpoint: z.string().min(1),
  master_secret_arn: z.string().min(1),
  engine_version: z.string().min(1),
});
export type ReadySharedCluster = z.infer<typeof ReadySharedClusterSchema>;

// ---------------------------------------------------------------------------
// provisioning_jobs
// ---------------------------------------------------------------------------

/** Ordered steps of the workflow in plan.md §9 (lines 379-405). */
export const ProvisioningStepSchema = z.enum([
  'created',
  'creating_cluster',
  'creating_writer',
  'waiting_for_available',
  'creating_credentials',
  'creating_app_role',
  'running_migrations',
  'initialising_langgraph',
  'creating_file_storage',
  'installing_template',
  'storing_registry',
  'completed',
  'failed',
]);
export type ProvisioningStep = z.infer<typeof ProvisioningStepSchema>;

export const ProvisioningJobSchema = z.object({
  provisioning_job_id: IdSchema,
  organisation_id: IdSchema,
  tenant_id: IdSchema,
  current_step: ProvisioningStepSchema,
  /** Physical ids created so far, used to make replayed steps idempotent (line 419). */
  resource_ids: z.record(z.string(), z.string()),
  attempt: z.number().int().positive(),
  error: z.string().optional(),
  execution_arn: z.string().optional(),
  created_at: IsoDateSchema,
  updated_at: IsoDateSchema,
});
export type ProvisioningJob = z.infer<typeof ProvisioningJobSchema>;

// ---------------------------------------------------------------------------
// template_installations (Phase 5)
// ---------------------------------------------------------------------------

/**
 * Which starter templates an organisation has installed, and how that went.
 *
 * Control-plane rather than tenant data because it is asked *about* a tenant from
 * outside it: the browse-and-install screen renders install state for an organisation
 * whose database may be paused, and an install that failed before the tenant was
 * reachable still has to be reportable. No customer operational data lives here
 * (plan.md line 230).
 *
 * Absence of a row means "not installed" — there is deliberately no `not_installed`
 * status, so the catalog never has to be back-filled when a template is added.
 */
export const TemplateInstallationStatusSchema = z.enum(['installing', 'installed', 'failed']);
export type TemplateInstallationStatus = z.infer<typeof TemplateInstallationStatusSchema>;

export const TemplateInstallationSchema = z.object({
  organisation_id: IdSchema,
  /**
   * The sort key: `<workspace_key>#<template_key>`.
   *
   * Composite because a template is installed into a *workspace*, not an organisation —
   * Sales and Operations may each install Maintenance, and each install is its own
   * lifecycle with its own status. Keyed on `template_key` alone, the second workspace's
   * install would collide with the first's row and be refused as "already installed".
   *
   * The two halves are also stored separately below, so nothing has to parse this back
   * apart to render a screen. This is the key; those are the data.
   */
  workspace_template: z.string().min(1).max(160),
  workspace_key: z.string().min(1).max(80),
  template_key: z.string().min(1).max(64),
  status: TemplateInstallationStatusSchema,
  /** The user who asked for it — an install is always someone's deliberate action. */
  requested_by: z.string().min(1),
  execution_arn: z.string().optional(),
  error: z.string().optional(),
  created_at: IsoDateSchema,
  updated_at: IsoDateSchema,
});
export type TemplateInstallation = z.infer<typeof TemplateInstallationSchema>;

// ---------------------------------------------------------------------------
// tenant_usage_daily — table exists in Phase 1; metering is written in Phase 5.
// ---------------------------------------------------------------------------

export const TenantUsageDailySchema = z.object({
  organisation_id: IdSchema,
  /** `YYYY-MM-DD` in UTC. */
  usage_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  agent_runs: z.number().int().nonnegative().default(0),
  workflow_runs: z.number().int().nonnegative().default(0),
  records_written: z.number().int().nonnegative().default(0),
  /**
   * A point-in-time gauge, not a daily delta: total bytes the tenant is storing as of
   * the last sweep. Every other counter here is "since midnight UTC".
   */
  storage_bytes: z.number().int().nonnegative().default(0),
  /**
   * plan.md §49 line 1901. `core.agent_runs` has captured these per run since Phase 3
   * — migration 0004's `agent_runs_started_idx` exists specifically so this rollup can
   * sweep by time — so aggregating them costs two integers and no new source.
   *
   * `record reads` and `API requests` from the same list are deliberately absent:
   * `core.audit_events` records mutations only, and nothing counts requests, so there
   * is no source to aggregate. Instrumenting for them is its own piece of work.
   */
  input_tokens: z.number().int().nonnegative().default(0),
  output_tokens: z.number().int().nonnegative().default(0),
  updated_at: IsoDateSchema,
});
export type TenantUsageDaily = z.infer<typeof TenantUsageDailySchema>;
