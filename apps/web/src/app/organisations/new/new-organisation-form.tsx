'use client';

import { useActionState, useState } from 'react';
import { Button, Field, Input, NativeSelect, Stack } from '@chakra-ui/react';
import { FormAlert } from '@/components/form-alert';
// Type-only: erased at compile time, so the `server-only` module it lives in is
// never pulled into the client bundle.
import type { PlanView } from '@/lib/server/api';
import { createOrganisationAction, type NewOrganisationState } from './actions';

function planLabel(plan: PlanView): string {
  const infra = plan.infra_mode === 'shared' ? 'shared database' : 'dedicated database cluster';
  const trial = plan.is_trial && plan.trial_days ? `, ${plan.trial_days}-day trial` : '';
  return `${plan.name} — ${infra}${trial}`;
}

export function NewOrganisationForm({ plans }: { plans: PlanView[] }) {
  const [state, formAction, pending] = useActionState<NewOrganisationState, FormData>(
    createOrganisationAction,
    {},
  );

  // A dedicated plan is the meaningful default; `null` means "not chosen yet", so
  // the derived default stays live across a failed submit instead of freezing.
  const [chosenPlanKey, setChosenPlanKey] = useState<string | null>(null);
  const defaultPlanKey =
    state.planKey ?? plans.find((p) => p.infra_mode === 'dedicated')?.key ?? plans[0]?.key ?? '';
  const effectivePlanKey = chosenPlanKey ?? defaultPlanKey;

  // Also true when the plan list failed to load — capacity is the safer thing to
  // offer than to silently hide.
  const dedicatedSelected =
    plans.find((p) => p.key === effectivePlanKey)?.infra_mode !== 'shared';

  return (
    <>
      {state.error ? <FormAlert>{state.error}</FormAlert> : null}

      <form action={formAction}>
        <Stack gap={4}>
          <Field.Root required>
            <Field.Label>Organisation name</Field.Label>
            <Input
              name="name"
              type="text"
              maxLength={200}
              defaultValue={state.name ?? ''}
              required
            />
          </Field.Root>

          {plans.length > 0 ? (
            <Field.Root>
              <Field.Label>Plan</Field.Label>
              <NativeSelect.Root>
                <NativeSelect.Field
                  name="planKey"
                  value={effectivePlanKey}
                  onChange={(event) => setChosenPlanKey(event.currentTarget.value)}
                >
                  {plans.map((plan) => (
                    <option key={plan.key} value={plan.key}>
                      {planLabel(plan)}
                    </option>
                  ))}
                </NativeSelect.Field>
                <NativeSelect.Indicator />
              </NativeSelect.Root>
              <Field.HelperText>
                A shared plan puts this organisation&apos;s database on infrastructure it shares
                with others — cheaper, and still fully isolated from them. A dedicated plan gives
                it a database cluster of its own.
              </Field.HelperText>
            </Field.Root>
          ) : null}

          {dedicatedSelected ? (
            <Field.Root>
              <Field.Label>Database capacity</Field.Label>
              <NativeSelect.Root>
                <NativeSelect.Field
                  name="capacityPolicy"
                  defaultValue={state.capacityPolicy ?? ''}
                >
                  <option value="">Use the plan&apos;s default</option>
                  <option value="economy">Economy — scales to zero when idle</option>
                  <option value="standard">Standard — kept warm</option>
                  <option value="enterprise">Enterprise — higher sustained capacity</option>
                </NativeSelect.Field>
                <NativeSelect.Indicator />
              </NativeSelect.Root>
              <Field.HelperText>
                Sets how much capacity this organisation&apos;s own database cluster can use. It
                cannot be changed after the organisation is created.
              </Field.HelperText>
            </Field.Root>
          ) : null}

          <Button type="submit" w="full" loading={pending} loadingText="Creating…">
            Create organisation
          </Button>
        </Stack>
      </form>
    </>
  );
}
