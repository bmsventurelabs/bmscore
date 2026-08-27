/**
 * Operator CLI: write an identity projection row for every existing Cognito user.
 *
 *   BMSCORE_STAGE=dev pnpm users:backfill [--dry-run] [--force]
 *
 * The PostConfirmation trigger projects every account confirmed from now on. Accounts
 * that existed before it was deployed have no row, and nothing else would ever create
 * one until each of those people next called `GET /api/me` — which self-heals their own
 * profile but does nothing for *other people's* screens, where their name is precisely
 * what is missing. This walks the pool once and closes that gap.
 *
 * **A script rather than an API route, for the same reason `plan:change` is one.** It
 * needs `ListUsers`, which is authority over the whole user pool, and §2.11 declines to
 * invent a platform-operator identity as a side effect of a feature. Keeping it here
 * means the admin permission lives in an operator's own credentials — the API task
 * still holds none, which is the decision the roadmap's §1 records.
 *
 * Idempotent, and non-destructive by default: an account that already has a row is left
 * alone, because that row may carry preferences and a display name the person has since
 * set through `PATCH /api/me` and Cognito's `name` attribute may be staler than both.
 * `--force` overwrites the identity fields anyway, for the case where Cognito is known
 * to be ahead.
 */
import {
  CognitoIdentityProviderClient,
  ListUserPoolsCommand,
  ListUsersCommand,
  type UserType,
} from '@aws-sdk/client-cognito-identity-provider';
import { ControlPlane, type UserProfile } from '@bmscore/control-plane';
import { createLogger, optionalEnv } from '@bmscore/shared';

const logger = createLogger({ service: 'backfill-user-profiles' });

const STAGE = optionalEnv('BMSCORE_STAGE', 'dev');
const REGION = optionalEnv('AWS_REGION', 'af-south-1');

interface Options {
  dryRun: boolean;
  force: boolean;
}

function parseArgs(argv: string[]): Options {
  const unknown = argv.filter((arg) => !['--dry-run', '--force'].includes(arg));
  if (unknown.length > 0) {
    console.error(
      `usage: pnpm users:backfill [--dry-run] [--force]\nunknown: ${unknown.join(' ')}`,
    );
    process.exit(2);
  }
  return { dryRun: argv.includes('--dry-run'), force: argv.includes('--force') };
}

/**
 * The pool this stage deployed.
 *
 * Discovered by name rather than configured, matching `scripts/lib/cognito-fixtures.ts`
 * — dev pools are recreated whenever the stage is, so a pinned id goes stale silently
 * while a name does not. An explicit `COGNITO_USER_POOL_ID` still wins, which is what
 * makes this usable against a stage whose pool was not named by our convention.
 */
async function resolvePoolId(client: CognitoIdentityProviderClient): Promise<string> {
  const configured = process.env.COGNITO_USER_POOL_ID;
  if (configured) return configured;

  const pools = await client.send(new ListUserPoolsCommand({ MaxResults: 60 }));
  const pool = pools.UserPools?.find((candidate) => candidate.Name === `bmscore-${STAGE}`);
  if (!pool?.Id) {
    throw new Error(
      `No Cognito user pool named bmscore-${STAGE} in ${REGION}. ` +
        'Set COGNITO_USER_POOL_ID to name one explicitly.',
    );
  }
  return pool.Id;
}

/** Every user in the pool, one page at a time — pools outgrow a single response. */
async function* eachUser(
  client: CognitoIdentityProviderClient,
  userPoolId: string,
): AsyncGenerator<UserType> {
  let paginationToken: string | undefined;
  do {
    const page = await client.send(
      new ListUsersCommand({ UserPoolId: userPoolId, Limit: 60, PaginationToken: paginationToken }),
    );
    for (const user of page.Users ?? []) yield user;
    paginationToken = page.PaginationToken;
  } while (paginationToken);
}

function attributesOf(user: UserType): Map<string, string> {
  return new Map(
    (user.Attributes ?? [])
      .filter((attribute) => attribute.Name !== undefined)
      .map((attribute) => [attribute.Name as string, attribute.Value ?? '']),
  );
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const client = new CognitoIdentityProviderClient({ region: REGION });
  const userPoolId = await resolvePoolId(client);
  const controlPlane = ControlPlane.fromEnv();

  logger.info('backfilling user projections', {
    stage: STAGE,
    user_pool_id: userPoolId,
    dry_run: options.dryRun,
    force: options.force,
  });

  let seen = 0;
  let written = 0;
  let skipped = 0;
  let unprojectable = 0;

  for await (const user of eachUser(client, userPoolId)) {
    seen += 1;
    const attributes = attributesOf(user);
    const userId = attributes.get('sub');
    const email = attributes.get('email');

    if (!userId || !email) {
      // Neither should be absent — email is required on this pool and `sub` is assigned
      // by Cognito — so report it rather than passing over it in silence.
      unprojectable += 1;
      logger.warn('cognito user cannot be projected', {
        username: user.Username,
        has_sub: Boolean(userId),
        has_email: Boolean(email),
      });
      continue;
    }

    if (!options.force && (await controlPlane.users.get(userId))) {
      skipped += 1;
      continue;
    }

    const displayName = attributes.get('name')?.trim();
    const now = new Date().toISOString();

    if (options.dryRun) {
      written += 1;
      logger.info('would project', { user_id: userId, email, named: Boolean(displayName) });
      continue;
    }

    // `upsertProfile` rather than `put`: with `--force` this must refresh the identity
    // fields without discarding preferences the person has already chosen.
    const profile: UserProfile = await controlPlane.users.upsertProfile({
      userId,
      email,
      displayName,
      now,
    });
    written += 1;
    logger.info('projected user', {
      user_id: profile.user_id,
      named: profile.display_name !== undefined,
    });
  }

  logger.info('backfill complete', {
    seen,
    written,
    skipped_existing: skipped,
    unprojectable,
    dry_run: options.dryRun,
  });
}

main().catch((error: unknown) => {
  logger.error('backfill failed', { error });
  process.exit(1);
});
