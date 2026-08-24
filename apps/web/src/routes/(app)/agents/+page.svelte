<script lang="ts">
  import * as Card from '$lib/components/ui/card/index.js';
  import * as Alert from '$lib/components/ui/alert/index.js';
  import { Badge } from '$lib/components/ui/badge/index.js';
  import { Button } from '$lib/components/ui/button/index.js';
  import BotIcon from '@lucide/svelte/icons/bot';
  import PlusIcon from '@lucide/svelte/icons/plus';
  import NewAgentDialog from '$lib/components/new-agent-dialog.svelte';

  let { data, form } = $props();

  let dialogOpen = $state(false);
  const org = $derived(data.selected.organisation_id);

  /** Draft edits sitting above a published version are worth surfacing in the list. */
  const hasUnpublished = (agent: (typeof data.agents)[number]) =>
    agent.latestVersion !== null && agent.latestVersion !== agent.publishedVersion;
</script>

<svelte:head><title>Agents · bmscore</title></svelte:head>

<div class="mx-auto max-w-4xl space-y-6 p-6">
  <div class="flex items-start justify-between gap-4">
    <div>
      <h1 class="text-2xl font-semibold tracking-tight">Agents</h1>
      <p class="text-sm text-muted-foreground">
        AI assistants that read and update your data, limited to the collections you grant them.
      </p>
    </div>
    <Button onclick={() => (dialogOpen = true)}>
      <PlusIcon class="size-4" />
      New agent
    </Button>
  </div>

  {#if form?.error}
    <Alert.Root variant="destructive">
      <Alert.Description>{form.error}</Alert.Description>
    </Alert.Root>
  {/if}

  {#if data.agents.length === 0}
    <Card.Root>
      <Card.Header>
        <Card.Title>No agents yet</Card.Title>
        <Card.Description>
          Create one — say a <em>Maintenance Coordinator</em> that can read Work Orders and update their
          status — grant it the collections it needs, then publish it.
        </Card.Description>
      </Card.Header>
      <Card.Content>
        <Button onclick={() => (dialogOpen = true)} variant="outline">
          <PlusIcon class="size-4" />
          New agent
        </Button>
      </Card.Content>
    </Card.Root>
  {:else}
    <div class="grid gap-3">
      {#each data.agents as agent (agent.key)}
        <a
          href="/agents/{agent.key}?org={org}"
          class="flex items-start gap-3 rounded-lg border p-4 transition-colors hover:bg-accent/50"
        >
          <BotIcon class="mt-0.5 size-5 shrink-0 text-muted-foreground" />
          <div class="min-w-0 flex-1">
            <div class="flex flex-wrap items-center gap-2">
              <span class="font-medium">{agent.name}</span>
              {#if agent.status === 'published'}
                <Badge variant="secondary">Published v{agent.publishedVersion}</Badge>
              {:else if agent.status === 'archived'}
                <Badge variant="outline">Archived</Badge>
              {:else}
                <Badge variant="outline">Draft</Badge>
              {/if}
              {#if hasUnpublished(agent) && agent.status !== 'archived'}
                <Badge variant="outline">Unpublished changes</Badge>
              {/if}
            </div>
            {#if agent.description}
              <p class="mt-1 truncate text-sm text-muted-foreground">{agent.description}</p>
            {/if}
          </div>
        </a>
      {/each}
    </div>
  {/if}
</div>

<NewAgentDialog bind:open={dialogOpen} models={data.models} {org} error={form?.error} />
