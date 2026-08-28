'use client';

import { useActionState } from 'react';
import NextLink from 'next/link';
import { Button, Card, Flex, Link as ChakraLink, Stack, Text, Textarea } from '@chakra-ui/react';
import { LuCheck, LuX } from 'react-icons/lu';
import { FormAlert } from '@/components/form-alert';
import { StatusBadge } from '@/components/status-badge';
import { isResolved, labelFor, type PeopleIndex } from '@/lib/people';
import type { ApprovalView, WorkspaceSummary } from '@/lib/server/api';
import { decideApprovalAction, type DecideApprovalState } from './actions';

/**
 * One pending approval, with its decision form.
 *
 * Approve and Reject are two submit buttons on the same form carrying different
 * `formaction` values via a hidden field, so the note the user typed applies to
 * whichever they press — writing the note and then losing it by clicking the "wrong"
 * button would be a small cruelty.
 */
export function ApprovalCard({
  approval,
  workspace,
  people,
}: {
  approval: ApprovalView;
  workspace: WorkspaceSummary;
  /** The organisation directory, so the requester is a person rather than a `sub`. */
  people: PeopleIndex;
}) {
  const [state, formAction, pending] = useActionState<DecideApprovalState, FormData>(
    decideApprovalAction,
    {},
  );

  const decided = state.decided !== undefined;

  return (
    <Card.Root>
      <Card.Header>
        <Flex align="flex-start" justify="space-between" gap={3}>
          <Stack gap={1} minW={0}>
            <Card.Title fontSize="md">{approval.title}</Card.Title>
            <Text fontSize="xs" color="fg.muted">
              {workspace.name}
              {approval.workflowKey ? ` · ${approval.workflowKey}` : ''}
              {approval.stepId ? ` · ${approval.stepId}` : ''}
            </Text>
            {/* Who is waiting on this. An automation that parked itself has no
                requester, so the line is omitted rather than shown as a dash — an
                absent name and an unattributed one read very differently to whoever
                has to make the decision. */}
            {approval.requestedBy ? (
              <Text
                fontSize="xs"
                color={isResolved(people, approval.requestedBy) ? 'fg.muted' : 'fg.subtle'}
              >
                Requested by {labelFor(people, approval.requestedBy)}
              </Text>
            ) : null}
          </Stack>
          <StatusBadge status={approval.status} />
        </Flex>
        {approval.description ? <Card.Description>{approval.description}</Card.Description> : null}
      </Card.Header>

      <Card.Body>
        <Stack gap={3}>
          {state.error ? <FormAlert>{state.error}</FormAlert> : null}
          {decided ? (
            <FormAlert status="success">
              Decision recorded. The automation resumes in the background — it may take a moment to
              show as continued.
            </FormAlert>
          ) : (
            <form action={formAction}>
              <input type="hidden" name="workspace_key" value={workspace.key} />
              <input type="hidden" name="approval_id" value={approval.id} />
              <Stack gap={3}>
                <Textarea
                  name="note"
                  rows={2}
                  maxLength={2000}
                  placeholder="Note (optional) — recorded with the decision."
                  size="sm"
                />
                <Flex gap={2}>
                  <Button
                    type="submit"
                    name="status"
                    value="approved"
                    size="sm"
                    colorPalette="green"
                    loading={pending}
                  >
                    <LuCheck /> Approve
                  </Button>
                  <Button
                    type="submit"
                    name="status"
                    value="rejected"
                    size="sm"
                    variant="outline"
                    colorPalette="red"
                    loading={pending}
                  >
                    <LuX /> Reject
                  </Button>
                </Flex>
              </Stack>
            </form>
          )}

          {approval.workflowRunId ? (
            <ChakraLink asChild fontSize="xs">
              <NextLink
                href={`/activity/${encodeURIComponent(workspace.key)}/${approval.workflowRunId}`}
              >
                View the run
              </NextLink>
            </ChakraLink>
          ) : null}
        </Stack>
      </Card.Body>
    </Card.Root>
  );
}
