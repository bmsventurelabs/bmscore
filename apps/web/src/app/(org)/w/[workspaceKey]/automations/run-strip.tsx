'use client';

import NextLink from 'next/link';
import { Box, Flex, Icon, Link as ChakraLink, Stack, Text } from '@chakra-ui/react';
import { LuArrowRight, LuTriangleAlert } from 'react-icons/lu';
import { StatusBadge } from '@/components/status-badge';
import { useDisplayPreferences } from '@/components/display-preferences';
import { formatInstant } from '@/lib/format';
import type { WorkflowRunView } from '@/lib/server/api';

/**
 * What this automation has actually done, along the bottom of the canvas.
 *
 * ## Why the failure is not just another badge
 *
 * This was a horizontal run of status chips with timestamps — which is fine for
 * *succeeded*, and useless for *failed*. A red chip says something went wrong and takes
 * the one thing the person needs, the reason, and puts it behind a navigation they have
 * to guess at. A failed run is not a status, it is a problem with a message attached, and
 * the message is the difference between fixing it and filing a ticket.
 *
 * So the most recent failure is promoted out of the row: its error is shown in full, with
 * a link to the run. Everything else stays a chip, because everything else is genuinely
 * just a status.
 *
 * The error text comes from the run row, which is whatever the worker recorded. It is not
 * translated or tidied here — a message we rewrote would be one more thing between the
 * person and the log line that will actually tell them what happened.
 */
export function RunStrip({
  runs,
  workspaceKey,
}: {
  runs: WorkflowRunView[];
  workspaceKey: string;
}) {
  const preferences = useDisplayPreferences();
  if (runs.length === 0) return null;

  const activity = (runId: number) => `/activity/${encodeURIComponent(workspaceKey)}/${runId}`;

  // The newest failure, not merely the newest run: a failure two runs back is still the
  // thing to look at if nothing has succeeded since in a way that explains it.
  const failure = runs.find((run) => run.status === 'failed');
  const latest = runs[0]!;

  return (
    <Box flexShrink={0} borderTopWidth="1px" borderColor="border" bg="bg.panel">
      {failure ? (
        <Flex
          align="flex-start"
          gap={2.5}
          px={4}
          py={2.5}
          borderBottomWidth={runs.length > 1 ? '1px' : 0}
          borderColor="border"
          bg="bg.subtle"
        >
          <Icon asChild boxSize={4} color="status.error" mt={0.5} flexShrink={0}>
            <LuTriangleAlert />
          </Icon>
          <Stack gap={0.5} minW={0} flex="1">
            <Text fontSize="sm" fontWeight="medium">
              {failure === latest ? 'The last run failed' : 'A recent run failed'}
              <Text as="span" fontWeight="normal" color="fg.muted">
                {' · '}
                {formatInstant(failure.startedAt, preferences)} · v{failure.workflowVersion}
              </Text>
            </Text>
            <Text fontSize="sm" color="fg.muted">
              {failure.error ?? 'The worker recorded no reason.'}
            </Text>
          </Stack>
          <ChakraLink
            asChild
            fontSize="xs"
            fontWeight="medium"
            flexShrink={0}
            display="inline-flex"
            alignItems="center"
            gap={1}
            _hover={{ textDecoration: 'none', color: 'brand.primary' }}
          >
            <NextLink href={activity(failure.id)}>
              View run
              <Icon asChild boxSize={3}>
                <LuArrowRight />
              </Icon>
            </NextLink>
          </ChakraLink>
        </Flex>
      ) : null}

      {runs.length > 1 || !failure ? (
        <Flex align="center" gap={3} px={4} py={2} overflowX="auto" overflowY="hidden">
          <Text fontSize="xs" color="fg.muted" flexShrink={0}>
            Recent runs
          </Text>
          {runs.slice(0, 8).map((run) => (
            <ChakraLink
              asChild
              key={run.id}
              flexShrink={0}
              _hover={{ textDecoration: 'none' }}
              aria-label={`Run ${run.id}, ${run.status}`}
            >
              <NextLink href={activity(run.id)}>
                <Flex align="center" gap={1.5}>
                  <StatusBadge status={run.status} />
                  <Text fontSize="xs" color="fg.muted">
                    {formatInstant(run.startedAt, preferences)}
                  </Text>
                </Flex>
              </NextLink>
            </ChakraLink>
          ))}
        </Flex>
      ) : null}
    </Box>
  );
}
