import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { Link } from '@chakra-ui/react';
import NextLink from 'next/link';
import { LuUserPlus } from 'react-icons/lu';
import { AuthShell } from '@/components/auth-shell';
import { readSession } from '@/lib/server/session';
import { RegisterForm } from './register-form';

export const metadata: Metadata = { title: 'Create account · bmscore' };

export default async function RegisterPage() {
  if (await readSession()) redirect('/dashboard');

  return (
    <AuthShell
      title="Create your account"
      description="A few details and you are set up"
      icon={LuUserPlus}
      footer={
        <>
          {'Already have an account? '}
          <Link asChild fontWeight="semibold">
            <NextLink href="/login">Sign in</NextLink>
          </Link>
        </>
      }
    >
      <RegisterForm />
    </AuthShell>
  );
}
