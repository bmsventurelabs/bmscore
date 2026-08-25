<script lang="ts">
  /**
   * Adds one field to an existing collection.
   *
   * The inputs are named `field.0.*` so the server reuses `parseFieldRows` — the same
   * parser the create-collection form uses, rather than a second one that could drift.
   */
  import { enhance } from '$app/forms';
  import * as Dialog from '$lib/components/ui/dialog/index.js';
  import { Button } from '$lib/components/ui/button/index.js';
  import { Input } from '$lib/components/ui/input/index.js';
  import { Label } from '$lib/components/ui/label/index.js';
  import { Checkbox } from '$lib/components/ui/checkbox/index.js';
  import { FIELD_TYPES } from '$lib/field-form';
  import type { CollectionView, FieldType } from '$lib/server/api';

  let {
    open = $bindable(false),
    collections = [],
    action,
  }: {
    open?: boolean;
    collections?: CollectionView[];
    action: string;
  } = $props();

  let type = $state<FieldType>('text');
  let submitting = $state(false);
</script>

<Dialog.Root bind:open>
  <Dialog.Content class="sm:max-w-lg">
    <Dialog.Header>
      <Dialog.Title>Add field</Dialog.Title>
      <Dialog.Description>
        Adds a real column to the table. Existing records keep their values.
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
        <Label for="new-field-name">Name</Label>
        <Input
          id="new-field-name"
          name="field.0.name"
          required
          maxlength={200}
          placeholder="Mileage"
        />
      </div>

      <div class="space-y-2">
        <Label for="new-field-type">Type</Label>
        <select
          id="new-field-type"
          name="field.0.type"
          bind:value={type}
          class="h-9 w-full rounded-md border border-input-border bg-transparent px-2 text-sm shadow-xs"
        >
          {#each FIELD_TYPES as option (option.value)}
            <option value={option.value}>{option.label}</option>
          {/each}
        </select>
        <p class="text-xs text-muted-foreground">
          A field's type is fixed once created — to change it, delete the field and add a new one.
        </p>
      </div>

      {#if type === 'single_select'}
        <div class="space-y-2">
          <Label for="new-field-choices">Choices</Label>
          <Input
            id="new-field-choices"
            name="field.0.choices"
            placeholder="active, in repair, retired"
          />
        </div>
      {/if}

      {#if type === 'relationship'}
        <div class="space-y-2">
          <Label for="new-field-target">Links to</Label>
          <select
            id="new-field-target"
            name="field.0.relatedCollection"
            class="h-9 w-full rounded-md border border-input-border bg-transparent px-2 text-sm shadow-xs"
          >
            <option value="">Choose a collection…</option>
            {#each collections as candidate (candidate.key)}
              <option value={candidate.key}>{candidate.name}</option>
            {/each}
          </select>
          <p class="text-xs text-muted-foreground">
            A record can link to any number of records in that collection.
          </p>
        </div>
      {/if}

      <div class="flex gap-4 text-sm">
        <label class="flex items-center gap-2">
          <Checkbox name="field.0.required" />
          Required
        </label>
        {#if type === 'text' || type === 'number'}
          <label class="flex items-center gap-2">
            <Checkbox name="field.0.unique" />
            Unique
          </label>
        {/if}
      </div>

      <Dialog.Footer>
        <Button type="button" variant="outline" onclick={() => (open = false)}>Cancel</Button>
        <Button type="submit" disabled={submitting}>{submitting ? 'Adding…' : 'Add field'}</Button>
      </Dialog.Footer>
    </form>
  </Dialog.Content>
</Dialog.Root>
