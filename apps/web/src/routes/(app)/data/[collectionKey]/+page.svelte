<script lang="ts">
  import { goto } from '$app/navigation';
  import { page } from '$app/state';
  import { orgAction, withParams as withParamsOn } from '$lib/url';
  import ConfirmDialog from '$lib/components/app/confirm-dialog.svelte';
  import * as Table from '$lib/components/ui/table/index.js';
  import * as Alert from '$lib/components/ui/alert/index.js';
  import * as DropdownMenu from '$lib/components/ui/dropdown-menu/index.js';
  import { Button } from '$lib/components/ui/button/index.js';
  import PlusIcon from '@lucide/svelte/icons/plus';
  import MoreHorizontalIcon from '@lucide/svelte/icons/ellipsis';
  import ArrowUpIcon from '@lucide/svelte/icons/arrow-up';
  import ArrowDownIcon from '@lucide/svelte/icons/arrow-down';
  import RecordDrawer from '$lib/components/record-drawer.svelte';
  import AddFieldDialog from '$lib/components/add-field-dialog.svelte';
  import FilterBar from '$lib/components/filter-bar.svelte';
  import { UNSORTABLE_TYPES, formatFieldValue } from '$lib/field-form';

  let { data, form } = $props();

  let addFieldOpen = $state(false);

  /**
   * Deleting a collection is `DROP TABLE` and deleting a field is `DROP COLUMN`, both
   * against the tenant's real database, and neither is reversible. The dialog cannot
   * live inside the dropdown item — the item unmounts when the menu closes, taking the
   * dialog with it — so the menu only records *what* was chosen and the dialogs sit
   * alongside it.
   */
  let confirmingCollection = $state(false);
  let pendingFieldDelete = $state<{ key: string; name: string } | null>(null);

  const org = $derived(data.selected.organisation_id);
  const fields = $derived(data.collection.fields);
  const sortField = $derived(page.url.searchParams.get('sort'));
  const sortDirection = $derived(page.url.searchParams.get('dir') === 'desc' ? 'desc' : 'asc');

  /** Navigation that preserves the rest of the query string. */
  const withParams = $derived((changes: Record<string, string | null>) =>
    withParamsOn(page.url, changes, org),
  );

  function toggleSort(fieldKey: string) {
    const nextDirection = sortField === fieldKey && sortDirection === 'asc' ? 'desc' : 'asc';
    // Sorting invalidates the cursor: it names a position in the old ordering.
    void goto(withParams({ sort: fieldKey, dir: nextDirection, cursor: null }), {
      keepFocus: true,
    });
  }

  const openDrawer = (recordId: string) => goto(withParams({ record: recordId }));
  const closeDrawer = () => goto(withParams({ record: null }), { noScroll: true });
</script>

<svelte:head><title>{data.collection.name} · bmscore</title></svelte:head>

<!--
  The one screen that opts out of the layout's page padding: it is a full-height grid
  with its own sticky header and footer, so it has to reach the viewport edge. The
  negative margin cancels `<main>`'s `p-6 lg:p-8` exactly.
