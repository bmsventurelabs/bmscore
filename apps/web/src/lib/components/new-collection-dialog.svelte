<script lang="ts">
  /**
   * Create-collection dialog: a name plus any number of field rows.
   *
   * Rows carry a stable client id rather than an array index so that removing a row in
   * the middle does not make Svelte reuse the wrong DOM node — the classic keyed-list
   * bug where the value you typed jumps to a different row. The `name` attributes still
   * use the array position, which is what the server parser reads.
   */
  import { enhance } from '$app/forms';
  import * as Dialog from '$lib/components/ui/dialog/index.js';
  import { Button } from '$lib/components/ui/button/index.js';
  import { Input } from '$lib/components/ui/input/index.js';
  import { Label } from '$lib/components/ui/label/index.js';
  import { Checkbox } from '$lib/components/ui/checkbox/index.js';
  import PlusIcon from '@lucide/svelte/icons/plus';
  import Trash2Icon from '@lucide/svelte/icons/trash-2';
  import { FIELD_TYPES } from '$lib/field-form';
  import type { CollectionView, FieldType } from '$lib/server/api';

  interface Row {
    id: number;
    name: string;
    type: FieldType;
    required: boolean;
    unique: boolean;
    choices: string;
    relatedCollection: string;
  }

  let {
    open = $bindable(false),
    collections = [],
    action,
  }: {
    open?: boolean;
    collections?: CollectionView[];
    action: string;
  } = $props();

  let nextId = 1;
  const blankRow = (): Row => ({
    id: nextId++,
    name: '',
    type: 'text',
    required: false,
    unique: false,
    choices: '',
    relatedCollection: '',
  });

  let rows = $state<Row[]>([blankRow()]);
  let submitting = $state(false);

  function reset() {
    rows = [blankRow()];
    submitting = false;
  }
</script>

<Dialog.Root bind:open onOpenChangeComplete={(isOpen) => !isOpen && reset()}>
  <Dialog.Content class="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
    <Dialog.Header>
      <Dialog.Title>New collection</Dialog.Title>
      <Dialog.Description>
        This creates a real table. Names are yours to choose freely — the platform generates the
        physical identifiers.
      </Dialog.Description>
    </Dialog.Header>

    <form
      method="POST"
      {action}
      use:enhance={() => {
        submitting = true;
        return async ({ update }) => {
          await update();
          submitting = false;
        };
      }}
      class="space-y-4"
    >
      <div class="space-y-2">
        <Label for="collection-name">Name</Label>
        <Input id="collection-name" name="name" required maxlength={200} placeholder="Vehicles" />
      </div>

      <div class="space-y-3">
        <div class="flex items-center justify-between">
          <Label>Fields</Label>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onclick={() => (rows = [...rows, blankRow()])}
          >
            <PlusIcon class="size-4" />
            Add field
          </Button>
        </div>

        {#each rows as row, index (row.id)}
          <div class="space-y-2 rounded-md border p-3">
            <div class="flex flex-wrap items-center gap-2">
              <Input
                name="field.{index}.name"
                bind:value={row.name}
                placeholder="Field name"
                maxlength={200}
                class="min-w-40 flex-1"
              />
              <select
                name="field.{index}.type"
                bind:value={row.type}
                class="h-9 rounded-md border border-input-border bg-transparent px-2 text-sm shadow-xs"
                aria-label="Field type"
              >
                {#each FIELD_TYPES as option (option.value)}
                  <option value={option.value}>{option.label}</option>
                {/each}
              </select>
              {#if rows.length > 1}
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label="Remove field"
                  onclick={() => (rows = rows.filter((candidate) => candidate.id !== row.id))}
                >
                  <Trash2Icon class="size-4" />
                </Button>
              {/if}
            </div>

            {#if row.type === 'single_select'}
              <Input
                name="field.{index}.choices"
                bind:value={row.choices}
                placeholder="Choices, comma separated — e.g. active, in repair, retired"
              />
            {/if}

            {#if row.type === 'relationship'}
              <select
                name="field.{index}.relatedCollection"
                bind:value={row.relatedCollection}
                class="h-9 w-full rounded-md border border-input-border bg-transparent px-2 text-sm shadow-xs"
                aria-label="Linked collection"
              >
                <option value="" disabled>Choose a collection to link to…</option>
                {#each collections as candidate (candidate.key)}
                  <option value={candidate.key}>{candidate.name}</option>
                {/each}
              </select>
              {#if collections.length === 0}
                <p class="text-xs text-muted-foreground">
                  Create another collection first — a link needs somewhere to point.
                </p>
              {/if}
            {/if}

            <div class="flex gap-4 text-sm">
              <label class="flex items-center gap-2">
                <Checkbox name="field.{index}.required" bind:checked={row.required} />
                Required
              </label>
              {#if row.type === 'text' || row.type === 'number'}
                <label class="flex items-center gap-2">
                  <Checkbox name="field.{index}.unique" bind:checked={row.unique} />
                  Unique
                </label>
              {/if}
            </div>
          </div>
        {/each}
      </div>

      <Dialog.Footer>
        <Button type="button" variant="outline" onclick={() => (open = false)}>Cancel</Button>
        <Button type="submit" disabled={submitting}>
          {submitting ? 'Creating…' : 'Create collection'}
        </Button>
      </Dialog.Footer>
    </form>
  </Dialog.Content>
</Dialog.Root>
