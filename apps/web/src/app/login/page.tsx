import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { Link } from '@chakra-ui/react';
import NextLink from 'next/link';
import { AuthShell } from '@/components/auth-shell';
import { readSession } from '@/lib/server/session';
import { LoginForm } from './login-form';

export const metadata: Metadata = { title: 'Sign in · bmscore' };

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ next?: string }>;
}) {
  if (await readSession()) redirect('/dashboard');

  // Read here and handed to the form as a hidden field; the action re-validates it
  // before trusting it as a redirect target.
  const { next } = await searchParams;

  return (
    <AuthShell
      title="Sign in"
      description="Sign in to your operations dashboard"
      footer={
        <>
          <Link asChild fontWeight="semibold">
            <NextLink href="/reset-password">Forgot your password?</NextLink>
          </Link>
          {' · '}
          <Link asChild fontWeight="semibold">
            <NextLink href="/register">Create an account</NextLink>
          </Link>
        </>
      }
    >
      <LoginForm next={next ?? ''} />
    </AuthShell>
  );
}
