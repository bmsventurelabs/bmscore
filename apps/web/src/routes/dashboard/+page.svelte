<script lang="ts">
  import { invalidateAll } from '$app/navigation';
  import { onDestroy } from 'svelte';

  let { data } = $props();

  const provisioning = $derived(data.selected.tenant_status === 'provisioning');

  // While a tenant is coming up, poll for status. Aurora creation takes minutes, so a
  // 5-second interval is responsive without hammering the API.
  let timer: ReturnType<typeof setInterval> | undefined;
  $effect(() => {
    clearInterval(timer);
    if (provisioning) {
      timer = setInterval(() => void invalidateAll(), 5000);
    }
  });
  onDestroy(() => clearInterval(timer));
</script>

<svelte:head><title>Dashboard · bmscore</title></svelte:head>

<section class="dashboard">
  <div class="row">
    <div>
      <h1>{data.selected.name}</h1>
      <p class="muted">Signed in as {data.selected.role}</p>
    </div>
    <form method="POST" action="/logout">
      <button type="submit" class="link">Sign out</button>
    </form>
  </div>

  {#if data.organisations.length > 1}
    <nav class="orgs">
      {#each data.organisations as org (org.organisation_id)}
        <a
          href="/dashboard?org={org.organisation_id}"
          class:active={org.organisation_id === data.selected.organisation_id}
        >
          {org.name}
        </a>
      {/each}
    </nav>
  {/if}

  {#if provisioning}
    <div class="card status">
      <h2>Setting up your workspace</h2>
      <p class="muted">
        We're creating a dedicated database and file storage for this organisation. This usually
        takes a few minutes — the page updates itself.
      </p>
      <div class="spinner" aria-label="Provisioning in progress"></div>
    </div>
  {:else if data.selected.tenant_status === 'failed'}
    <div class="card error-card">
      <h2>Setup did not complete</h2>
      <p>Provisioning for this organisation failed. Please contact support.</p>
    </div>
  {:else if data.tenantError}
    <div class="card error-card">
      <h2>Tenant database unreachable</h2>
      <p>{data.tenantError}</p>
    </div>
  {:else if data.dashboard}
    <div class="card">
      <h2>Workspace ready</h2>
      <p class="muted">
        This page read the values below from your organisation's own database, over a connection
        resolved for this tenant alone.
      </p>
      <dl>
        <div>
          <dt>Database</dt>
          <dd><code>{data.dashboard.tenant.database_name}</code></dd>
        </div>
        <div>
          <dt>Connected as</dt>
          <dd><code>{data.dashboard.tenant.connected_as}</code></dd>
        </div>
        <div>
          <dt>Migrations applied</dt>
          <dd>{data.dashboard.tenant.migrations_applied}</dd>
        </div>
        <div>
          <dt>Schema version</dt>
          <dd>{data.dashboard.tenant.schema_version}</dd>
        </div>
      </dl>
    </div>
  {/if}

  <p class="muted"><a href="/organisations/new">Create another organisation</a></p>
</section>
