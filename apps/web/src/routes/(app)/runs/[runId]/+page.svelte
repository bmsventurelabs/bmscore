<script lang="ts">
  /**
   * Run detail (plan.md §46 lines 1808-1820).
   *
   * Everything §46 asks for: status, trigger, completed steps, agent outputs, approval,
   * waiting state, errors and timings. It is assembled from the run's own rows rather
   * than from the LangGraph checkpoint, so a stuck run can be read here and in SQL and
   * the two agree.
   */
  import { Badge } from '$lib/components/ui/badge';
  import type { PageData } from './$types';

  let { data }: { data: PageData } = $props();
  // Layout data, not the URL — see the note in $lib/url.ts.
  const org = $derived(data.selected.organisation_id);

  const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : '—');
  const tone = (status: string) =>
    status === 'failed' ? 'destructive' : status === 'succeeded' ? 'default' : 'secondary';

  const output = $derived(
    data.run.output as { completed?: string[]; results?: Record<string, unknown> } | null,
  );
  const completed = $derived(output?.completed ?? []);
  const totalTokens = $derived(data.agent_runs.reduce((sum, r) => sum + r.total_tokens, 0));
</script>

<div class="flex items-start justify-between gap-4">
  <div>
    <h1 class="text-2xl font-semibold tracking-tight">
      <a href="/workflows/{data.run.workflowKey}?org={org}" class="hover:underline">
        {data.run.workflowKey}
      </a>
    </h1>
    <p class="text-muted-foreground mt-1 text-sm">
      Run {data.run.id} · version {data.run.workflowVersion} · {data.run.triggerType ?? 'manual'}
    </p>
  </div>
  <Badge variant={tone(data.run.status)}>{data.run.status}</Badge>
</div>

{#if data.run.error}
  <div class="border-destructive/40 bg-destructive/10 mt-6 rounded-md border p-4">
    <p class="text-destructive text-sm font-medium">This run failed</p>
    <p class="text-destructive mt-1 font-mono text-xs">{data.run.error}</p>
  </div>
{/if}

<dl class="mt-6 grid gap-4 rounded-lg border p-4 text-sm sm:grid-cols-3">
  <div>
    <dt class="text-muted-foreground">Started</dt>
    <dd class="mt-0.5">{when(data.run.startedAt)}</dd>
  </div>
  <div>
    <dt class="text-muted-foreground">Finished</dt>
    <dd class="mt-0.5">{when(data.run.finishedAt)}</dd>
  </div>
  <div>
    <dt class="text-muted-foreground">Tokens used</dt>
    <dd class="mt-0.5">{totalTokens > 0 ? totalTokens.toLocaleString() : '—'}</dd>
  </div>
</dl>

{#if data.run.status === 'waiting'}
  <p class="mt-6 rounded-md border px-3 py-2 text-sm">
    This run is paused and will continue on its own — nothing is running while it waits.
  </p>
{/if}

<!-- Steps -->
<h2 class="mt-8 text-lg font-medium">Steps</h2>
{#if completed.length === 0}
  <p class="text-muted-foreground mt-2 text-sm">No steps have completed yet.</p>
{:else}
  <ol class="mt-3 divide-y rounded-lg border">
    {#each completed as stepId (stepId)}
      <li class="px-4 py-2.5 text-sm">
        <code>{stepId}</code>
        {#if output?.results?.[stepId]}
          <pre class="text-muted-foreground mt-1 overflow-x-auto text-xs">{JSON.stringify(
              output.results[stepId],
              null,
              2,
            )}</pre>
        {/if}
      </li>
    {/each}
  </ol>
{/if}

<!-- Approvals -->
{#if data.approvals.length > 0}
  <h2 class="mt-8 text-lg font-medium">Approvals</h2>
  <ul class="mt-3 divide-y rounded-lg border">
    {#each data.approvals as approval (approval.id)}
      <li class="px-4 py-3 text-sm">
        <div class="flex items-center justify-between gap-4">
          <span class="font-medium">{approval.title}</span>
          <Badge variant={approval.status === 'pending' ? 'secondary' : 'default'}>
            {approval.status}
          </Badge>
        </div>
        {#if approval.decided_by}
          <p class="text-muted-foreground mt-1">
            {approval.status} by {approval.decided_by} · {when(approval.decided_at)}
            {#if approval.decision_note}— “{approval.decision_note}”{/if}
          </p>
        {/if}
      </li>
    {/each}
  </ul>
{/if}

<!-- Waits -->
{#if data.waits.length > 0}
  <h2 class="mt-8 text-lg font-medium">Waiting on</h2>
  <ul class="mt-3 divide-y rounded-lg border">
    {#each data.waits as wait (wait.id)}
      <li class="flex items-center justify-between gap-4 px-4 py-2.5 text-sm">
        <span><code>{wait.step_id}</code> — {wait.wait_key}</span>
        <Badge variant={wait.status === 'waiting' ? 'secondary' : 'default'}>{wait.status}</Badge>
      </li>
    {/each}
  </ul>
{/if}

<!-- Agent runs -->
{#if data.agent_runs.length > 0}
  <h2 class="mt-8 text-lg font-medium">Agent activity</h2>
  <ul class="mt-3 divide-y rounded-lg border">
    {#each data.agent_runs as run (run.id)}
      <li class="flex items-center justify-between gap-4 px-4 py-2.5 text-sm">
        <span>{run.model}</span>
        <span class="text-muted-foreground">
          {run.total_tokens.toLocaleString()} tokens · {run.status}
        </span>
      </li>
    {/each}
  </ul>
{/if}
