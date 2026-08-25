<script lang="ts">
  /**
   * What a screen says when it has nothing to show.
   *
   * Six screens said it in one grey sentence with no way forward — a dead end for
   * exactly the person who most needs a next step, someone opening the product for the
   * first time. This says what the thing *is* and offers the action that creates one.
   */
  import type { Component, Snippet } from 'svelte';

  let {
    icon,
    title,
    description,
    action,
  }: {
    icon?: Component;
    title: string;
    description?: string;
    action?: Snippet;
  } = $props();

  const Icon = $derived(icon);
</script>

<div class="border-border flex flex-col items-center border border-dashed px-6 py-12 text-center">
  {#if Icon}
    <span class="bg-muted text-muted-foreground mb-4 flex size-12 items-center justify-center">
      <Icon class="size-6" />
    </span>
  {/if}
  <h2 class="text-lg">{title}</h2>
  {#if description}
    <p class="text-muted-foreground mt-1 max-w-sm text-sm">{description}</p>
  {/if}
  {#if action}
    <div class="mt-5">{@render action()}</div>
  {/if}
</div>