-->
<div class="-m-6 flex h-full flex-col lg:-m-8">
  <header class="flex flex-wrap items-start justify-between gap-3 border-b p-4">
    <div>
      <h1 class="text-xl font-semibold tracking-tight">{data.collection.name}</h1>
      <p class="text-sm text-muted-foreground">
        {fields.length} field{fields.length === 1 ? '' : 's'}
        {#if data.collection.description}· {data.collection.description}{/if}
      </p>
    </div>

    <div class="flex items-center gap-2">
      <Button variant="outline" size="sm" onclick={() => (addFieldOpen = true)}>
        <PlusIcon class="size-4" />
        Add field
      </Button>
      <Button size="sm" onclick={() => openDrawer('new')}>
        <PlusIcon class="size-4" />
        New record
      </Button>
      <DropdownMenu.Root>
        <DropdownMenu.Trigger>
          {#snippet child({ props })}
            <Button {...props} variant="ghost" size="icon" aria-label="Collection actions">
              <MoreHorizontalIcon class="size-4" />
            </Button>
          {/snippet}
        </DropdownMenu.Trigger>
        <DropdownMenu.Content align="end">
          <DropdownMenu.Label>Fields</DropdownMenu.Label>
          {#each fields as field (field.key)}
            <DropdownMenu.Item
              variant="destructive"
              onSelect={() => (pendingFieldDelete = { key: field.key, name: field.name })}
            >
              Delete “{field.name}”
            </DropdownMenu.Item>
          {/each}
          <DropdownMenu.Separator />
          <DropdownMenu.Item variant="destructive" onSelect={() => (confirmingCollection = true)}>
            Delete collection
          </DropdownMenu.Item>
        </DropdownMenu.Content>
      </DropdownMenu.Root>
    </div>
  </header>

  <FilterBar {fields} {withParams} />

  {#if form?.error}
    <Alert.Root variant="destructive" class="m-4 w-auto">
      <Alert.Description>{form.error}</Alert.Description>
    </Alert.Root>
  {/if}
  {#if data.queryError}
    <Alert.Root variant="destructive" class="m-4 w-auto">
      <Alert.Description>{data.queryError}</Alert.Description>
    </Alert.Root>
  {/if}

  <div class="flex-1 overflow-auto">
    {#if data.page.records.length === 0}
      <div class="p-10 text-center">
        <p class="text-sm text-muted-foreground">
          {page.url.searchParams.has('f') ? 'No records match this filter.' : 'No records yet.'}
        </p>
        <Button class="mt-3" variant="outline" size="sm" onclick={() => openDrawer('new')}>
          Create the first one
        </Button>
      </div>
    {:else}
      <Table.Root>
        <Table.Header>
          <Table.Row>
            {#each fields as field (field.key)}
              <Table.Head>
                {#if UNSORTABLE_TYPES.has(field.type)}
                  {field.name}
                {:else}
                  <button
                    type="button"
                    class="flex items-center gap-1 hover:text-foreground"
                    onclick={() => toggleSort(field.key)}
                  >
                    {field.name}
                    {#if sortField === field.key}
                      {#if sortDirection === 'asc'}
                        <ArrowUpIcon class="size-3" />
                      {:else}
                        <ArrowDownIcon class="size-3" />
                      {/if}
                    {/if}
                  </button>
                {/if}
              </Table.Head>
            {/each}
          </Table.Row>
        </Table.Header>
        <Table.Body>
          {#each data.page.records as record (record.id)}
            <Table.Row
              class="cursor-pointer"
              onclick={() => openDrawer(record.id)}
              tabindex={0}
              onkeydown={(event: KeyboardEvent) => {
                if (event.key === 'Enter') openDrawer(record.id);
              }}
            >
              {#each fields as field (field.key)}
                <Table.Cell class={field.type === 'number' ? 'tabular' : ''}>
                  {formatFieldValue(field, record.fields[field.key] ?? null)}
                </Table.Cell>
              {/each}
            </Table.Row>
          {/each}
        </Table.Body>
      </Table.Root>
    {/if}
  </div>

  <footer class="flex items-center justify-between gap-3 border-t p-3 text-sm">
    <span class="text-muted-foreground">
      {data.page.records.length} record{data.page.records.length === 1 ? '' : 's'}
      {data.page.has_more ? ' on this page' : ''}
    </span>
    <div class="flex gap-2">
      {#if page.url.searchParams.has('cursor')}
        <!--
          Keyset pagination is forward-only: a cursor names "everything after this row",
          so there is no backwards cursor to hold. Start over instead of pretending.
        -->
        <Button variant="outline" size="sm" href={withParams({ cursor: null })}>First page</Button>
      {/if}
      {#if data.page.next_cursor}
        <Button variant="outline" size="sm" href={withParams({ cursor: data.page.next_cursor })}>
          Next
        </Button>
      {/if}
    </div>
  </footer>
</div>

{#if data.openRecordId}
  <RecordDrawer
    collection={data.collection}
    record={data.openRecord}
    linkOptions={data.linkOptions}
    {org}
    onClose={closeDrawer}
  />
{/if}

<AddFieldDialog
  bind:open={addFieldOpen}
  collections={data.collections}
  action={orgAction('addField', org)}
/>

<ConfirmDialog
  bind:open={confirmingCollection}
  title="Delete {data.collection.name}?"
  body="This permanently deletes the collection, all of its fields and every record in it. It cannot be undone."
  confirmLabel="Delete collection"
  action={orgAction('deleteCollection', org)}
  requireText={data.collection.name}
/>

<ConfirmDialog
  open={pendingFieldDelete !== null}
  onOpenChange={(next) => {
    if (!next) pendingFieldDelete = null;
  }}
  title="Delete “{pendingFieldDelete?.name ?? ''}”?"
  body="This permanently deletes the field and the data in it, for every record in this collection. It cannot be undone."
  confirmLabel="Delete field"
  action={orgAction('deleteField', org)}
>
  {#snippet hidden()}
    <input type="hidden" name="fieldKey" value={pendingFieldDelete?.key ?? ''} />
  {/snippet}
</ConfirmDialog>
