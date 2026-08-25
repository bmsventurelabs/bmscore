<script lang="ts">
  /**
   * Centred card used by every unauthenticated page, and by `organisations/new`.
   *
   * This is the one file that makes all five of those screens look like the Client
   * Portal on bmsventurelabs.com, so the brand's measurements live here rather than
   * being repeated: a 448px card, 40px of padding, no radius, and a deep shadow doing
   * the separating instead of a border.
   *
   * The controls inside are the `lg` tier (56px) — the only place in the product where
   * the brand's marketing-page control size is used verbatim. In the app proper a 56px
   * field would make a six-field form three screens long, so it steps down to 44px.
   */
  import LockIcon from '@lucide/svelte/icons/lock';
  import type { Component } from 'svelte';

  let {
    title,
    description,
    icon = LockIcon,
    children,
    footer,
  }: {
    title: string;
    description?: string;
    /** Overrides the padlock — a different screen means a different job. */
    icon?: Component;
    children: import('svelte').Snippet;
    footer?: import('svelte').Snippet;
  } = $props();

  const Icon = $derived(icon);
</script>

<div class="bg-band flex min-h-screen flex-col items-center justify-center p-4">
  <!--
    Every control inside a card is the 56px `lg` tier. Setting it here rather than on
    each of the ~14 fields across five screens keeps the screens declaring what they
    are, not how tall they are.
  -->
  <div
    class="bg-card shadow-panel w-full max-w-md p-8 sm:p-10
           [&_[data-slot=button]]:h-14 [&_[data-slot=button]]:text-base
           [&_input]:h-14 [&_input]:px-5 [&_select]:h-14 [&_select]:px-5"
  >
    <div class="flex flex-col items-center text-center">
      <span
        class="bg-primary text-primary-foreground mb-5 inline-flex size-14 items-center justify-center"
      >
        <Icon class="size-6" />
      </span>
      <h1 class="text-3xl">{title}</h1>
      {#if description}
        <p class="text-muted-foreground mt-2 text-sm">{description}</p>
      {/if}
    </div>

    <div class="mt-8 space-y-5">
      {@render children()}
    </div>

    {#if footer}
      <div class="text-muted-foreground mt-8 text-center text-sm">
        {@render footer()}
      </div>
    {/if}
  </div>
</div>
