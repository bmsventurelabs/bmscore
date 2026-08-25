<script lang="ts">
  import { orgAction } from '$lib/url';
  import * as Card from '$lib/components/ui/card/index.js';
  import * as Alert from '$lib/components/ui/alert/index.js';
  import { Button } from '$lib/components/ui/button/index.js';
  import TableIcon from '@lucide/svelte/icons/table-2';
  import PlusIcon from '@lucide/svelte/icons/plus';
  import NewCollectionDialog from '$lib/components/new-collection-dialog.svelte';

  let { data, form } = $props();

  let dialogOpen = $state(false);
  const org = $derived(data.selected.organisation_id);
</script>

<svelte:head><title>Data · bmscore</title></svelte:head>

<div class="mx-auto max-w-4xl space-y-6 p-6">
  <div class="flex items-start justify-between gap-4">
    <div>
      <h1 class="text-2xl font-semibold tracking-tight">Data</h1>
      <p class="text-sm text-muted-foreground">
        Each collection is a real table in your organisation's database.
      </p>
    </div>
    <Button onclick={() => (dialogOpen = true)}>
      <PlusIcon class="size-4" />
      New collection
    </Button>
  </div>

  {#if form?.error}
    <Alert.Root variant="destructive">
      <Alert.Description>{form.error}</Alert.Description>
    </Alert.Root>
  {/if}

  {#if data.collections.length === 0}
    <Card.Root>
      <Card.Header>
        <Card.Title>No collections yet</Card.Title>
        <Card.Description>
          Create your first collection — say <em>Vehicles</em>, with a Registration, Mileage and
          Status — and the platform builds the table for it immediately.
        </Card.Description>
      </Card.Header>
      <Card.Content>
        <Button onclick={() => (dialogOpen = true)} variant="outline">
          <PlusIcon class="size-4" />
          New collection
        </Button>
      </Card.Content>
    </Card.Root>
  {:else}
    <div class="grid gap-3 sm:grid-cols-2">
      {#each data.collections as collection (collection.key)}
        <Card.Root class="group relative">
          <Card.Header>
            <Card.Title class="flex items-center gap-2 text-base">
              <TableIcon class="size-4 text-muted-foreground" />
              <a href="/data/{collection.key}?org={org}" class="after:absolute after:inset-0">
                {collection.name}
              </a>
            </Card.Title>
            <Card.Description>
              {collection.fields.length} field{collection.fields.length === 1 ? '' : 's'}
              {#if collection.description}· {collection.description}{/if}
            </Card.Description>
          </Card.Header>
          <Card.Content class="flex flex-wrap gap-1">
            {#each collection.fields.slice(0, 5) as field (field.key)}
              <span class="rounded-none bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
                {field.name}
              </span>
            {/each}
            {#if collection.fields.length > 5}
              <span class="px-1 py-0.5 text-xs text-muted-foreground">
                +{collection.fields.length - 5}
              </span>
            {/if}
          </Card.Content>
        </Card.Root>
      {/each}
    </div>
  {/if}
</div>

<NewCollectionDialog
  bind:open={dialogOpen}
  collections={data.collections}
  action={orgAction('create', org)}
/>
