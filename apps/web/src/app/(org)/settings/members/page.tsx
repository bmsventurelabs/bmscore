import type { Metadata } from 'next';
import { Card, Stack, Text } from '@chakra-ui/react';
import { ApiRequestError, api, type InvitationView, type MemberView } from '@/lib/server/api';
import { resolveOrganisation } from '@/lib/server/organisation';
import { MembersPanel } from './members-panel';

export const metadata: Metadata = { title: 'Members · bmscore' };

export default async function MembersSettingsPage() {
  const { session, selected } = await resolveOrganisation('/settings/members');
  const canAdminister = selected.role === 'owner' || selected.role === 'admin';

  // Both of these need admin, and an ordinary member opening this tab should be told
  // so rather than shown an error page. Asking for them at all would be a wasted round
  // trip and a guaranteed 403 in the log.
  let members: MemberView[] = [];
  let invitations: InvitationView[] = [];
  let ownerCount = 0;

  if (canAdminister) {
    const [memberResult, invitationResult] = await Promise.all([
      api.listMembers(session, selected.organisation_id),
      // A tenant whose invitations table is briefly unreachable should still render the
      // member list; the two are independent and only one of them is the point of the
      // page.
      api
        .listInvitations(session, selected.organisation_id)
        .catch((error: unknown) => {
          if (error instanceof ApiRequestError) return { invitations: [] };
          throw error;
        }),
    ]);
    members = memberResult.members;
    ownerCount = memberResult.owner_count;
    invitations = invitationResult.invitations;
  }

  if (!canAdminister) {
    return (
      <Card.Root>
        <Card.Body>
          <Stack gap={2}>
            <Text fontWeight="medium">Members are managed by owners and administrators.</Text>
            <Text fontSize="sm" color="fg.muted">
              You can still see everyone in this organisation wherever people appear — on
              records, approvals and activity.
            </Text>
          </Stack>
        </Card.Body>
      </Card.Root>
    );
  }

  return (
    <MembersPanel
      members={members}
      invitations={invitations}
      ownerCount={ownerCount}
      role={selected.role}
    />
  );
}
