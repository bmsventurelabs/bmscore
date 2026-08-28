import type { Metadata } from 'next';
import { LuMailCheck } from 'react-icons/lu';
import { AuthShell } from '@/components/auth-shell';
import { VerifyEmailForm } from './verify-email-form';

export const metadata: Metadata = { title: 'Confirm your email · bmscore' };

/**
 * Unguarded by design: the user has just registered and has no session yet, so the
 * address arrives in the query string and is carried through the form. Confirming
 * still requires the code Cognito emailed, which is the actual proof of ownership.
 */
export default async function VerifyEmailPage({
  searchParams,
}: {
  searchParams: Promise<{ email?: string; next?: string }>;
}) {
  const { email, next } = await searchParams;

  return (
    <AuthShell
      title="Confirm your email"
      description="We sent you a code. Enter it below to finish signing up."
      icon={LuMailCheck}
    >
      <VerifyEmailForm email={email ?? ''} next={next ?? ''} />
    </AuthShell>
  );
}
