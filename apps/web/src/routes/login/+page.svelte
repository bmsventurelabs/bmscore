<script lang="ts">
  import { enhance } from '$app/forms';
  let { form } = $props();
  let submitting = $state(false);
</script>

<svelte:head><title>Sign in · bmscore</title></svelte:head>

<section class="card">
  <h1>Sign in</h1>

  {#if form?.error}<p class="error">{form.error}</p>{/if}

  <form
    method="POST"
    use:enhance={() => {
      submitting = true;
      return async ({ update }) => {
        await update();
        submitting = false;
      };
    }}
  >
    <label>
      Email
      <input name="email" type="email" required autocomplete="email" value={form?.email ?? ''} />
    </label>

    <label>
      Password
      <input name="password" type="password" required autocomplete="current-password" />
    </label>

    <button type="submit" disabled={submitting}>{submitting ? 'Signing in…' : 'Sign in'}</button>
  </form>

  <p class="muted">
    <a href="/reset-password">Forgot your password?</a> ·
    <a href="/register">Create an account</a>
  </p>
</section>
