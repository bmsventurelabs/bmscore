<script lang="ts">
  /**
   * One filter at a time, held in the URL.
   *
   * Keeping it in the URL makes a filtered view linkable and reload-safe. One filter
   * rather than a boolean tree is an MVP judgement: the API accepts the general form
   * whenever a builder is worth the UI.
   */
  import { goto } from '$app/navigation';
  import { page } from '$app/state';
  import { Button } from '$lib/components/ui/button/index.js';
  import { Input } from '$lib/components/ui/input/index.js';
  import XIcon from '@lucide/svelte/icons/x';
  import { VALUELESS_OPERATORS, operatorsFor } from '$lib/field-form';
  import type { FieldView } from '$lib/server/api';

  let {
    fields,
    withParams,
  }: {
    fields: FieldView[];
    withParams: (changes: Record<string, string | null>) => string;
  } = $props();

  const activeField = $derived(page.url.searchParams.get('f') ?? '');
  const activeOperator = $derived(page.url.searchParams.get('op') ?? '');
  const activeValue = $derived(page.url.searchParams.get('v') ?? '');

  const selected = $derived(fields.find((field) => field.key === activeField));
  const operators = $derived(selected ? operatorsFor(selected.type) : []);
  const needsValue = $derived(activeOperator !== '' && !VALUELESS_OPERATORS.has(activeOperator));

  /** Every change resets the cursor — it names a position in the unfiltered ordering. */
  function apply(changes: Record<string, string | null>) {
    void goto(withParams({ ...changes, cursor: null }), { keepFocus: true });
  }

  function onFieldChange(event: Event) {
    const key = (event.currentTarget as HTMLSelectElement).value;
    if (!key) {
      apply({ f: null, op: null, v: null });
      return;
    }
    const field = fields.find((candidate) => candidate.key === key);
    // Carrying an operator across a type change would often make it invalid, so the
    // first operator for the new type is selected instead.
    apply({ f: key, op: field ? (operatorsFor(field.type)[0]?.value ?? null) : null, v: null });
  }

  let draft = $state('');
  $effect(() => {
    draft = activeValue;
  });
</script>

<div class="flex flex-wrap items-center gap-2 border-b px-4 py-2">
  <select
    class="h-8 rounded-md border border-input-border bg-transparent px-2 text-sm"
    aria-label="Filter field"
    value={activeField}
    onchange={onFieldChange}
  >
    <option value="">No filter</option>
    {#each fields as field (field.key)}
      <option value={field.key}>{field.name}</option>
    {/each}
  </select>

  {#if selected}
    <select
      class="h-8 rounded-md border border-input-border bg-transparent px-2 text-sm"
      aria-label="Filter operator"
      value={activeOperator}
      onchange={(event) => apply({ op: (event.currentTarget as HTMLSelectElement).value, v: null })}
    >
      {#each operators as operator (operator.value)}
        <option value={operator.value}>{operator.label}</option>
      {/each}
    </select>
  {/if}

  {#if selected && needsValue}
    {#if selected.type === 'single_select'}
      <select
        class="h-8 rounded-md border border-input-border bg-transparent px-2 text-sm"
        aria-label="Filter value"
        value={activeValue}
        onchange={(event) => apply({ v: (event.currentTarget as HTMLSelectElement).value })}
      >
        <option value="">Choose…</option>
        {#each selected.options.choices ?? [] as choice (choice)}
          <option value={choice}>{choice}</option>
        {/each}
      </select>
    {:else if selected.type === 'boolean'}
      <select
        class="h-8 rounded-md border border-input-border bg-transparent px-2 text-sm"
        aria-label="Filter value"
        value={activeValue}
        onchange={(event) => apply({ v: (event.currentTarget as HTMLSelectElement).value })}
      >
        <option value="true">Yes</option>
        <option value="false">No</option>
      </select>
    {:else}
      <form
        class="contents"
        onsubmit={(event) => {
          event.preventDefault();
          apply({ v: draft });
        }}
      >
        <Input
          class="h-8 w-44"
          type={selected.type === 'number' ? 'number' : selected.type === 'date' ? 'date' : 'text'}
          bind:value={draft}
          placeholder="Value"
          aria-label="Filter value"
        />
        <Button type="submit" size="sm" variant="secondary">Apply</Button>
      </form>
    {/if}
  {/if}

  {#if activeField}
    <Button
      size="sm"
      variant="ghost"
      onclick={() => apply({ f: null, op: null, v: null })}
      aria-label="Clear filter"
    >
      <XIcon class="size-4" />
      Clear
    </Button>
  {/if}
</div>
