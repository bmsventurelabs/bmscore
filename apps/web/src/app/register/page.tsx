import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { Link } from '@chakra-ui/react';
import NextLink from 'next/link';
import { LuUserPlus } from 'react-icons/lu';
import { AuthShell } from '@/components/auth-shell';
import { readSession } from '@/lib/server/session';
import { RegisterForm } from './register-form';

export const metadata: Metadata = { title: 'Create account · bmscore' };

export default async function RegisterPage({
  searchParams,
}: {
  searchParams: Promise<{ next?: string; email?: string }>;
}) {
  if (await readSession()) redirect('/home');

  // Both arrive from an invitation link. `next` is re-validated in the action before it
  // is trusted as a redirect target; `email` is only ever a default the user can change,
  // and the address that actually matters is checked against Cognito when they accept.
  const { next, email } = await searchParams;

  return (
    <AuthShell
      title="Create your account"
      description="A few details and you are set up"
      icon={LuUserPlus}
      footer={
        <>
          {'Already have an account? '}
          <Link asChild fontWeight="semibold">
            <NextLink href={next ? `/login?next=${encodeURIComponent(next)}` : '/login'}>
              Sign in
            </NextLink>
          </Link>
        </>
      }
    >
      <RegisterForm next={next ?? ''} email={email ?? ''} />
    </AuthShell>
  );
}
