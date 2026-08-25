<script lang="ts">
  /**
   * One implementation of "something happened".
   *
   * Half the app used `Alert.Root` and the other half hand-rolled the same box — the
   * destructive class string alone was copy-pasted five times, in two different
   * spellings. Errors stay inline next to the form that produced them rather than
   * becoming a toast: a message the user has to act on should not disappear on a timer.
   */
  import type { Snippet } from 'svelte';
  import * as Alert from '$lib/components/ui/alert/index.js';
  import CircleAlertIcon from '@lucide/svelte/icons/circle-alert';
  import CircleCheckIcon from '@lucide/svelte/icons/circle-check';
  import InfoIcon from '@lucide/svelte/icons/info';

  let {
    variant = 'error',
    title,
    children,
  }: {
    variant?: 'error' | 'success' | 'info';
    title?: string;
    children: Snippet;
  } = $props();

  const Icon = $derived(
    variant === 'error' ? CircleAlertIcon : variant === 'success' ? CircleCheckIcon : InfoIcon,
  );
</script>

<Alert.Root
  variant={variant === 'error' ? 'destructive' : 'default'}
  class={variant === 'success' ? 'border-success/40 bg-success/10 text-success' : undefined}
>
  <Icon />
  {#if title}<Alert.Title>{title}</Alert.Title>{/if}
  <Alert.Description>{@render children()}</Alert.Description>
</Alert.Root>
