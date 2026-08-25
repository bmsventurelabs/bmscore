<script lang="ts">
  import AuthShell from '$lib/components/auth-shell.svelte';
  import MailCheckIcon from '@lucide/svelte/icons/mail-check';
  import * as Alert from '$lib/components/ui/alert/index.js';
  import { Button } from '$lib/components/ui/button/index.js';
  import { Input } from '$lib/components/ui/input/index.js';
  import { Label } from '$lib/components/ui/label/index.js';

  let { data, form } = $props();
  const email = $derived(form?.email ?? data.email);
</script>

<svelte:head><title>Confirm your email · bmscore</title></svelte:head>

<AuthShell
  title="Confirm your email"
  description="We sent you a code. Enter it below to finish signing up."
  icon={MailCheckIcon}
>
  <p class="text-sm text-muted-foreground">
    We sent a confirmation code to <strong class="text-foreground">{email}</strong>.
  </p>

  {#if form?.error}
    <Alert.Root variant="destructive"
      ><Alert.Description>{form.error}</Alert.Description></Alert.Root
    >
  {/if}
  {#if form?.sent}
    <Alert.Root><Alert.Description>A new code is on its way.</Alert.Description></Alert.Root>
  {/if}

  <form method="POST" action="?/confirm" class="space-y-4">
    <input type="hidden" name="email" value={email} />
    <div class="space-y-2">
      <Label for="code">Confirmation code</Label>
      <Input id="code" name="code" inputmode="numeric" required autocomplete="one-time-code" />
    </div>
    <Button type="submit" class="w-full">Confirm</Button>
  </form>

  <form method="POST" action="?/resend">
    <input type="hidden" name="email" value={email} />
    <Button type="submit" variant="ghost" size="sm" class="w-full">Send a new code</Button>
  </form>
</AuthShell>
