<script lang="ts">
  /**
   * The workflow builder — a vertical step list, not a canvas (plan.md §46 line 1804).
   *
   * Steps are edited as an array in component state and submitted as one JSON blob,
   * because the shape is nested and variable-length. The server re-validates it against
   * the same Zod schema the engine compiles from, so the browser is a convenience, never
   * the thing that decides whether a definition is valid.
   */
  import { untrack } from 'svelte';
  import { enhance } from '$app/forms';
  import { orgAction } from '$lib/url';
  import { Button } from '$lib/components/ui/button';
  import { Badge } from '$lib/components/ui/badge';
  import PlusIcon from '@lucide/svelte/icons/plus';
  import TrashIcon from '@lucide/svelte/icons/trash-2';
  import ArrowUpIcon from '@lucide/svelte/icons/arrow-up';
  import ArrowDownIcon from '@lucide/svelte/icons/arrow-down';
  import type { ActionData, PageData } from './$types';

  let { data, form }: { data: PageData; form: ActionData } = $props();

  // Layout data, not the URL — see the note in $lib/url.ts.
  const org = $derived(data.selected.organisation_id);

  const STEP_TYPES = [
    { value: 'record.find', label: 'Find records' },
    { value: 'record.create', label: 'Create record' },
    { value: 'record.update', label: 'Update record' },
    { value: 'agent.run', label: 'Run agent' },
    { value: 'condition', label: 'Condition' },
    { value: 'approval.request', label: 'Request approval' },
    { value: 'wait.record', label: 'Wait for record change' },
    { value: 'workflow.start', label: 'Start workflow' },
  ] as const;

  interface Step {
    id: string;
    type: string;
    [key: string]: unknown;
  }

  /**
   * The step list is seeded from the saved draft once, on purpose.
   *
   * `steps` is what the person is editing. Re-deriving it from `data` would mean every
   * form action on this page — saving, publishing, adding a trigger — silently replaced
   * their unsaved edits with whatever the server last stored. `untrack` says that is
   * deliberate rather than an oversight.
   */
  let steps = $state<Step[]>(
    untrack(() => structuredClone((data.definition as { steps?: Step[] } | null)?.steps ?? [])),
  );

  /** Step ids must start with a letter and stay unique — they become node names. */
  function nextId(type: string): string {
    const base = type.replace(/[^a-z]/g, '_').replace(/^_+/, '') || 'step';
    let n = 1;
    while (steps.some((s) => s.id === `${base}_${String(n)}`)) n += 1;
    return `${base}_${String(n)}`;
  }

  function addStep(type: string) {
    const step: Step = { id: nextId(type), type };
    if (type === 'record.find') Object.assign(step, { collection: '', filters: [], limit: 50 });
    if (type === 'record.create') Object.assign(step, { collection: '', values: {} });
    if (type === 'record.update')
      Object.assign(step, { collection: '', record_id: { $ref: 'trigger.record_id' }, values: {} });
    if (type === 'agent.run')
      Object.assign(step, { agent_key: '', message: { $ref: 'trigger.record_id' } });
    if (type === 'condition')
      Object.assign(step, { when: { left: { $ref: '' }, op: 'eq', right: '' } });
    if (type === 'approval.request') Object.assign(step, { title: 'Approval required' });
    if (type === 'wait.record')
      Object.assign(step, {
        collection: '',
        record_id: { $ref: 'trigger.record_id' },
        field: '',
        equals: '',
      });
    if (type === 'workflow.start') Object.assign(step, { workflow_key: '' });
    steps = [...steps, step];
  }

  function move(index: number, by: number) {
    const target = index + by;
    if (target < 0 || target >= steps.length) return;
    const copy = [...steps];
    const [moved] = copy.splice(index, 1);
    if (moved) copy.splice(target, 0, moved);
    steps = copy;
  }

  function remove(index: number) {
    steps = steps.filter((_, i) => i !== index);
  }

  /**
   * Chains the steps in the order shown before submitting.
   *
   * The list is the user's mental model — "then this, then that" — so `next` is derived
   * from position rather than being another field to keep in sync by hand. Branching
   * steps keep whatever targets they were given.
   */
  const definitionJson = $derived(
    JSON.stringify({
      steps: steps.map((step, index) => {
        const next = steps[index + 1]?.id ?? null;
        if (step.type === 'condition') {
          return { ...step, if_true: step.if_true ?? next, if_false: step.if_false ?? null };
        }
        if (step.type === 'approval.request') {
          return {
            ...step,
            on_approved: step.on_approved ?? next,
            on_rejected: step.on_rejected ?? null,
          };
        }
        return { ...step, next };
      }),
    }),
  );

  const fieldsOf = (collectionKey: unknown) =>
    data.collections.find((c) => c.key === collectionKey)?.fields ?? [];

  /** Values and filters are edited as JSON — the builder stops short of a form-per-field. */
  function jsonField(step: Step, key: string): string {
    return JSON.stringify(step[key] ?? {}, null, 0);
  }
  function setJsonField(step: Step, key: string, raw: string) {
    try {
      step[key] = JSON.parse(raw);
    } catch {
      // Leave the last valid value in place; the textarea keeps showing what was typed.
    }
  }
  function refValue(step: Step, key: string): string {
    const value = step[key];
    if (value && typeof value === 'object' && '$ref' in value) return String(value.$ref);
    return String(value ?? '');
  }
  function setRef(step: Step, key: string, raw: string) {
    step[key] = raw.startsWith('trigger.') || raw.includes('.') ? { $ref: raw } : raw;
  }
