import type { Metadata } from 'next';
import { LuBuilding2 } from 'react-icons/lu';
import { AuthShell } from '@/components/auth-shell';
import { api, type PlanView } from '@/lib/server/api';
import { requireSession } from '@/lib/server/guard';
import { NewOrganisationForm } from './new-organisation-form';

export const metadata: Metadata = { title: 'New organisation · bmscore' };

export default async function NewOrganisationPage() {
  const session = await requireSession('/organisations/new');

  // Degrade to a name-only form rather than failing the screen: a user who cannot
  // see the plan list can still create an organisation on the API's defaults, and
  // this is the page standing between a new account and any usable app at all.
  let plans: PlanView[];
  try {
    ({ plans } = await api.listPlans(session));
  } catch {
    plans = [];
  }

  return (
    <AuthShell
      title="Create an organisation"
      description="Each organisation gets its own isolated database and file storage. Setting it up takes a few minutes."
      icon={LuBuilding2}
    >
      <NewOrganisationForm plans={plans} />
    </AuthShell>
  );
}
