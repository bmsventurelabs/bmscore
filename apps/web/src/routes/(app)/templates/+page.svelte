<script lang="ts">
  import { orgAction } from '$lib/url';
  import { enhance } from '$app/forms';
  import { invalidateAll } from '$app/navigation';
  import { onDestroy } from 'svelte';
  import { Badge } from '$lib/components/ui/badge';
  import { Button } from '$lib/components/ui/button';
  import * as Card from '$lib/components/ui/card/index.js';
  import CheckIcon from '@lucide/svelte/icons/check';
  import LoaderIcon from '@lucide/svelte/icons/loader-circle';
  import DownloadIcon from '@lucide/svelte/icons/download';
  import type { ActionData, PageData } from './$types';

  let { data, form }: { data: PageData; form: ActionData } = $props();

  // Layout data, not the URL — see the note in $lib/url.ts.
  const org = $derived(data.selected.organisation_id);
  const canInstall = $derived(data.role === 'owner' || data.role === 'admin');
  const installing = $derived(data.templates.some((template) => template.status === 'installing'));

  // On AWS the install runs in a Step Functions execution after the request returns,
  // so the status is polled the same way the dashboard polls tenant provisioning.
  let timer: ReturnType<typeof setInterval> | undefined;
  $effect(() => {
    clearInterval(timer);
    if (installing) {
      timer = setInterval(() => void invalidateAll(), 3000);
    }
  });
  onDestroy(() => clearInterval(timer));
</script>

<svelte:head><title>Templates · bmscore</title></svelte:head>

<div class="flex items-start justify-between gap-4">
  <div>
    <h1 class="text-2xl font-semibold tracking-tight">Templates</h1>
    <p class="text-muted-foreground mt-1 text-sm">
      A starting point you can edit. Everything a template creates — collections, fields, the agent,
      the workflow — behaves exactly like something you built by hand.
    </p>
  </div>
</div>

{#if form?.error}
  <p
    class="border-destructive/40 bg-destructive/10 text-destructive mt-4 rounded-md border px-3 py-2 text-sm"
  >
    {form.error}
  </p>
{/if}

{#if !canInstall}
  <p class="text-muted-foreground mt-4 rounded-md border px-3 py-2 text-sm">
    Only an owner or admin can install a template.
  </p>
{/if}

<div class="mt-6 grid gap-4 md:grid-cols-2">
  {#each data.templates as template (template.key)}
    <Card.Root>
      <Card.Header>
        <div class="flex items-start justify-between gap-3">
          <Card.Title>{template.name}</Card.Title>
          {#if template.status === 'installed'}
            <Badge variant="secondary"><CheckIcon class="mr-1 size-3" /> Installed</Badge>
          {:else if template.status === 'installing'}
            <Badge variant="outline">
              <LoaderIcon class="mr-1 size-3 animate-spin" /> Installing
            </Badge>
          {:else if template.status === 'failed'}
            <Badge variant="destructive">Failed</Badge>
          {/if}
        </div>
        <Card.Description>{template.description}</Card.Description>
      </Card.Header>

      <Card.Content class="space-y-3 text-sm">
        <div>
          <p class="text-muted-foreground text-xs font-medium uppercase tracking-wide">
            Collections
          </p>
          <p class="mt-1">{template.collectionNames.join(' · ')}</p>
        </div>
        <div class="grid grid-cols-2 gap-3">
          <div>
            <p class="text-muted-foreground text-xs font-medium uppercase tracking-wide">Agent</p>
            <p class="mt-1">{template.agentName}</p>
          </div>
          <div>
            <p class="text-muted-foreground text-xs font-medium uppercase tracking-wide">
              Workflow
            </p>
            <p class="mt-1">{template.workflowName}</p>
          </div>
        </div>

        {#if template.status === 'failed' && template.error}
          <p class="text-destructive text-xs">{template.error}</p>
        {/if}
      </Card.Content>

      <Card.Footer class="gap-2">
        {#if template.status === 'installed'}
          <Button href="/data?org={org}" variant="outline" size="sm">Open data</Button>
        {:else if canInstall}
          <!-- `?/install` alone would replace the query string and drop `org`. -->
          <form method="POST" action={orgAction('install', org)} use:enhance>
            <input type="hidden" name="templateKey" value={template.key} />
            <Button type="submit" size="sm" disabled={template.status === 'installing'}>
              <DownloadIcon class="size-4" />
              {template.status === 'failed' ? 'Retry install' : 'Install'}
            </Button>
          </form>
        {/if}
      </Card.Footer>
    </Card.Root>
  {/each}
</div>
