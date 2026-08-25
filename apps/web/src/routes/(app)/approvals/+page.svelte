<script lang="ts">
  /**
   * The approvals inbox (plan.md §47).
   *
   * One list, pending first. Deciding here records the decision and hands the workflow
   * back to the worker to continue — the page does not wait for the run to finish,
   * because a resumed run can take as long as its remaining steps do.
   */
  import { enhance } from '$app/forms';
  import { orgAction } from '$lib/url';
  import { Button } from '$lib/components/ui/button';
  import { Badge } from '$lib/components/ui/badge';
  import type { ActionData, PageData } from './$types';

  let { data, form }: { data: PageData; form: ActionData } = $props();
  // Layout data, not the URL — see the note in $lib/url.ts.
  const org = $derived(data.selected.organisation_id);

  const pending = $derived(data.approvals.filter((a) => a.status === 'pending'));
  const decided = $derived(data.approvals.filter((a) => a.status !== 'pending'));

  const when = (iso: string) => new Date(iso).toLocaleString();
</script>

<h1 class="text-2xl font-semibold tracking-tight">Approvals</h1>
<p class="text-muted-foreground mt-1 text-sm">
  Decisions workflows and agents have asked a person to make.
</p>

{#if form?.error}
  <p
    class="border-destructive/40 bg-destructive/10 text-destructive mt-4 rounded-md border px-3 py-2 text-sm"
  >
    {form.error}
  </p>
{:else if form && 'decided' in form && form.decided}
  <p class="mt-4 rounded-md border px-3 py-2 text-sm">
    Recorded. The workflow continues in the background.
  </p>
{/if}

{#if pending.length === 0}
  <p class="text-muted-foreground mt-8 text-sm">Nothing is waiting on you.</p>
{:else}
  <ul class="mt-6 space-y-3">
    {#each pending as approval (approval.id)}
      <li class="bg-card rounded-lg border p-4">
        <div class="flex items-start justify-between gap-4">
          <div class="min-w-0">
            <p class="font-medium">{approval.title}</p>
            {#if approval.description}
              <p class="text-muted-foreground mt-1 text-sm">{approval.description}</p>
            {/if}
            <p class="text-muted-foreground mt-2 text-xs">
              {#if approval.workflowRunId !== null}
                <a href="/runs/{approval.workflowRunId}?org={org}" class="hover:underline">
                  {approval.workflowKey ?? 'Workflow'} · run {approval.workflowRunId}
                </a>
                ·
              {/if}
              Requested {when(approval.createdAt)}
              {#if approval.requestedBy}by {approval.requestedBy}{/if}
            </p>
          </div>
        </div>

        <form
          method="POST"
          action={orgAction('decide', org)}
          use:enhance
          class="mt-3 flex flex-wrap items-end gap-2"
        >
          <input type="hidden" name="id" value={approval.id} />
          <label class="min-w-48 flex-1 text-sm">
            <span class="sr-only">Note</span>
            <input
              name="note"
              placeholder="Add a note (optional)"
              class="border-input-border bg-input w-full rounded-md border px-3 py-1.5 text-sm"
            />
          </label>
          <Button type="submit" name="status" value="approved">Approve</Button>
          <Button type="submit" name="status" value="rejected" variant="outline">Reject</Button>
        </form>
      </li>
    {/each}
  </ul>
{/if}

{#if decided.length > 0}
  <h2 class="mt-10 text-lg font-medium">Recently decided</h2>
  <ul class="mt-3 divide-y rounded-lg border">
    {#each decided.slice(0, 20) as approval (approval.id)}
      <li class="flex items-center justify-between gap-4 px-4 py-2.5 text-sm">
        <div class="min-w-0">
          <span class="font-medium">{approval.title}</span>
          <span class="text-muted-foreground">
            — {approval.decidedBy ?? 'someone'}, {when(approval.decidedAt ?? approval.createdAt)}
          </span>
        </div>
        <Badge variant={approval.status === 'rejected' ? 'destructive' : 'default'}>
          {approval.status}
        </Badge>
      </li>
    {/each}
  </ul>
{/if}
