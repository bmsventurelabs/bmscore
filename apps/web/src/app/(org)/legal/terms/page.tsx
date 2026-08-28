import type { Metadata } from 'next';
import { Card, Stack, Text } from '@chakra-ui/react';
import { PageHeader } from '@/components/page-header';
import { CURRENT_TERMS_VERSION } from '@/lib/terms';

export const metadata: Metadata = { title: 'Terms · bmscore' };

/**
 * The terms, and the version somebody's acceptance is recorded against.
 *
 * The version is imported from the same constant the acceptance is written with, rather
 * than typed here — two copies of it would let the page show one version while
 * recording another, which is precisely the fact an acceptance record exists to pin.
 *
 * The text is a placeholder and says so. Fabricating terms of service that read like a
 * real contract would be worse than an obvious placeholder: somebody would ship it.
 */
export default function TermsPage() {
  return (
    <Stack gap={6}>
      <PageHeader title="Terms of service" description={`Version ${CURRENT_TERMS_VERSION}`} />

      <Card.Root>
        <Card.Body>
          <Stack gap={3} fontSize="sm" color="fg.muted">
            <Text fontWeight="medium" color="fg">
              These terms have not been drafted yet.
            </Text>
            <Text>
              The mechanism around them is real: your acceptance is recorded against a version,
              and changing that version asks everybody again. The words are not — they need a
              lawyer, and a plausible-looking placeholder would be more dangerous than an
              obvious one, because somebody would rely on it.
            </Text>
            <Text>
              The same applies to a data processing agreement, which is a contract rather than a
              page and has to be drafted and signed rather than published.
            </Text>
          </Stack>
        </Card.Body>
      </Card.Root>
    </Stack>
  );
}
