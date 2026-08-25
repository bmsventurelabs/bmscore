<script lang="ts">
  /**
   * Create-agent dialog (plan.md §26, lines 1123-1153).
   *
   * Collection grants are deliberately *not* here. An agent is created as a draft and
   * cannot be published until it has at least one readable collection, so permissions
   * belong on the edit page next to the grid that shows every collection with its
   * current state — a second permission surface here would be a smaller, lossier copy.
   */
  import { orgAction } from '$lib/url';
  import { enhance } from '$app/forms';
  import * as Dialog from '$lib/components/ui/dialog/index.js';
  import { Button } from '$lib/components/ui/button/index.js';
  import { Input } from '$lib/components/ui/input/index.js';
  import { Label } from '$lib/components/ui/label/index.js';
  import { Textarea } from '$lib/components/ui/textarea/index.js';
  import type { ModelOption } from '$lib/server/api';

  let {
    open = $bindable(false),
    models = [],
    org,
    error,
  }: {
    open?: boolean;
    models?: ModelOption[];
    org: string;
    error?: string;
  } = $props();

  let submitting = $state(false);
  const defaultModel = $derived(models.find((model) => model.default)?.key ?? models[0]?.key ?? '');
</script>

<Dialog.Root bind:open>
  <Dialog.Content class="sm:max-w-lg">
    <form
      method="POST"
      action={orgAction('create', org)}
      use:enhance={() => {
        submitting = true;
        return async ({ update }) => {
          submitting = false;
          await update();
        };
      }}
    >
      <Dialog.Header>
        <Dialog.Title>New agent</Dialog.Title>
        <Dialog.Description>
          Give it a name and tell it what its job is. You grant it access to collections on the next
          screen.
        </Dialog.Description>
      </Dialog.Header>

      <div class="space-y-4 py-4">
        <div class="space-y-2">
          <Label for="agent-name">Name</Label>
          <Input
            id="agent-name"
            name="name"
            placeholder="Maintenance Coordinator"
            required
            maxlength={200}
          />
        </div>

        <div class="space-y-2">
          <Label for="agent-description">Description</Label>
          <Input
            id="agent-description"
            name="description"
            placeholder="Triages work orders and keeps their status current"
            maxlength={2000}
          />
        </div>

        <div class="space-y-2">
          <Label for="agent-model">Model</Label>
          <select
            id="agent-model"
            name="model"
            value={defaultModel}
            class="flex h-9 w-full rounded-md border border-input-border bg-transparent px-3 py-1 text-sm shadow-xs focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none"
          >
            {#each models as model (model.key)}
              <option value={model.key}>{model.label}{model.default ? ' (default)' : ''}</option>
            {/each}
          </select>
        </div>

        <div class="space-y-2">
          <Label for="agent-instructions">Instructions</Label>
          <Textarea
            id="agent-instructions"
            name="instructions"
            rows={5}
            maxlength={20000}
            placeholder="You coordinate building maintenance. Triage incoming work orders, check the condition of related assets, and keep statuses accurate. Be concise and factual."
          />
          <p class="text-xs text-muted-foreground">
            Instructions guide the agent's behaviour. They never grant access — permissions are
            enforced separately and cannot be talked around.
          </p>
        </div>

        {#if error}
          <p class="text-sm text-destructive">{error}</p>
        {/if}
      </div>

      <Dialog.Footer>
        <Button type="button" variant="outline" onclick={() => (open = false)}>Cancel</Button>
        <Button type="submit" disabled={submitting}>
          {submitting ? 'Creating…' : 'Create agent'}
        </Button>
      </Dialog.Footer>
    </form>
  </Dialog.Content>
</Dialog.Root>
