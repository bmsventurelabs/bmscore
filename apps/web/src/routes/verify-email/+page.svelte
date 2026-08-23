<script lang="ts">
  let { data, form } = $props();
  const email = $derived(form?.email ?? data.email);
</script>

<svelte:head><title>Confirm your email · bmscore</title></svelte:head>

<section class="card">
  <h1>Confirm your email</h1>
  <p class="muted">We sent a confirmation code to <strong>{email}</strong>.</p>

  {#if form?.error}<p class="error">{form.error}</p>{/if}
  {#if form?.sent}<p class="success">A new code is on its way.</p>{/if}

  <form method="POST" action="?/confirm">
    <input type="hidden" name="email" value={email} />
    <label>
      Confirmation code
      <input name="code" inputmode="numeric" required autocomplete="one-time-code" />
    </label>
    <button type="submit">Confirm</button>
  </form>

  <form method="POST" action="?/resend">
    <input type="hidden" name="email" value={email} />
    <button type="submit" class="link">Send a new code</button>
  </form>
</section>
