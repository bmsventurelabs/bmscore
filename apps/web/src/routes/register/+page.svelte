<script lang="ts">
  import { enhance } from '$app/forms';
  let { form } = $props();
  let submitting = $state(false);
</script>

<svelte:head><title>Create account · bmscore</title></svelte:head>

<section class="card">
  <h1>Create your account</h1>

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
      Full name
      <input name="fullName" type="text" autocomplete="name" />
    </label>

    <label>
      Email
      <input name="email" type="email" required autocomplete="email" value={form?.email ?? ''} />
    </label>

    <label>
      Password
      <input name="password" type="password" required autocomplete="new-password" minlength="12" />
      <small>At least 12 characters, with upper case, lower case and a digit.</small>
    </label>

    <button type="submit" disabled={submitting}>
      {submitting ? 'Creating account…' : 'Create account'}
    </button>
  </form>

  <p class="muted">Already have an account? <a href="/login">Sign in</a></p>
</section>
