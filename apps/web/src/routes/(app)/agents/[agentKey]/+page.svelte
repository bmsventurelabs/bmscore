<script lang="ts">
  /**
   * Agent Builder (plan.md §26) and Agent Test (§45) on one page.
   *
   * They share a screen because they are the same loop: edit the instructions, publish,
   * ask it something, adjust. Splitting them across routes would put a navigation
   * between every iteration of the only workflow that matters here.
   */
  import { orgAction } from '$lib/url';
  import { enhance } from '$app/forms';
  import * as Card from '$lib/components/ui/card/index.js';
  import * as Alert from '$lib/components/ui/alert/index.js';
  import { Badge } from '$lib/components/ui/badge/index.js';
  import { Button } from '$lib/components/ui/button/index.js';
  import { Input } from '$lib/components/ui/input/index.js';
  import { Label } from '$lib/components/ui/label/index.js';
  import { Checkbox } from '$lib/components/ui/checkbox/index.js';
  import { Textarea } from '$lib/components/ui/textarea/index.js';
  import ArrowLeftIcon from '@lucide/svelte/icons/arrow-left';
  import AgentTestPanel from '$lib/components/agent-test-panel.svelte';

  let { data, form } = $props();

  const org = $derived(data.selected.organisation_id);
  const agent = $derived(data.agent);

  /** The draft is what is edited; fall back to the published version for a fresh agent. */
  const editing = $derived(agent.draft ?? agent.published);

  const permissionOf = (key: string) =>
    agent.permissions.find((permission) => permission.collectionKey === key);

  const hasUnpublished = $derived(
    agent.latestVersion !== null && agent.latestVersion !== agent.publishedVersion,
  );
  const canRun = $derived(agent.status === 'published');

  const ACTIONS = [
    { key: 'read', label: 'Read' },
    { key: 'create', label: 'Create' },
    { key: 'update', label: 'Update' },
    { key: 'delete', label: 'Delete' },
  ] as const;
</script>

<svelte:head><title>{agent.name} · Agents · bmscore</title></svelte:head>