</script>

<div class="flex items-start justify-between gap-4">
  <div>
    <div class="flex items-center gap-3">
      <h1 class="text-2xl font-semibold tracking-tight">{data.workflow.name}</h1>
      {#if data.workflow.currentVersion === null}
        <Badge variant="secondary">Draft</Badge>
      {:else}
        <Badge>Published v{data.workflow.currentVersion}</Badge>
      {/if}
    </div>
    {#if data.workflow.description}
      <p class="text-muted-foreground mt-1 text-sm">{data.workflow.description}</p>
    {/if}
  </div>

  <div class="flex shrink-0 gap-2">
    <form method="POST" action={orgAction('save', org)} use:enhance>
      <input type="hidden" name="definition" value={definitionJson} />
      <Button type="submit" variant="outline">Save draft</Button>
    </form>

    {#if data.latest_version !== null}
      <form method="POST" action={orgAction('publish', org)} use:enhance>
        <input type="hidden" name="version" value={data.latest_version} />
        <Button type="submit">Publish v{data.latest_version}</Button>
      </form>
    {/if}
  </div>
</div>

{#if form && 'error' in form && form.error}
  <p
    class="border-destructive/40 bg-destructive/10 text-destructive mt-4 rounded-md border px-3 py-2 text-sm"
  >
    {form.error}
  </p>
{:else if form && 'saved' in form && form.saved}
  <p class="mt-4 rounded-md border px-3 py-2 text-sm">
    Saved as version {form.saved}. Publish it to make it live.
  </p>
{:else if form && 'published' in form && form.published}
  <p class="mt-4 rounded-md border px-3 py-2 text-sm">Version {form.published} is now live.</p>
{/if}

<!-- Steps -->
<h2 class="mt-8 text-lg font-medium">Steps</h2>
<p class="text-muted-foreground text-sm">
  Steps run top to bottom. A condition or approval can send the run somewhere else.
</p>

<div class="mt-4 space-y-3">
  {#each steps as step, index (step.id)}
    <div class="bg-card rounded-lg border p-4">
      <div class="flex items-center justify-between gap-3">
        <div class="flex items-center gap-2">
          <span class="text-muted-foreground text-xs tabular-nums">{index + 1}</span>
          <span class="font-medium">
            {STEP_TYPES.find((t) => t.value === step.type)?.label ?? step.type}
          </span>
          <code class="text-muted-foreground text-xs">{step.id}</code>
        </div>
        <div class="flex gap-1">
          <Button variant="ghost" size="sm" onclick={() => move(index, -1)} aria-label="Move up">
            <ArrowUpIcon class="size-3.5" />
          </Button>
          <Button variant="ghost" size="sm" onclick={() => move(index, 1)} aria-label="Move down">
            <ArrowDownIcon class="size-3.5" />
          </Button>
          <Button variant="ghost" size="sm" onclick={() => remove(index)} aria-label="Remove step">
            <TrashIcon class="size-3.5" />
          </Button>
        </div>
      </div>

      <div class="mt-3 grid gap-3 sm:grid-cols-2">
        {#if 'collection' in step}
          <label class="text-sm">
            <span class="font-medium">Collection</span>
            <select
              bind:value={step.collection}
              class="border-input-border bg-input mt-1 w-full rounded-md border px-2 py-1.5 text-sm"
            >
              <option value="">Choose…</option>
              {#each data.collections as collection (collection.key)}
                <option value={collection.key}>{collection.name}</option>
              {/each}
            </select>
          </label>
        {/if}

        {#if step.type === 'agent.run'}
          <label class="text-sm">
            <span class="font-medium">Agent</span>
            <select
              bind:value={step.agent_key}
              class="border-input-border bg-input mt-1 w-full rounded-md border px-2 py-1.5 text-sm"
            >
              <option value="">Choose…</option>
              {#each data.agents.filter((a) => a.status === 'published') as agent (agent.key)}
                <option value={agent.key}>{agent.name}</option>
              {/each}
            </select>
          </label>
          <label class="text-sm">
            <span class="font-medium">Message</span>
            <input
              value={refValue(step, 'message')}
              oninput={(e) => setRef(step, 'message', e.currentTarget.value)}
              placeholder="trigger.record_id"
              class="border-input-border bg-input mt-1 w-full rounded-md border px-2 py-1.5 text-sm"
            />
          </label>
        {/if}

        {#if step.type === 'record.update' || step.type === 'wait.record'}
          <label class="text-sm">
            <span class="font-medium">Record</span>
            <input
              value={refValue(step, 'record_id')}
              oninput={(e) => setRef(step, 'record_id', e.currentTarget.value)}
              placeholder="trigger.record_id"
              class="border-input-border bg-input mt-1 w-full rounded-md border px-2 py-1.5 text-sm"
            />
          </label>
        {/if}

        {#if step.type === 'wait.record'}
          <label class="text-sm">
            <span class="font-medium">Until field</span>
            <select
              bind:value={step.field}
              class="border-input-border bg-input mt-1 w-full rounded-md border px-2 py-1.5 text-sm"
            >
              <option value="">Choose…</option>
              {#each fieldsOf(step.collection) as field (field.key)}
                <option value={field.key}>{field.name}</option>
              {/each}
            </select>
          </label>
          <label class="text-sm">
            <span class="font-medium">Equals</span>
            <input
              value={String(step.equals ?? '')}
              oninput={(e) => (step.equals = e.currentTarget.value)}
              class="border-input-border bg-input mt-1 w-full rounded-md border px-2 py-1.5 text-sm"
            />
          </label>
        {/if}

        {#if step.type === 'approval.request'}
          <label class="text-sm sm:col-span-2">
            <span class="font-medium">Ask</span>
            <input
              value={String(step.title ?? '')}
              oninput={(e) => (step.title = e.currentTarget.value)}
              class="border-input-border bg-input mt-1 w-full rounded-md border px-2 py-1.5 text-sm"
            />
          </label>
        {/if}

        {#if step.type === 'workflow.start'}
          <label class="text-sm">
            <span class="font-medium">Workflow key</span>
            <input
              value={String(step.workflow_key ?? '')}
              oninput={(e) => (step.workflow_key = e.currentTarget.value)}
              class="border-input-border bg-input mt-1 w-full rounded-md border px-2 py-1.5 text-sm"
            />
          </label>
        {/if}

        {#if step.type === 'condition'}
          <label class="text-sm sm:col-span-2">
            <span class="font-medium">When (JSON)</span>
            <textarea
              rows="2"
              value={jsonField(step, 'when')}
              oninput={(e) => setJsonField(step, 'when', e.currentTarget.value)}
              class="border-input-border bg-input mt-1 w-full rounded-md border px-2 py-1.5 font-mono text-xs"
            ></textarea>
          </label>
        {/if}

        {#if step.type === 'record.create' || step.type === 'record.update'}
          <label class="text-sm sm:col-span-2">
            <span class="font-medium">Values (JSON)</span>
            <textarea
              rows="2"
              value={jsonField(step, 'values')}
              oninput={(e) => setJsonField(step, 'values', e.currentTarget.value)}
              class="border-input-border bg-input mt-1 w-full rounded-md border px-2 py-1.5 font-mono text-xs"
            ></textarea>
          </label>
        {/if}

        {#if step.type === 'record.find'}
          <label class="text-sm sm:col-span-2">
            <span class="font-medium">Filters (JSON)</span>
            <textarea
              rows="2"
              value={jsonField(step, 'filters')}
              oninput={(e) => setJsonField(step, 'filters', e.currentTarget.value)}
              class="border-input-border bg-input mt-1 w-full rounded-md border px-2 py-1.5 font-mono text-xs"
            ></textarea>
          </label>
        {/if}
      </div>
    </div>
  {/each}
</div>

<div class="mt-4 flex flex-wrap gap-2">
  {#each STEP_TYPES as type (type.value)}
    <Button variant="outline" size="sm" onclick={() => addStep(type.value)}>
      <PlusIcon class="size-3.5" />
      {type.label}
    </Button>
  {/each}
</div>

<!-- Triggers -->
<h2 class="mt-10 text-lg font-medium">Triggers</h2>
<p class="text-muted-foreground text-sm">What starts this workflow.</p>

{#if data.triggers.length > 0}
  <ul class="mt-3 divide-y rounded-lg border">
    {#each data.triggers as trigger (trigger.id)}
      <li class="flex items-center justify-between gap-4 px-4 py-2.5 text-sm">
        <div>
          <code>{trigger.triggerType}</code>
          {#if trigger.config.collection}
            <span class="text-muted-foreground">on {trigger.config.collection}</span>
          {/if}
          {#if trigger.config.schedule_expression}
            <span class="text-muted-foreground">{trigger.config.schedule_expression}</span>
          {/if}
          {#if trigger.config.fields?.length}
            <span class="text-muted-foreground"
              >when {trigger.config.fields.join(', ')} changes</span
            >
          {/if}
        </div>
        <form method="POST" action={orgAction('removeTrigger', org)} use:enhance>
          <input type="hidden" name="id" value={trigger.id} />
          <Button type="submit" variant="ghost" size="sm" aria-label="Remove trigger">
            <TrashIcon class="size-3.5" />
          </Button>
        </form>
      </li>
    {/each}
  </ul>
{/if}

<form
  method="POST"
  action={orgAction('addTrigger', org)}
  use:enhance
  class="bg-card mt-3 rounded-lg border p-4"
>
  <div class="grid gap-3 sm:grid-cols-4">
    <label class="text-sm">
      <span class="font-medium">Type</span>
      <select
        name="trigger_type"
        class="border-input-border bg-input mt-1 w-full rounded-md border px-2 py-1.5 text-sm"
      >
        <option value="record.created">Record created</option>
        <option value="record.updated">Record updated</option>
        <option value="schedule">Schedule</option>
        <option value="manual">Manual</option>
      </select>
    </label>

    <label class="text-sm">
      <span class="font-medium">Collection</span>
      <select
        name="collection"
        class="border-input-border bg-input mt-1 w-full rounded-md border px-2 py-1.5 text-sm"
      >
        <option value="">—</option>
        {#each data.collections as collection (collection.key)}
          <option value={collection.key}>{collection.name}</option>
        {/each}
      </select>
    </label>

    <label class="text-sm">
      <span class="font-medium">Only when fields change</span>
      <input
        name="fields"
        placeholder="status, priority"
        class="border-input-border bg-input mt-1 w-full rounded-md border px-2 py-1.5 text-sm"
      />
    </label>

    <label class="text-sm">
      <span class="font-medium">Schedule</span>
      <input
        name="schedule_expression"
        placeholder="rate(1 day)"
        class="border-input-border bg-input mt-1 w-full rounded-md border px-2 py-1.5 text-sm"
      />
    </label>
  </div>

  <Button type="submit" variant="outline" size="sm" class="mt-3">Add trigger</Button>
</form>

<!-- Recent runs -->
<h2 class="mt-10 text-lg font-medium">Recent runs</h2>
{#if data.runs.length === 0}
  <p class="text-muted-foreground mt-2 text-sm">This workflow has not run yet.</p>
{:else}
  <ul class="mt-3 divide-y rounded-lg border">
    {#each data.runs.slice(0, 10) as run (run.id)}
      <li class="flex items-center justify-between gap-4 px-4 py-2.5 text-sm">
        <a href="/runs/{run.id}?org={org}" class="hover:underline">Run {run.id}</a>
        <div class="flex items-center gap-3">
          <span class="text-muted-foreground">{run.triggerType ?? 'manual'}</span>
          <Badge variant={run.status === 'failed' ? 'destructive' : 'secondary'}>{run.status}</Badge
          >
        </div>
      </li>
    {/each}
  </ul>
{/if}
