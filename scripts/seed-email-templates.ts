/**
 * Operator CLI: write the shipped email templates into the `email-templates` table.
 *
 *   BMSCORE_STAGE=dev pnpm email:seed-templates [--force] [--dry-run]
 *
 * Seeding is a **convenience, not a prerequisite**. `EmailTemplatesRepository.resolve`
 * falls back to the code definition when a row is missing, so a stage that has never run
 * this still sends correctly-worded mail. What the rows buy is something to *edit*:
 * until one exists there is nothing in the control plane for an operator to change.
 *
 * Non-destructive by default. An existing row is somebody's edited wording, and a
 * re-seed that silently reverted it would be the worst possible behaviour for a command
 * people run after every deployment. `--force` overwrites, for reverting to the shipped
 * text on purpose.
 */
import {
  EmailTemplatesRepository,
  createEmailDocumentClient,
  listEmailTemplateDefinitions,
  resolveEmailTableNames,
  toEmailTemplate,
} from '@bmscore/notifications';
import { createLogger, optionalEnv } from '@bmscore/shared';

const logger = createLogger({ service: 'seed-email-templates' });

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const unknown = argv.filter((arg) => !['--force', '--dry-run'].includes(arg));
  if (unknown.length > 0) {
    console.error(
      `usage: pnpm email:seed-templates [--force] [--dry-run]\nunknown: ${unknown.join(' ')}`,
    );
    process.exit(2);
  }

  const force = argv.includes('--force');
  const dryRun = argv.includes('--dry-run');
  const stage = optionalEnv('BMSCORE_STAGE', 'dev');
  const tables = resolveEmailTableNames();
  const repository = new EmailTemplatesRepository(
    createEmailDocumentClient(),
    tables.emailTemplates,
    logger,
  );

  logger.info('seeding email templates', { stage, table: tables.emailTemplates, force, dryRun });

  const now = new Date().toISOString();
  let written = 0;
  let kept = 0;

  for (const definition of listEmailTemplateDefinitions()) {
    const existing = await repository.get(definition.key);

    if (existing && !force) {
      kept += 1;
      logger.info('template already present; leaving it alone', {
        template_key: definition.key,
        edited_by: existing.updated_by ?? '(never edited)',
      });
      continue;
    }

    if (dryRun) {
      written += 1;
      logger.info('would write template', { template_key: definition.key });
      continue;
    }

    // `created_at` is preserved on a forced overwrite: the row is the same template
    // reverted, not a new one, and resetting it would lose when it first appeared.
    const row = toEmailTemplate(definition, now);
    await repository.put(existing ? { ...row, created_at: existing.created_at } : row);
    written += 1;
    logger.info('wrote template', { template_key: definition.key });
  }

  logger.info('seeding complete', { written, kept_existing: kept, dry_run: dryRun });
}

main().catch((error: unknown) => {
  logger.error('seeding failed', { error });
  process.exit(1);
});
