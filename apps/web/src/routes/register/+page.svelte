<script lang="ts">
  import { enhance } from '$app/forms';
  import AuthShell from '$lib/components/auth-shell.svelte';
  import UserPlusIcon from '@lucide/svelte/icons/user-plus';
  import * as Alert from '$lib/components/ui/alert/index.js';
  import { Button } from '$lib/components/ui/button/index.js';
  import { Input } from '$lib/components/ui/input/index.js';
  import { Label } from '$lib/components/ui/label/index.js';

  let { form } = $props();
  let submitting = $state(false);
</script>

<svelte:head><title>Create account · bmscore</title></svelte:head>

<AuthShell
  title="Create your account"
  description="A few details and you are set up"
  icon={UserPlusIcon}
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
      <Label for="fullName">Full name</Label>
      <Input id="fullName" name="fullName" type="text" autocomplete="name" />
    </div>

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
        autocomplete="new-password"
        minlength={12}
      />
      <p class="text-xs text-muted-foreground">
        At least 12 characters, with upper case, lower case and a digit.
      </p>
    </div>

    <Button type="submit" class="w-full" disabled={submitting}>
      {submitting ? 'Creating account…' : 'Create account'}
    </Button>
  </form>

  {#snippet footer()}
    <span
      >Already have an account? <a
        class="text-brand-ink font-semibold hover:underline"
        href="/login">Sign in</a
      ></span
    >
  {/snippet}
</AuthShell>
