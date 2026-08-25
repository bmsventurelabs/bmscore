<script lang="ts">
  /**
   * View and edit one record.
   *
   * Scalar and relationship values post through a normal form action, so the access
   * token stays server-side. Files are the exception and have to be: the browser needs
   * a presigned URL and then PUTs the bytes straight to S3, which no form post can
   * express. That path goes through the same-origin `files` endpoint next to this
   * route, which holds the token itself — the trust boundary is unchanged, only the
   * transport differs.
   */
  import { orgAction } from '$lib/url';
  import { enhance } from '$app/forms';
  import { invalidateAll } from '$app/navigation';
  import * as Sheet from '$lib/components/ui/sheet/index.js';
  import { Button } from '$lib/components/ui/button/index.js';
  import { Input } from '$lib/components/ui/input/index.js';
  import { Textarea } from '$lib/components/ui/textarea/index.js';
  import { Label } from '$lib/components/ui/label/index.js';
  import { Checkbox } from '$lib/components/ui/checkbox/index.js';
  import { Badge } from '$lib/components/ui/badge/index.js';
  import Trash2Icon from '@lucide/svelte/icons/trash-2';
  import PaperclipIcon from '@lucide/svelte/icons/paperclip';
  import type { AttachedFile, CollectionView, LinkedRecord, RecordViewData } from '$lib/server/api';

  interface LinkOption {
    id: string;
    label: string;
  }

  let {
    collection,
    record,
    linkOptions,
    org,
    onClose,
  }: {
    collection: CollectionView;
    record: RecordViewData | null;
    linkOptions: Record<string, LinkOption[]>;
    org: string;
    onClose: () => void;
  } = $props();

  const isNew = $derived(record === null);
  let submitting = $state(false);
  let uploadError = $state<string | null>(null);
  let uploading = $state(false);

  /** `datetime-local` needs "YYYY-MM-DDTHH:mm" in local time, not an ISO instant. */
  function toLocalInput(value: unknown): string {
    if (typeof value !== 'string' || value === '') return '';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '';
    const offset = date.getTimezoneOffset() * 60_000;
    return new Date(date.getTime() - offset).toISOString().slice(0, 16);
  }

  const scalar = (key: string): string => {
    const value = record?.fields[key];
    return value === null || value === undefined || Array.isArray(value) ? '' : String(value);
  };

  const linkedIds = (key: string): string[] => {
    const value = record?.fields[key];
    return Array.isArray(value) ? (value as LinkedRecord[]).map((link) => link.id) : [];
  };

  const attached = (key: string): AttachedFile[] => {
    const value = record?.fields[key];
    return Array.isArray(value) && value.length > 0 && 'file_name' in value[0]!
      ? (value as AttachedFile[])
      : [];
  };

  /**
   * Presign → PUT to S3 → confirm. The bytes never pass through our servers.
   */
  async function upload(fieldKey: string, input: HTMLInputElement) {
    const file = input.files?.[0];
    if (!file || !record) return;

    uploading = true;
    uploadError = null;

    try {
      const ticketResponse = await fetch(
        `/data/${collection.key}/files?org=${encodeURIComponent(org)}`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            field_key: fieldKey,
            file_name: file.name,
            content_type: file.type || 'application/octet-stream',
            record_id: record.id,
          }),
        },
      );
      if (!ticketResponse.ok) throw new Error(await readError(ticketResponse));
      const ticket = (await ticketResponse.json()) as { file_id: string; upload_url: string };

      // The presigned URL signs the content type, so it must match what was declared.
      const put = await fetch(ticket.upload_url, {
        method: 'PUT',
        headers: { 'content-type': file.type || 'application/octet-stream' },
        body: file,
      });
      if (!put.ok) throw new Error(`Upload failed (${String(put.status)})`);

      const confirm = await fetch(`/data/${collection.key}/files?org=${encodeURIComponent(org)}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ file_id: ticket.file_id, record_id: record.id }),
      });
      if (!confirm.ok) throw new Error(await readError(confirm));

      input.value = '';
      await invalidateAll();
    } catch (cause) {
      uploadError = cause instanceof Error ? cause.message : 'Upload failed';
    } finally {
      uploading = false;
    }
  }

  async function readError(response: Response): Promise<string> {
    try {
      const body = (await response.json()) as { message?: string };
      return body.message ?? `Request failed (${String(response.status)})`;
    } catch {
      return `Request failed (${String(response.status)})`;
    }
  }
</script>

<Sheet.Root open onOpenChange={(open) => !open && onClose()}>
  <Sheet.Content side="right" class="flex w-full flex-col gap-0 overflow-y-auto sm:max-w-lg">
    <Sheet.Header>
      <Sheet.Title>{isNew ? `New ${collection.name} record` : `Edit record`}</Sheet.Title>
      {#if !isNew && record}
        <Sheet.Description class="font-mono text-xs">
          #{record.id} · created {new Date(record.created_at).toLocaleString()}
        </Sheet.Description>
      {/if}
    </Sheet.Header>

    <form
      method="POST"
      action={orgAction(isNew ? 'createRecord' : 'updateRecord', org)}
      use:enhance={() => {
        submitting = true;
        return async ({ update }) => {
          await update();
          submitting = false;
        };
      }}
      class="flex flex-1 flex-col gap-4 p-4"
    >
      {#if record}
        <input type="hidden" name="recordId" value={record.id} />
      {/if}

      {#each collection.fields as field (field.key)}
        {@const inputId = `value-${field.key}`}
        <div class="space-y-2">
          <Label for={inputId}>
            {field.name}
            {#if field.required}<span class="text-destructive">*</span>{/if}
          </Label>

          {#if field.type === 'long_text'}
            <Textarea id={inputId} name="value.{field.key}" value={scalar(field.key)} rows={4} />
          {:else if field.type === 'boolean'}
            <!-- The hidden input makes an unticked box post "false" rather than nothing. -->
            <input type="hidden" name="value.{field.key}" value="false" />
            <Checkbox
              id={inputId}
              name="value.{field.key}"
              value="true"
              checked={record?.fields[field.key] === true}
            />
          {:else if field.type === 'single_select'}
            <select
              id={inputId}
              name="value.{field.key}"
              class="h-9 w-full rounded-md border border-input-border bg-transparent px-2 text-sm shadow-xs"
              value={scalar(field.key)}
            >
              <option value="">—</option>
              {#each field.options.choices ?? [] as choice (choice)}
                <option value={choice}>{choice}</option>
              {/each}
            </select>
          {:else if field.type === 'relationship'}
            {@const selectedIds = linkedIds(field.key)}
            <select
              id={inputId}
              name="value.{field.key}"
              multiple
              size={Math.min(6, Math.max(3, (linkOptions[field.key] ?? []).length))}
              class="w-full rounded-md border border-input-border bg-transparent p-1 text-sm shadow-xs"
            >
              {#each linkOptions[field.key] ?? [] as option (option.id)}
                <option value={option.id} selected={selectedIds.includes(option.id)}>
                  {option.label}
                </option>
              {/each}
            </select>
            <p class="text-xs text-muted-foreground">
              Hold ⌘ or Ctrl to select several — a record can link to many.
            </p>
          {:else if field.type === 'file'}
            {#if isNew}
              <p class="text-xs text-muted-foreground">Save the record first, then attach files.</p>
            {:else}
              <div class="space-y-2">
                {#each attached(field.key) as file (file.id)}
                  <div class="flex items-center gap-2 rounded-md border px-2 py-1 text-sm">
                    <PaperclipIcon class="size-3.5 text-muted-foreground" />
                    <span class="truncate">{file.file_name}</span>
                    {#if file.size_bytes}
                      <Badge variant="secondary" class="ml-auto shrink-0 text-xs">
                        {Math.max(1, Math.round(file.size_bytes / 1024))} KB
                      </Badge>
                    {/if}
                    <a
                      class="shrink-0 text-xs underline"
                      href="/data/{collection.key}/files?org={org}&download={file.id}"
                    >
                      Download
                    </a>
                  </div>
                {/each}
                <input
                  id={inputId}
                  type="file"
                  disabled={uploading}
                  class="block w-full text-sm file:mr-3 file:rounded-md file:border file:border-input-border file:bg-transparent file:px-2 file:py-1 file:text-sm"
                  onchange={(event) => void upload(field.key, event.currentTarget)}
                />
                {#if uploading}<p class="text-xs text-muted-foreground">Uploading…</p>{/if}
              </div>
            {/if}
          {:else}
            <Input
              id={inputId}
              name="value.{field.key}"
              type={field.type === 'number'
                ? 'number'
                : field.type === 'date'
                  ? 'date'
                  : field.type === 'datetime'
                    ? 'datetime-local'
                    : 'text'}
              step={field.type === 'number' ? 'any' : undefined}
              value={field.type === 'datetime'
                ? toLocalInput(record?.fields[field.key])
                : scalar(field.key)}
            />
          {/if}
        </div>
      {/each}

      {#if uploadError}
        <p class="text-sm text-destructive">{uploadError}</p>
      {/if}

      <div class="mt-auto flex items-center gap-2 border-t pt-4">
        <Button type="submit" disabled={submitting}>
          {submitting ? 'Saving…' : isNew ? 'Create record' : 'Save changes'}
        </Button>
        <Button type="button" variant="outline" onclick={onClose}>Cancel</Button>
      </div>
    </form>

    {#if !isNew && record}
      <form method="POST" action={orgAction('deleteRecord', org)} class="border-t p-4">
        <input type="hidden" name="recordId" value={record.id} />
        <Button type="submit" variant="ghost" size="sm" class="text-destructive">
          <Trash2Icon class="size-4" />
          Delete record
        </Button>
      </form>
    {/if}
  </Sheet.Content>
</Sheet.Root>
