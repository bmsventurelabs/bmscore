<script lang="ts">
  import { enhance } from '$app/forms';
  import { orgAction } from '$lib/url';
  import { Button } from '$lib/components/ui/button';
  import { Badge } from '$lib/components/ui/badge';
  import PlusIcon from '@lucide/svelte/icons/plus';
  import PlayIcon from '@lucide/svelte/icons/play';
  import type { ActionData, PageData } from './$types';

  let { data, form }: { data: PageData; form: ActionData } = $props();
  let creating = $state(false);

  // From layout data, never from the URL: `resolveOrganisation` validates the requested
  // org against the user's memberships and silently falls back when it does not match, so
  // a hand-edited `?org=` renders one organisation while the forms post another.
  const org = $derived(data.selected.organisation_id);
</script>

<div class="flex items-start justify-between gap-4">
  <div>
    <h1 class="text-2xl font-semibold tracking-tight">Workflows</h1>
    <p class="text-muted-foreground mt-1 text-sm">
      Automations that run when records change, on a schedule, or when you start them.
    </p>
  </div>
  <Button onclick={() => (creating = !creating)}>
    <PlusIcon class="size-4" /> New workflow
  </Button>
</div>

{#if form?.error}
  <p
    class="border-destructive/40 bg-destructive/10 text-destructive mt-4 rounded-md border px-3 py-2 text-sm"
  >
    {form.error}
  </p>
{/if}

{#if creating}
  <form
    method="POST"
    action={orgAction('create', org)}
    use:enhance
    class="bg-card mt-6 rounded-lg border p-4"
  >
    <label class="block text-sm font-medium" for="name">Name</label>
    <input
      id="name"
      name="name"
      required
      placeholder="Fault triage"
      class="border-input-border bg-input mt-1 w-full rounded-md border px-3 py-2 text-sm"
    />

    <label class="mt-4 block text-sm font-medium" for="description">Description</label>
    <input
      id="description"
      name="description"
      placeholder="What this automation does"
      class="border-input-border bg-input mt-1 w-full rounded-md border px-3 py-2 text-sm"
    />

    <div class="mt-4 flex gap-2">
      <Button type="submit">Create</Button>
      <Button type="button" variant="ghost" onclick={() => (creating = false)}>Cancel</Button>
    </div>
  </form>
{/if}

{#if data.workflows.length === 0}
  <p class="text-muted-foreground mt-8 text-sm">
    No workflows yet. Create one to automate something that happens repeatedly.
  </p>
{:else}
  <ul class="mt-6 divide-y rounded-lg border">
    {#each data.workflows as workflow (workflow.key)}
      <li class="flex items-center justify-between gap-4 px-4 py-3">
        <div class="min-w-0">
          <a href="/workflows/{workflow.key}?org={org}" class="font-medium hover:underline">
            {workflow.name}
          </a>
          {#if workflow.description}
            <p class="text-muted-foreground truncate text-sm">{workflow.description}</p>
          {/if}
        </div>

        <div class="flex shrink-0 items-center gap-3">
          {#if workflow.currentVersion === null}
            <Badge variant="secondary">Draft</Badge>
          {:else}
            <Badge>Published v{workflow.currentVersion}</Badge>
          {/if}

          {#if workflow.currentVersion !== null}
            <form method="POST" action={orgAction('run', org)} use:enhance>
              <input type="hidden" name="key" value={workflow.key} />
              <Button type="submit" variant="outline" size="sm">
                <PlayIcon class="size-3.5" /> Run
              </Button>
            </form>
          {/if}
        </div>
      </li>
    {/each}
  </ul>
{/if}
