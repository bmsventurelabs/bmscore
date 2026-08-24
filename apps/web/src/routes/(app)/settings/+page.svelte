<script lang="ts">
  import { page } from '$app/state';
  import * as Card from '$lib/components/ui/card/index.js';
  import { Button } from '$lib/components/ui/button/index.js';
  import LayersIcon from '@lucide/svelte/icons/layers';

  let { data } = $props();

  const org = $derived(page.url.searchParams.get('org') ?? data.selected.organisation_id);

  /** Capacity is infrastructure; the label is what an operator actually chose. */
  const CAPACITY_LABELS: Record<string, string> = {
    economy: 'Economy — scales to zero when idle',
    standard: 'Standard — kept warm',
    enterprise: 'Enterprise — higher sustained capacity',
  };

  /**
   * Described by what it means for the customer, not by the cluster topology. "Shared"
   * on its own reads as a warning; what it actually means here is that the database is
   * not exclusively theirs, which is worth stating plainly without naming any cluster.
   */
  const INFRA_LABELS: Record<string, string> = {
    dedicated: 'Dedicated — this organisation has its own database cluster',
    shared: 'Shared — the database runs on infrastructure shared with other organisations',
  };

  const PLAN_STATUS_NOTES: Record<string, string> = {
    trialing: 'Trial in progress',
    downgraded: 'Moved to the free plan after a paid subscription ended',
  };

  function formatBytes(bytes: number): string {
    if (bytes < 1024) return `${String(bytes)} B`;
    const units = ['KB', 'MB', 'GB', 'TB'];
    let value = bytes / 1024;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
      value /= 1024;
      unit += 1;
    }
    return `${value.toFixed(1)} ${units[unit]}`;
  }
</script>

<svelte:head><title>Settings · bmscore</title></svelte:head>

<div class="mx-auto max-w-2xl space-y-6 p-6">
  <h1 class="text-2xl font-semibold tracking-tight">Settings</h1>

  <Card.Root>
    <Card.Header>
      <Card.Title>Organisation</Card.Title>
    </Card.Header>
    <Card.Content>
      <dl class="grid gap-2 text-sm">
        <div class="flex justify-between gap-4 border-b py-2">
          <dt class="text-muted-foreground">Name</dt>
          <dd>{data.selected.name}</dd>
        </div>
        <div class="flex justify-between gap-4 border-b py-2">
          <dt class="text-muted-foreground">Your role</dt>
          <dd>{data.selected.role}</dd>
        </div>
        <div class="flex justify-between gap-4 border-b py-2">
          <dt class="text-muted-foreground">Tenant status</dt>
          <dd>{data.selected.tenant_status}</dd>
        </div>
        <div class="flex justify-between gap-4 border-b py-2">
          <dt class="text-muted-foreground">Plan</dt>
          <dd class="text-right">
            {#if data.detail}
              {data.detail.tenant.plan_name}
              {#if PLAN_STATUS_NOTES[data.detail.tenant.plan_status]}
                <span class="text-muted-foreground block text-xs">
                  {PLAN_STATUS_NOTES[data.detail.tenant.plan_status]}
                </span>
              {/if}
            {:else}
              <span class="text-muted-foreground">Unavailable</span>
            {/if}
          </dd>
        </div>
        <div class="flex justify-between gap-4 border-b py-2">
          <dt class="text-muted-foreground">Database</dt>
          <dd class="text-right">
            {#if data.detail}
              {INFRA_LABELS[data.detail.tenant.infra_mode] ?? data.detail.tenant.infra_mode}
            {:else}
              <span class="text-muted-foreground">Unavailable</span>
            {/if}
          </dd>
        </div>
        <div class="flex justify-between gap-4 py-2">
          <dt class="text-muted-foreground">Database capacity</dt>
          <dd class="text-right">
            {#if data.detail}
              {CAPACITY_LABELS[data.detail.tenant.capacity_policy] ??
                data.detail.tenant.capacity_policy}
              <span class="text-muted-foreground block text-xs">
                {data.detail.tenant.region}
              </span>
            {:else}
              <span class="text-muted-foreground">Unavailable</span>
            {/if}
          </dd>
        </div>
      </dl>
    </Card.Content>
  </Card.Root>

  <Card.Root>
    <Card.Header>
      <Card.Title>Usage today</Card.Title>
      <Card.Description>
        Measured per day in UTC and refreshed periodically, so a very recent action may not be
        counted yet.
      </Card.Description>
    </Card.Header>
    <Card.Content>
      {#if data.usage}
        <dl class="grid grid-cols-2 gap-4 text-sm sm:grid-cols-3">
          <div>
            <dt class="text-muted-foreground text-xs uppercase tracking-wide">Agent runs</dt>
            <dd class="mt-1 text-lg font-semibold">{data.usage.agent_runs}</dd>
          </div>
          <div>
            <dt class="text-muted-foreground text-xs uppercase tracking-wide">Workflow runs</dt>
            <dd class="mt-1 text-lg font-semibold">{data.usage.workflow_runs}</dd>
          </div>
          <div>
            <dt class="text-muted-foreground text-xs uppercase tracking-wide">Record writes</dt>
            <dd class="mt-1 text-lg font-semibold">{data.usage.records_written}</dd>
          </div>
          <div>
            <dt class="text-muted-foreground text-xs uppercase tracking-wide">Tokens in</dt>
            <dd class="mt-1 text-lg font-semibold">{data.usage.input_tokens}</dd>
          </div>
          <div>
            <dt class="text-muted-foreground text-xs uppercase tracking-wide">Tokens out</dt>
            <dd class="mt-1 text-lg font-semibold">{data.usage.output_tokens}</dd>
          </div>
          <div>
            <dt class="text-muted-foreground text-xs uppercase tracking-wide">Files stored</dt>
            <dd class="mt-1 text-lg font-semibold">{formatBytes(data.usage.storage_bytes)}</dd>
          </div>
        </dl>
      {:else}
        <p class="text-muted-foreground text-sm">
          Nothing measured yet. Usage appears after the first collection runs.
        </p>
      {/if}
    </Card.Content>
  </Card.Root>

  <Card.Root>
    <Card.Header>
      <Card.Title>Templates</Card.Title>
      <Card.Description>
        Install a ready-made set of collections, an agent and a workflow — then edit any of it.
      </Card.Description>
    </Card.Header>
    <Card.Content>
      <Button href="/templates?org={org}" variant="outline">
        <LayersIcon class="size-4" /> Browse templates
      </Button>
    </Card.Content>
  </Card.Root>

  <Card.Root>
    <Card.Header>
      <Card.Title>Account</Card.Title>
    </Card.Header>
    <Card.Content class="flex gap-2">
      <Button href="/organisations/new" variant="outline">New organisation</Button>
      <form method="POST" action="/logout">
        <Button type="submit" variant="ghost">Sign out</Button>
      </form>
    </Card.Content>
  </Card.Root>
</div>
