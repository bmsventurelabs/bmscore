<script lang="ts">
  import { invalidateAll } from '$app/navigation';
  import { onDestroy } from 'svelte';
  import * as Card from '$lib/components/ui/card/index.js';
  import * as Alert from '$lib/components/ui/alert/index.js';
  import { Button } from '$lib/components/ui/button/index.js';
  import LoaderIcon from '@lucide/svelte/icons/loader-circle';
  import TableIcon from '@lucide/svelte/icons/table-2';

  let { data } = $props();

  const provisioning = $derived(data.selected.tenant_status === 'provisioning');
  const org = $derived(data.selected.organisation_id);

  // While a tenant is coming up, poll for status. Aurora creation takes minutes, so a
  // 5-second interval is responsive without hammering the API.
  let timer: ReturnType<typeof setInterval> | undefined;
  $effect(() => {
    clearInterval(timer);
    if (provisioning) {
      timer = setInterval(() => void invalidateAll(), 5000);
    }
  });
  onDestroy(() => clearInterval(timer));
</script>

<svelte:head><title>Home · bmscore</title></svelte:head>

<div class="mx-auto max-w-4xl space-y-6 p-6">
  <div>
    <h1 class="text-2xl font-semibold tracking-tight">{data.selected.name}</h1>
    <p class="text-sm text-muted-foreground">Signed in as {data.selected.role}</p>
  </div>

  {#if provisioning}
    <Card.Root>
      <Card.Header>
        <Card.Title class="flex items-center gap-2">
          <LoaderIcon class="size-4 animate-spin" />
          Setting up your workspace
        </Card.Title>
        <Card.Description>
          We're creating a dedicated database and file storage for this organisation. This usually
          takes a few minutes — the page updates itself.
        </Card.Description>
      </Card.Header>
    </Card.Root>
  {:else if data.selected.tenant_status === 'failed'}
    <Alert.Root variant="destructive">
      <Alert.Title>Setup did not complete</Alert.Title>
      <Alert.Description>
        Provisioning for this organisation failed. Please contact support.
      </Alert.Description>
    </Alert.Root>
  {:else if data.tenantError}
    <Alert.Root variant="destructive">
      <Alert.Title>Tenant database unreachable</Alert.Title>
      <Alert.Description>{data.tenantError}</Alert.Description>
    </Alert.Root>
  {:else if data.dashboard}
    <Card.Root>
      <Card.Header>
        <Card.Title>Workspace ready</Card.Title>
        <Card.Description>
          Read from your organisation's own database, over a connection resolved for this tenant
          alone.
        </Card.Description>
      </Card.Header>
      <Card.Content>
        <dl class="grid gap-2 text-sm">
          {#each [['Database', data.dashboard.tenant.database_name], ['Connected as', data.dashboard.tenant.connected_as], ['Migrations applied', String(data.dashboard.tenant.migrations_applied)], ['Schema version', String(data.dashboard.tenant.schema_version)]] as [term, value] (term)}
            <div class="flex justify-between gap-4 border-b py-2 last:border-0">
              <dt class="text-muted-foreground">{term}</dt>
              <dd class="tabular font-mono text-xs">{value}</dd>
            </div>
          {/each}
        </dl>
      </Card.Content>
    </Card.Root>

    <Card.Root>
      <Card.Header>
        <Card.Title>Your data</Card.Title>
        <Card.Description>
          {data.collections.length === 0
            ? 'No collections yet. A collection becomes a real table in your database.'
            : `${String(data.collections.length)} collection${data.collections.length === 1 ? '' : 's'}.`}
        </Card.Description>
      </Card.Header>
      <Card.Content class="space-y-2">
        {#each data.collections.slice(0, 6) as collection (collection.key)}
          <a
            href="/data/{collection.key}?org={org}"
            class="flex items-center gap-2 rounded-md border px-3 py-2 text-sm hover:bg-accent"
          >
            <TableIcon class="size-4 text-muted-foreground" />
            <span class="font-medium">{collection.name}</span>
            <span class="ml-auto text-xs text-muted-foreground">
              {collection.fields.length} field{collection.fields.length === 1 ? '' : 's'}
            </span>
          </a>
        {/each}
        <Button href="/data?org={org}" variant="outline" size="sm">Go to Data</Button>
      </Card.Content>
    </Card.Root>
  {/if}
</div>
