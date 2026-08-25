<script lang="ts">
  import { enhance } from '$app/forms';
  import AuthShell from '$lib/components/auth-shell.svelte';
  import Building2Icon from '@lucide/svelte/icons/building-2';
  import * as Alert from '$lib/components/ui/alert/index.js';
  import { Button } from '$lib/components/ui/button/index.js';
  import { Input } from '$lib/components/ui/input/index.js';
  import { Label } from '$lib/components/ui/label/index.js';

  let { data, form } = $props();
  let submitting = $state(false);

  /**
   * `null` until the user actually picks one, so the default below stays live: reading
   * `data`/`form` in a `$state` initialiser would capture only their first value and
   * leave the select stuck on a stale default after a failed submit.
   */
  let chosenPlanKey = $state<string | null>(null);

  const defaultPlanKey = $derived(
    form?.planKey ??
      data.plans.find((plan) => plan.infra_mode === 'dedicated')?.key ??
      data.plans[0]?.key ??
      '',
  );
  const effectivePlanKey = $derived(chosenPlanKey ?? defaultPlanKey);

  // Capacity only means anything for a dedicated plan — a shared tenant does not size
  // anything, because the shared cluster's capacity belongs to the cluster.
  const dedicatedSelected = $derived(
    data.plans.find((plan) => plan.key === effectivePlanKey)?.infra_mode !== 'shared',
  );

  function planLabel(plan: (typeof data.plans)[number]): string {
    const infra = plan.infra_mode === 'shared' ? 'shared database' : 'dedicated database cluster';
    const trial = plan.is_trial && plan.trial_days ? `, ${String(plan.trial_days)}-day trial` : '';
    return `${plan.name} — ${infra}${trial}`;
  }
</script>

<svelte:head><title>New organisation · bmscore</title></svelte:head>

<AuthShell
  title="Create an organisation"
  description="Each organisation gets its own isolated database and file storage. Setting it up takes a few minutes."
  icon={Building2Icon}
>
  {#if form?.error}
    <Alert.Root variant="destructive"
      ><Alert.Description>{form.error}</Alert.Description></Alert.Root
    >
  {/if}

  <form
    method="POST"
    class="space-y-4"
    use:enhance={() => {
      submitting = true;
      return async ({ update }) => {
        await update();
        submitting = false;
      };
    }}
  >
    <div class="space-y-2">
      <Label for="name">Organisation name</Label>
      <Input id="name" name="name" type="text" required maxlength={200} value={form?.name ?? ''} />
    </div>

    {#if data.plans.length > 0}
      <div class="space-y-2">
        <Label for="planKey">Plan</Label>
        <select
          id="planKey"
          name="planKey"
          value={effectivePlanKey}
          onchange={(event) => (chosenPlanKey = event.currentTarget.value)}
          class="border-input-border bg-input ring-offset-background focus-visible:ring-ring flex h-10 w-full rounded-md border px-3 py-2 text-sm focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:outline-none"
        >
          {#each data.plans as plan (plan.key)}
            <option value={plan.key}>{planLabel(plan)}</option>
          {/each}
        </select>
        <p class="text-muted-foreground text-xs">
          A shared plan puts this organisation's database on infrastructure it shares with others —
          cheaper, and still fully isolated from them. A dedicated plan gives it a database cluster
          of its own.
        </p>
      </div>
    {/if}

    {#if dedicatedSelected}
      <div class="space-y-2">
        <Label for="capacityPolicy">Database capacity</Label>
        <select
          id="capacityPolicy"
          name="capacityPolicy"
          class="border-input-border bg-input ring-offset-background focus-visible:ring-ring flex h-10 w-full rounded-md border px-3 py-2 text-sm focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:outline-none"
        >
          <option value="">Use the plan's default</option>
          <option value="economy" selected={form?.capacityPolicy === 'economy'}>
            Economy — scales to zero when idle
          </option>
          <option value="standard" selected={form?.capacityPolicy === 'standard'}>
            Standard — kept warm
          </option>
          <option value="enterprise" selected={form?.capacityPolicy === 'enterprise'}>
            Enterprise — higher sustained capacity
          </option>
        </select>
        <p class="text-muted-foreground text-xs">
          Sets how much capacity this organisation's own database cluster can use. It cannot be
          changed after the organisation is created.
        </p>
      </div>
    {/if}

    <Button type="submit" class="w-full" disabled={submitting}>
      {submitting ? 'Creating…' : 'Create organisation'}
    </Button>
  </form>
</AuthShell>
