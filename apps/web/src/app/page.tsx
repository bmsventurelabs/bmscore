import { redirect } from 'next/navigation';
import { readSession } from '@/lib/server/session';

/** The entry point sends you where you belong; it renders nothing itself. */
export default async function Home() {
  const session = await readSession();
  redirect(session ? '/dashboard' : '/login');
}
