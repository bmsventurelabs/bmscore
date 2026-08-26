import type { Metadata } from 'next';
import { Link } from '@chakra-ui/react';
import NextLink from 'next/link';
import { LuKeyRound } from 'react-icons/lu';
import { AuthShell } from '@/components/auth-shell';
import { ResetPasswordForm } from './reset-password-form';

export const metadata: Metadata = { title: 'Reset password · bmscore' };

export default function ResetPasswordPage() {
  return (
    <AuthShell
      title="Reset your password"
      description="We will email you a code to set a new one"
      icon={LuKeyRound}
      footer={
        <Link asChild fontWeight="semibold">
          <NextLink href="/login">Back to sign in</NextLink>
        </Link>
      }
    >
      <ResetPasswordForm />
    </AuthShell>
  );
}
