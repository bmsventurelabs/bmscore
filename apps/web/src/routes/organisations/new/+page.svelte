<script lang="ts">
  import { enhance } from '$app/forms';
  import AuthShell from '$lib/components/auth-shell.svelte';
  import * as Alert from '$lib/components/ui/alert/index.js';
  import { Button } from '$lib/components/ui/button/index.js';
  import { Input } from '$lib/components/ui/input/index.js';
  import { Label } from '$lib/components/ui/label/index.js';

  let { form } = $props();
  let submitting = $state(false);
</script>

<svelte:head><title>New organisation · bmscore</title></svelte:head>

<AuthShell
  title="Create an organisation"
  description="Each organisation gets its own isolated database and file storage. Setting it up takes a few minutes."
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

    <div class="space-y-2">
      <Label for="capacityPolicy">Database capacity</Label>
      <select
        id="capacityPolicy"
        name="capacityPolicy"
        class="border-input bg-background ring-offset-background focus-visible:ring-ring flex h-10 w-full rounded-md border px-3 py-2 text-sm focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:outline-none"
      >
        <option value="economy" selected={form?.capacityPolicy === 'economy'}>
          Economy — scales to zero when idle
        </option>
        <option
          value="standard"
          selected={form?.capacityPolicy === undefined || form?.capacityPolicy === 'standard'}
        >
          Standard — kept warm
        </option>
        <option value="enterprise" selected={form?.capacityPolicy === 'enterprise'}>
          Enterprise — higher sustained capacity
        </option>
      </select>
      <p class="text-muted-foreground text-xs">
        Sets how much capacity this organisation's database can use. You can change it
        later.
      </p>
    </div>

    <Button type="submit" class="w-full" disabled={submitting}>
      {submitting ? 'Creating…' : 'Create organisation'}
    </Button>
  </form>
</AuthShell>
