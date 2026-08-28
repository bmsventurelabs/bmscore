import type { Metadata } from 'next';
import { Button, Link, Stack, Text } from '@chakra-ui/react';
import NextLink from 'next/link';
import { LuUserPlus } from 'react-icons/lu';
import { AuthShell } from '@/components/auth-shell';
import { FormAlert } from '@/components/form-alert';
import { api, ApiRequestError, type InvitationPreview } from '@/lib/server/api';
import { readSession, type Session } from '@/lib/server/session';
import { AcceptInviteForm } from './accept-form';

export const metadata: Metadata = { title: 'Invitation · bmscore' };

/**
 * The one page in the app that renders for somebody with no account.
 *
 * It has to serve both branches of the roadmap's accept flow from one URL, because one
 * URL is what goes in the email and the sender has no way to know which branch the
 * recipient is in:
 *
 *   **Already signed in** — the Accept button, and nothing else in the way.
 *   **Signed in as somebody else** — name both addresses, and offer to sign in as the
 *     invited one. The API would refuse this anyway; catching it here means the refusal
 *     names the address before somebody has clicked a button that looks like it works.
 *   **Not signed in at all** — sign in, or create an account. Both carry `?next=` back
 *     to this page, so the invitation survives the detour through Cognito's verification
 *     step and is accepted on the way back rather than needing a second link.
 *
 * Unguarded, deliberately. Requiring a session would send an invited stranger to a
 * sign-in form with no explanation of what they had been invited to.
 */
export default async function InvitePage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;

  let preview: InvitationPreview;
  try {
    const result = await api.previewInvitation(token);
    preview = result.invitation;
  } catch (error) {
    // A bad token is a flat 404 from the API — not "expired", not "revoked" — so this
    // says the same. Anything else is a genuine fault and is worth distinguishing.
    const unknown = error instanceof ApiRequestError && error.status === 404;
    return (
      <AuthShell
        title={unknown ? 'Invitation not found' : 'Something went wrong'}
        description={
          unknown
            ? 'This link is not valid. It may have been withdrawn, or the address may have been mistyped.'
            : 'We could not read this invitation. Try again in a moment.'
        }
        icon={LuUserPlus}
        footer={<SignInLink />}
      >
        <div />
      </AuthShell>
    );
  }

  if (preview.status !== 'pending') {
    return (
      <AuthShell
        title={`Join ${preview.organisation_name}`}
        icon={LuUserPlus}
        footer={<SignInLink />}
      >
        <FormAlert status="info">{describeSpentInvitation(preview.status)}</FormAlert>
      </AuthShell>
    );
  }

  const session = await readSession();
  const invitedBy = preview.invited_by_name ?? 'Someone';
  const description = `${invitedBy} invited you to join ${preview.organisation_name} as ${
    preview.role === 'admin' ? 'an administrator' : 'a member'
  }.`;

  if (!session) {
    return (
      <AuthShell
        title={`Join ${preview.organisation_name}`}
        description={description}
        icon={LuUserPlus}
      >
        <Stack gap={3}>
          <Text fontSize="sm" color="fg.muted">
            This invitation was sent to{' '}
            <Text as="strong" color="fg">
              {preview.email}
            </Text>
            . Sign in with that address, or create an account for it.
          </Text>

          <Button asChild w="full">
            <NextLink href={`/login?next=${encodeURIComponent(`/invite/${token}`)}`}>
              Sign in to accept
            </NextLink>
          </Button>
          <Button asChild variant="outline" w="full">
            <NextLink
              href={`/register?next=${encodeURIComponent(
                `/invite/${token}`,
              )}&email=${encodeURIComponent(preview.email)}`}
            >
              Create an account
            </NextLink>
          </Button>
        </Stack>
      </AuthShell>
    );
  }

  const signedInAs = await currentEmail(session);

  if (signedInAs && signedInAs.toLowerCase() !== preview.email.toLowerCase()) {
    return (
      <AuthShell
        title={`Join ${preview.organisation_name}`}
        description={description}
        icon={LuUserPlus}
      >
        <Stack gap={3}>
          <FormAlert status="info">
            This invitation was sent to <strong>{preview.email}</strong>, and you are signed in as{' '}
            <strong>{signedInAs}</strong>.
          </FormAlert>
          <Button asChild variant="outline" w="full">
            <NextLink href={`/login?next=${encodeURIComponent(`/invite/${token}`)}`}>
              Sign in as {preview.email}
            </NextLink>
          </Button>
        </Stack>
      </AuthShell>
    );
  }

  return (
    <AuthShell
      title={`Join ${preview.organisation_name}`}
      description={description}
      icon={LuUserPlus}
    >
      <AcceptInviteForm token={token} organisationName={preview.organisation_name} />
    </AuthShell>
  );
}

function SignInLink() {
  return (
    <Link asChild fontWeight="semibold">
      <NextLink href="/login">Go to sign in</NextLink>
    </Link>
  );
}

/**
 * Which address this session belongs to.
 *
 * The profile first, the cookie second — the same order `resolveProfile` uses, and for
 * the same reason: the cookie is a display label with no authority and may be stale.
 * A failed lookup returns whatever is known rather than throwing, because nothing here
 * is a security decision. Mismatching only changes which screen is shown; the API
 * checks the address against Cognito before it writes a membership either way.
 */
async function currentEmail(session: Session): Promise<string | null> {
  try {
    const { user } = await api.getMe(session);
    return user.email ?? session.email ?? null;
  } catch {
    return session.email ?? null;
  }
}

function describeSpentInvitation(status: InvitationPreview['status']): string {
  switch (status) {
    case 'accepted':
      return 'This invitation has already been used. If that was you, sign in — you are already a member.';
    case 'revoked':
      return 'This invitation was withdrawn. Ask whoever invited you to send a new one.';
    default:
      return 'This invitation has expired. Ask whoever invited you to send a new one.';
  }
}
