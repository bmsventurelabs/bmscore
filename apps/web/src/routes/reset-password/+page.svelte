<script lang="ts">
  let { form } = $props();
  const stage = $derived(form?.stage ?? 'request');
</script>

<svelte:head><title>Reset password · bmscore</title></svelte:head>

<section class="card">
  <h1>Reset your password</h1>

  {#if form?.error}<p class="error">{form.error}</p>{/if}

  {#if stage === 'request'}
    <form method="POST" action="?/request">
      <label>
        Email
        <input name="email" type="email" required autocomplete="email" value={form?.email ?? ''} />
      </label>
      <button type="submit">Send reset code</button>
    </form>
  {:else}
    <p class="muted">Enter the code we sent to <strong>{form?.email}</strong>.</p>
    <form method="POST" action="?/confirm">
      <input type="hidden" name="email" value={form?.email} />
      <label>
        Reset code
        <input name="code" inputmode="numeric" required autocomplete="one-time-code" />
      </label>
      <label>
        New password
        <input
          name="password"
          type="password"
          required
          autocomplete="new-password"
          minlength="12"
        />
      </label>
      <button type="submit">Set new password</button>
    </form>
  {/if}

  <p class="muted"><a href="/login">Back to sign in</a></p>
</section>
