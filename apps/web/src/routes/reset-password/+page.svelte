<script lang="ts">
  import AuthShell from '$lib/components/auth-shell.svelte';
  import KeyRoundIcon from '@lucide/svelte/icons/key-round';
  import * as Alert from '$lib/components/ui/alert/index.js';
  import { Button } from '$lib/components/ui/button/index.js';
  import { Input } from '$lib/components/ui/input/index.js';
  import { Label } from '$lib/components/ui/label/index.js';

  let { form } = $props();
  const stage = $derived(form?.stage ?? 'request');
</script>

<svelte:head><title>Reset password · bmscore</title></svelte:head>

<AuthShell
  title="Reset your password"
  description="We will email you a code to set a new one"
  icon={KeyRoundIcon}
>
  {#if form?.error}
    <Alert.Root variant="destructive"
      ><Alert.Description>{form.error}</Alert.Description></Alert.Root
    >
  {/if}

  {#if stage === 'request'}
    <form method="POST" action="?/request" class="space-y-4">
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
      <Button type="submit" class="w-full">Send reset code</Button>
    </form>
  {:else}
    <p class="text-sm text-muted-foreground">
      Enter the code we sent to <strong class="text-foreground">{form?.email}</strong>.
    </p>
    <form method="POST" action="?/confirm" class="space-y-4">
      <input type="hidden" name="email" value={form?.email} />
      <div class="space-y-2">
        <Label for="code">Reset code</Label>
        <Input id="code" name="code" inputmode="numeric" required autocomplete="one-time-code" />
      </div>
      <div class="space-y-2">
        <Label for="password">New password</Label>
        <Input
          id="password"
          name="password"
          type="password"
          required
          autocomplete="new-password"
          minlength={12}
        />
      </div>
      <Button type="submit" class="w-full">Set new password</Button>
    </form>
  {/if}

  {#snippet footer()}
    <a class="text-brand-ink font-semibold hover:underline" href="/login">Back to sign in</a>
  {/snippet}
</AuthShell>
