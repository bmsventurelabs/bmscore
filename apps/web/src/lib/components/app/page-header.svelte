<script lang="ts">
  /**
   * The title block every page opens with.
   *
   * Eleven pages each hand-wrote `<h1 class="text-2xl font-semibold tracking-tight">`
   * and four of them wrapped it in the same flex row with an action on the right. The
   * duplication was harmless until the type scale changed, at which point it was eleven
   * edits.
   */
  import type { Snippet } from 'svelte';
  import ChevronLeftIcon from '@lucide/svelte/icons/chevron-left';

  let {
    title,
    description,
    backHref,
    backLabel = 'Back',
    actions,
  }: {
    title: string;
    description?: string;
    /** Renders a back link above the title, for detail screens. */
    backHref?: string;
    backLabel?: string;
    actions?: Snippet;
  } = $props();
</script>

<div class="mb-6">
  {#if backHref}
    <a
      href={backHref}
      class="text-muted-foreground hover:text-foreground mb-2 inline-flex items-center gap-1 text-sm"
    >
      <ChevronLeftIcon class="size-4" />
      {backLabel}
    </a>
  {/if}
  <div class="flex flex-wrap items-start justify-between gap-4">
    <div class="min-w-0">
      <h1 class="text-2xl">{title}</h1>
      {#if description}
        <p class="text-muted-foreground mt-1 max-w-prose text-sm">{description}</p>
      {/if}
    </div>
    {#if actions}
      <div class="flex shrink-0 flex-wrap items-center gap-2">{@render actions()}</div>
    {/if}
  </div>
</div>
