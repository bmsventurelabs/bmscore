<script lang="ts">
  import { Badge } from '$lib/components/ui/badge';
  import type { PageData } from './$types';

  let { data }: { data: PageData } = $props();
  // Layout data, not the URL — see the note in $lib/url.ts.
  const org = $derived(data.selected.organisation_id);

  const tone = (status: string) =>
    status === 'failed' ? 'destructive' : status === 'succeeded' ? 'default' : 'secondary';

  const when = (iso: string) => new Date(iso).toLocaleString();
</script>

<h1 class="text-2xl font-semibold tracking-tight">Runs</h1>
<p class="text-muted-foreground mt-1 text-sm">Every workflow execution, newest first.</p>

{#if data.runs.length === 0}
  <p class="text-muted-foreground mt-8 text-sm">Nothing has run yet.</p>
{:else}
  <ul class="mt-6 divide-y rounded-lg border">
    {#each data.runs as run (run.id)}
      <li class="flex items-center justify-between gap-4 px-4 py-3">
        <div class="min-w-0">
          <a href="/runs/{run.id}?org={org}" class="font-medium hover:underline">
            {run.workflowKey}
          </a>
          <p class="text-muted-foreground text-sm">
            Run {run.id} · {run.triggerType ?? 'manual'} · {when(run.startedAt)}
          </p>
        </div>
        <Badge variant={tone(run.status)}>{run.status}</Badge>
      </li>
    {/each}
  </ul>
{/if}
