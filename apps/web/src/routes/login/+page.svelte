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

<svelte:head><title>Sign in · bmscore</title></svelte:head>

<AuthShell title="Sign in" description="Sign in to your operations dashboard">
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
      <Label for="email">Email</Label>
      <Input
        id="email"
        name="email"
        type="email"
        required
        autocomplete="email"
        value={form?.email ?? ''}
      />
    </div>

    <div class="space-y-2">
      <Label for="password">Password</Label>
      <Input
        id="password"
        name="password"
        type="password"
        required
        autocomplete="current-password"
      />
    </div>

    <Button type="submit" class="w-full" disabled={submitting}>
      {submitting ? 'Signing in…' : 'Sign in'}
    </Button>
  </form>

  {#snippet footer()}
    <span>
      <a class="text-brand-ink font-semibold hover:underline" href="/reset-password"
        >Forgot your password?</a
      >
      ·
      <a class="text-brand-ink font-semibold hover:underline" href="/register">Create an account</a>
    </span>
  {/snippet}
</AuthShell>
