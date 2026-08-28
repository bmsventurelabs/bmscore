import type { Metadata } from 'next';
import { Card, Stack, Text } from '@chakra-ui/react';
import { PageHeader } from '@/components/page-header';

export const metadata: Metadata = { title: 'Privacy · bmscore' };

/**
 * What the platform actually does with data, written from the architecture rather than
 * from a template.
 *
 * Every claim here is one the code makes true and a reader could check: the isolation
 * model, the fourteen-day windows, the erasure treatment. A privacy page that describes
 * a generic SaaS would be worse than none, because it would be wrong in the specifics
 * that matter — and those specifics are this platform's actual selling point.
 *
 * **This is not a DPA.** A data processing agreement is a contract between two
 * companies, with liability, sub-processor lists and jurisdiction in it. It has to be
 * drafted by somebody qualified to sign it, and writing a plausible-looking one here
 * would be worse than not having one.
 */
export default function PrivacyPage() {
  return (
    <Stack gap={6}>
      <PageHeader
        title="Privacy"
        description="What is stored, where it lives, and how long it stays."
      />

      <Card.Root>
        <Card.Header>
          <Card.Title fontSize="md">Where your data lives</Card.Title>
        </Card.Header>
        <Card.Body>
          <Stack gap={3} fontSize="sm" color="fg.muted">
            <Text>
              Each organisation gets its own database, its own login role and its own storage
              bucket. Isolation is enforced by PostgreSQL — a role that can reach exactly one
              database — rather than by a filter in application code, so no bug in this app can
              show one organisation another&apos;s records.
            </Text>
            <Text>
              A small amount of routing and identity metadata is shared: which organisations
              exist, who belongs to which, and your name and email. Operational data — your
              records, files, automations and their history — is never in that shared store.
            </Text>
          </Stack>
        </Card.Body>
      </Card.Root>

      <Card.Root>
        <Card.Header>
          <Card.Title fontSize="md">How long things are kept</Card.Title>
        </Card.Header>
        <Card.Body>
          <Stack gap={3} fontSize="sm" color="fg.muted">
            <Text>
              Deleted records, tables and fields go to the trash and can be restored for{' '}
              <strong>14 days</strong>, after which they are destroyed. Database backups and
              previous file versions are kept for the same 14 days, deliberately — a shorter
              trash than backup window would mean something purged from the trash was still
              recoverable from a backup.
            </Text>
            <Text>
              The security log is kept indefinitely. It records what happened rather than
              personal detail, and it is the record that lets anybody — including you — check
              what was done with data in your organisation.
            </Text>
          </Stack>
        </Card.Body>
      </Card.Root>

      <Card.Root>
        <Card.Header>
          <Card.Title fontSize="md">Getting your data, and getting it removed</Card.Title>
        </Card.Header>
        <Card.Body>
          <Stack gap={3} fontSize="sm" color="fg.muted">
            <Text>
              An owner or administrator can export an organisation&apos;s whole contents as JSON
              from its settings, and any table as CSV from the table itself. Nothing is
              withheld from those exports.
            </Text>
            <Text>
              Erasure removes your account, your profile, your memberships and your name from
              every record you touched. Two things deliberately survive, and it is worth being
              plain about them: the <strong>records themselves</strong>, which belong to the
              organisation rather than to you and which it has its own obligations over; and
              the <strong>security log</strong>, in which your identity is replaced by an
              irreversible pseudonym so the log still shows what happened without showing who.
            </Text>
            <Text>
              Erasure runs across every organisation you have ever belonged to, so it is
              performed by an operator rather than by a button — ask, and you will get a written
              account of exactly what was removed and what remained.
            </Text>
          </Stack>
        </Card.Body>
      </Card.Root>

      <Card.Root>
        <Card.Header>
          <Card.Title fontSize="md">Cookies</Card.Title>
        </Card.Header>
        <Card.Body>
          <Stack gap={3} fontSize="sm" color="fg.muted">
            <Text>
              Four, all essential: your access and refresh tokens, which keep you signed in;
              which organisation and workspace you were last looking at; and your email address
              for the account menu. All are server-side only and cannot be read by scripts in
              your browser.
            </Text>
            <Text>There are currently no analytics or advertising cookies.</Text>
          </Stack>
        </Card.Body>
      </Card.Root>
    </Stack>
  );
}
