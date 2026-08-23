<script lang="ts">
  import { enhance } from '$app/forms';
  let { form } = $props();
  let submitting = $state(false);
</script>

<svelte:head><title>New organisation · bmscore</title></svelte:head>

<section class="card">
  <h1>Create an organisation</h1>
  <p class="muted">
    Each organisation gets its own isolated database and file storage. Setting it up takes a few
    minutes.
  </p>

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
      Organisation name
      <input name="name" type="text" required maxlength="200" value={form?.name ?? ''} />
    </label>
    <button type="submit" disabled={submitting}>
      {submitting ? 'Creating…' : 'Create organisation'}
    </button>
  </form>
</section>
