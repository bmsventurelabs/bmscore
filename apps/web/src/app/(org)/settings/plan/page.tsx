import type { Metadata } from 'next';
import { Card, DataList, Progress, SimpleGrid, Stack, Text } from '@chakra-ui/react';
import { StatusBadge } from '@/components/status-badge';
import { ApiRequestError, api, type QuotaView, type UsageView } from '@/lib/server/api';
import { resolveOrganisation } from '@/lib/server/organisation';

export const metadata: Metadata = { title: 'Plan and usage · bmscore' };

/**
 * What used to be `/account`.
 *
 * Moved rather than rewritten: the plan and usage cards are the same two cards, now
 * under the organisation heading they always belonged to. `/account` is the *person*
 * now, which is what freed the word.
 */
function bytes(value: number): string {
  if (value < 1024) return `${value} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let n = value / 1024;
  let unit = 0;
  while (n >= 1024 && unit < units.length - 1) {
    n /= 1024;
    unit += 1;
  }
  return `${n.toFixed(1)} ${units[unit]}`;
}

export default async function PlanSettingsPage() {
  const { session, selected } = await resolveOrganisation('/settings/plan');
  const detail = await api.getOrganisation(session, selected.organisation_id);

  // Usage is metered daily and may not exist on an organisation's first day. A missing
  // row is normal, not an error — but a genuine failure should still surface, so only
  // the 404 is swallowed.
  let usage: UsageView | null = null;
  try {
    usage = (await api.getUsage(session, selected.organisation_id)).usage;
  } catch (error) {
    if (!(error instanceof ApiRequestError) || error.status !== 404) throw error;
  }

  // What the tenant is using of what the plan allows. `decisions.md` §5 said since
  // Phase 3 that "until `TenantExecutionPolicy` exists, quota bars have nothing true to
  // display" — this is the first version of this page where they do.
  let quota: QuotaView | null = null;
  try {
    quota = await api.getQuota(session, selected.organisation_id);
  } catch (error) {
    if (!(error instanceof ApiRequestError)) throw error;
  }

  return (
    <SimpleGrid columns={{ base: 1, lg: 2 }} gap={4}>
      <Card.Root>
        <Card.Header>
          <Card.Title fontSize="md">Plan</Card.Title>
        </Card.Header>
        <Card.Body>
          <DataList.Root orientation="horizontal" size="sm">
            <DataList.Item>
              <DataList.ItemLabel>Plan</DataList.ItemLabel>
              <DataList.ItemValue>{detail.tenant.plan_name}</DataList.ItemValue>
            </DataList.Item>
            <DataList.Item>
              <DataList.ItemLabel>Status</DataList.ItemLabel>
              <DataList.ItemValue>
                <StatusBadge status={detail.tenant.plan_status} />
              </DataList.ItemValue>
            </DataList.Item>
            <DataList.Item>
              <DataList.ItemLabel>Your role</DataList.ItemLabel>
              <DataList.ItemValue>{detail.role}</DataList.ItemValue>
            </DataList.Item>
            <DataList.Item>
              <DataList.ItemLabel>Infrastructure</DataList.ItemLabel>
              <DataList.ItemValue>{detail.tenant.infra_mode}</DataList.ItemValue>
            </DataList.Item>
          </DataList.Root>
          {quota ? (
            <Stack gap={3} mt={5}>
              <Text fontSize="xs" fontWeight="semibold" color="fg.muted" textTransform="uppercase">
                Limits
              </Text>
              {(
                [
                  ['Agent runs at once', quota.quotas.agent_runs],
                  ['Automation runs at once', quota.quotas.workflow_runs],
                  ['Workspaces', quota.quotas.workspaces],
                ] as const
              ).map(([label, value]) => (
                <Stack key={label} gap={1}>
                  <Stack direction="row" justify="space-between">
                    <Text fontSize="sm">{label}</Text>
                    <Text fontSize="sm" color="fg.muted" fontVariantNumeric="tabular-nums">
                      {value.running} / {value.limit}
                    </Text>
                  </Stack>
                  <Progress.Root
                    size="sm"
                    value={value.limit > 0 ? Math.min((value.running / value.limit) * 100, 100) : 0}
                    colorPalette={value.running >= value.limit ? 'red' : 'gray'}
                  >
                    <Progress.Track>
                      <Progress.Range />
                    </Progress.Track>
                  </Progress.Root>
                </Stack>
              ))}
              {/*
                The first two are *concurrency*, not a monthly allowance — they go up and
                down as work runs. Said here because a bar that looks like a quota month
                would be read as one.
              */}
              <Text fontSize="xs" color="fg.muted">
                The first two count what is running right now, not a monthly total. A start
                that would exceed them is refused rather than queued.
              </Text>
            </Stack>
          ) : null}

          {/*
            Changing a plan is `pnpm plan:change`, not a button. All three roles are
            scoped to one organisation, so there is no identity here that could
            authorise a placement change — inventing one as a side effect of a settings
            page is exactly what that decision declines to do.
          */}
          <Text mt={4} fontSize="xs" color="fg.muted">
            Changing plan moves data between database clusters and takes the organisation
            offline while it runs. It is an operator action rather than a button.
          </Text>
        </Card.Body>
      </Card.Root>

      <Card.Root>
        <Card.Header>
          <Card.Title fontSize="md">Usage</Card.Title>
          <Card.Description>
            {usage ? `Metered for ${usage.usage_date}.` : 'Metered daily.'}
          </Card.Description>
        </Card.Header>
        <Card.Body>
          {usage ? (
            <Stack gap={4}>
              <DataList.Root orientation="horizontal" size="sm">
                <DataList.Item>
                  <DataList.ItemLabel>Agent runs</DataList.ItemLabel>
                  <DataList.ItemValue>{usage.agent_runs.toLocaleString()}</DataList.ItemValue>
                </DataList.Item>
                <DataList.Item>
                  <DataList.ItemLabel>Automation runs</DataList.ItemLabel>
                  <DataList.ItemValue>{usage.workflow_runs.toLocaleString()}</DataList.ItemValue>
                </DataList.Item>
                <DataList.Item>
                  <DataList.ItemLabel>Records written</DataList.ItemLabel>
                  <DataList.ItemValue>{usage.records_written.toLocaleString()}</DataList.ItemValue>
                </DataList.Item>
                <DataList.Item>
                  <DataList.ItemLabel>Storage</DataList.ItemLabel>
                  <DataList.ItemValue>{bytes(usage.storage_bytes)}</DataList.ItemValue>
                </DataList.Item>
                <DataList.Item>
                  <DataList.ItemLabel>Tokens</DataList.ItemLabel>
                  <DataList.ItemValue>
                    {(usage.input_tokens + usage.output_tokens).toLocaleString()}
                  </DataList.ItemValue>
                </DataList.Item>
              </DataList.Root>
              {/*
                Figures, not bars. Nothing enforces a plan limit yet, so a quota bar
                would have to invent the denominator — and a progress bar against a made
                up ceiling is worse than a number.
              */}
              <Text fontSize="xs" color="fg.muted">
                These are what was measured, not what is allowed. Limits are not enforced yet.
              </Text>
            </Stack>
          ) : (
            <Text fontSize="sm" color="fg.muted">
              No usage recorded yet. Figures appear once the day&apos;s activity is aggregated.
            </Text>
          )}
        </Card.Body>
      </Card.Root>
    </SimpleGrid>
  );
}
