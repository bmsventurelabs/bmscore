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
    <Button type="submit" class="w-full" disabled={submitting}>
      {submitting ? 'Creating…' : 'Create organisation'}
    </Button>
  </form>
</AuthShell>
