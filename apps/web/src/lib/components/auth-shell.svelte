<script lang="ts">
  /** Centred card used by every unauthenticated page. */
  import * as Card from '$lib/components/ui/card/index.js';

  let {
    title,
    description,
    children,
    footer,
  }: {
    title: string;
    description?: string;
    children: import('svelte').Snippet;
    footer?: import('svelte').Snippet;
  } = $props();
</script>

<div class="flex min-h-screen items-center justify-center bg-background p-4">
  <Card.Root class="w-full max-w-sm">
    <Card.Header>
      <Card.Title class="text-xl">{title}</Card.Title>
      {#if description}
        <Card.Description>{description}</Card.Description>
      {/if}
    </Card.Header>
    <Card.Content class="space-y-4">
      {@render children()}
    </Card.Content>
    {#if footer}
      <Card.Footer class="justify-center text-sm text-muted-foreground">
        {@render footer()}
      </Card.Footer>
    {/if}
  </Card.Root>
</div>