<div class="mx-auto max-w-5xl space-y-6 p-6">
  <div>
    <a
      href="/agents?org={org}"
      class="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
    >
      <ArrowLeftIcon class="size-4" />
      Agents
    </a>
  </div>

  <div class="flex flex-wrap items-start justify-between gap-4">
    <div>
      <div class="flex flex-wrap items-center gap-2">
        <h1 class="text-2xl font-semibold tracking-tight">{agent.name}</h1>
        {#if agent.status === 'published'}
          <Badge variant="secondary">Published v{agent.publishedVersion}</Badge>
        {:else if agent.status === 'archived'}
          <Badge variant="outline">Archived</Badge>
        {:else}
          <Badge variant="outline">Draft</Badge>
        {/if}
        {#if hasUnpublished && agent.status !== 'archived'}
          <Badge variant="outline">Unpublished changes</Badge>
        {/if}
      </div>
      {#if agent.description}
        <p class="mt-1 text-sm text-muted-foreground">{agent.description}</p>
      {/if}
    </div>

    <div class="flex gap-2">
      <form method="POST" action={orgAction('publish', org)} use:enhance>
        <Button type="submit" disabled={!hasUnpublished}>Publish</Button>
      </form>
      <form method="POST" action={orgAction('archive', org)} use:enhance>
        <Button type="submit" variant="outline">Archive</Button>
      </form>
    </div>
  </div>

  {#if form?.error}
    <Alert.Root variant="destructive"
      ><Alert.Description>{form.error}</Alert.Description></Alert.Root
    >
  {:else if form?.saved}
    <Alert.Root
      ><Alert.Description>Saved as a draft. Publish to make it live.</Alert.Description></Alert.Root
    >
  {:else if form?.published}
    <Alert.Root><Alert.Description>Published.</Alert.Description></Alert.Root>
  {/if}

  <div class="grid gap-6 lg:grid-cols-2">
    <!-- Builder -->
    <form method="POST" action={orgAction('save', org)} use:enhance class="space-y-6">
      <input
        type="hidden"
        name="collectionKeys"
        value={data.collections.map((collection) => collection.key).join(',')}
      />

      <Card.Root>
        <Card.Header>
          <Card.Title>Definition</Card.Title>
          <Card.Description>Editing writes a draft; publishing makes it live.</Card.Description>
        </Card.Header>
        <Card.Content class="space-y-4">
          <div class="space-y-2">
            <Label for="name">Name</Label>
            <Input id="name" name="name" value={agent.name} required maxlength={200} />
          </div>

          <div class="space-y-2">
            <Label for="description">Description</Label>
            <Input
              id="description"
              name="description"
              value={agent.description ?? ''}
              maxlength={2000}
            />
          </div>

          <div class="space-y-2">
            <Label for="model">Model</Label>
            <select
              id="model"
              name="model"
              value={editing?.model ?? ''}
              class="flex h-9 w-full rounded-md border border-input-border bg-transparent px-3 py-1 text-sm shadow-xs focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none"
            >
              {#each data.models as model (model.key)}
                <option value={model.key}>{model.label}{model.default ? ' (default)' : ''}</option>
              {/each}
            </select>
          </div>

          <div class="space-y-2">
            <Label for="instructions">Instructions</Label>
            <Textarea
              id="instructions"
              name="instructions"
              rows={8}
              maxlength={20000}
              value={editing?.instructions ?? ''}
            />
          </div>

          <div class="flex items-center gap-2">
            <Checkbox
              id="memoryEnabled"
              name="memoryEnabled"
              checked={editing?.config?.memoryEnabled !== false}
            />
            <Label for="memoryEnabled" class="font-normal">
              Remember earlier messages in a conversation
            </Label>
          </div>
        </Card.Content>
      </Card.Root>

      <Card.Root>
        <Card.Header>
          <Card.Title>Collections</Card.Title>
          <Card.Description>
            The agent can reach exactly what is ticked here — nothing else, whatever it is asked.
          </Card.Description>
        </Card.Header>
        <Card.Content>
          {#if data.collections.length === 0}
            <p class="text-sm text-muted-foreground">
              This organisation has no collections yet. Create one under Data first.
            </p>
          {:else}
            <div class="overflow-x-auto">
              <table class="w-full text-sm">
                <thead>
                  <tr class="border-b text-left text-xs text-muted-foreground">
                    <th class="py-2 pr-4 font-medium">Collection</th>
                    {#each ACTIONS as action (action.key)}
                      <th class="px-2 py-2 text-center font-medium">{action.label}</th>
                    {/each}
                  </tr>
                </thead>
                <tbody>
                  {#each data.collections as collection (collection.key)}
                    {@const permission = permissionOf(collection.key)}
                    <tr class="border-b last:border-0">
                      <td class="py-2 pr-4">{collection.name}</td>
                      {#each ACTIONS as action (action.key)}
                        <td class="px-2 py-2 text-center">
                          <Checkbox
                            name="perm.{collection.key}.{action.key}"
                            checked={action.key === 'read'
                              ? (permission?.canRead ?? false)
                              : action.key === 'create'
                                ? (permission?.canCreate ?? false)
                                : action.key === 'update'
                                  ? (permission?.canUpdate ?? false)
                                  : (permission?.canDelete ?? false)}
                            aria-label="{action.label} {collection.name}"
                          />
                        </td>
                      {/each}
                    </tr>
                  {/each}
                </tbody>
              </table>
            </div>
            <p class="mt-3 text-xs text-muted-foreground">
              Delete can be granted but no agent tool uses it yet — agents cannot destroy records in
              this release.
            </p>
          {/if}
        </Card.Content>
        <Card.Footer>
          <Button type="submit">Save draft</Button>
        </Card.Footer>
      </Card.Root>
    </form>

    <!-- Test -->
    <Card.Root class="h-fit">
      <Card.Header>
        <Card.Title>Test</Card.Title>
        <Card.Description>Runs the published version against your real data.</Card.Description>
      </Card.Header>
      <Card.Content>
        <AgentTestPanel agentKey={agent.key} {org} threads={data.threads} {canRun} />
      </Card.Content>
    </Card.Root>
  </div>
</div>
