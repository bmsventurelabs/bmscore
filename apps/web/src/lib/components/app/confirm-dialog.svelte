<script lang="ts">
  /**
   * A confirmation in front of something irreversible.
   *
   * There were none anywhere in the app. Deleting a collection runs `DROP TABLE`
   * against the tenant's real database on one click, with no confirmation and no undo,
   * and deleting a field drops a column of customer data the same way. For an audience
   * that is not made up of engineers, this is the single most valuable safety change in
   * the redesign.
   *
   * `requireText` raises the bar for the two that destroy data wholesale: you have to
   * type the name, which is the standard treatment because it defeats muscle memory.
   *
   * It wraps a real `<form method="POST">` rather than a fetch, so it behaves exactly
   * like the form it replaced — progressive enhancement, server action, same redirect.
   */
  import type { Snippet } from 'svelte';
  import { enhance as enhanceForm } from '$app/forms';
  import type { SubmitFunction } from '@sveltejs/kit';
  import * as Dialog from '$lib/components/ui/dialog/index.js';
  import { Button } from '$lib/components/ui/button/index.js';
  import { Input } from '$lib/components/ui/input/index.js';
  import { Label } from '$lib/components/ui/label/index.js';
  import TriangleAlertIcon from '@lucide/svelte/icons/triangle-alert';

  let {
    open = $bindable(false),
    onOpenChange,
    title,
    body,
    confirmLabel = 'Delete',
    action,
    requireText,
    enhance: enhanceAction,
    hidden,
  }: {
    open?: boolean;
    onOpenChange?: (open: boolean) => void;
    title: string;
    /** Say what will be destroyed, in plain words, including how much of it. */
    body: string;
    confirmLabel?: string;
    action: string;
    /** When set, the user must type this exact text before the button enables. */
    requireText?: string;
    /** Optional `use:enhance` submit function, so callers keep their submitting state. */
    enhance?: SubmitFunction;
    /** Hidden inputs the server action needs. */
    hidden?: Snippet;
  } = $props();

  let typed = $state('');
  const confirmed = $derived(!requireText || typed === requireText);
</script>

<Dialog.Root
  bind:open
  onOpenChange={(next) => {
    if (!next) typed = '';
    onOpenChange?.(next);
  }}
>
  <Dialog.Content class="sm:max-w-md">
    <Dialog.Header>
      <div class="text-destructive mb-2 flex items-center gap-2">
        <TriangleAlertIcon class="size-5" />
      </div>
      <Dialog.Title>{title}</Dialog.Title>
      <Dialog.Description>{body}</Dialog.Description>
    </Dialog.Header>

    <form
      method="POST"
      {action}
      use:enhanceForm={enhanceAction ??
        (() =>
          async ({ update }) => {
            await update();
            open = false;
            typed = '';
          })}
      class="space-y-4"
    >
      {#if hidden}{@render hidden()}{/if}

      {#if requireText}
        <div class="space-y-2">
          <Label for="confirm-text"
            >Type <span class="font-mono">{requireText}</span> to confirm</Label
          >
          <Input id="confirm-text" bind:value={typed} autocomplete="off" />
        </div>
      {/if}

      <Dialog.Footer>
        <Button type="button" variant="outline" onclick={() => (open = false)}>Cancel</Button>
        <Button type="submit" variant="destructive" disabled={!confirmed}>{confirmLabel}</Button>
      </Dialog.Footer>
    </form>
  </Dialog.Content>
</Dialog.Root>
