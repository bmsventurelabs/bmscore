<script lang="ts">
  import * as Card from '$lib/components/ui/card/index.js';
  import { Button } from '$lib/components/ui/button/index.js';

  let { data } = $props();
</script>

<svelte:head><title>Settings · bmscore</title></svelte:head>

<div class="mx-auto max-w-2xl space-y-6 p-6">
  <h1 class="text-2xl font-semibold tracking-tight">Settings</h1>

  <Card.Root>
    <Card.Header>
      <Card.Title>Organisation</Card.Title>
    </Card.Header>
    <Card.Content>
      <dl class="grid gap-2 text-sm">
        <div class="flex justify-between gap-4 border-b py-2">
          <dt class="text-muted-foreground">Name</dt>
          <dd>{data.selected.name}</dd>
        </div>
        <div class="flex justify-between gap-4 border-b py-2">
          <dt class="text-muted-foreground">Your role</dt>
          <dd>{data.selected.role}</dd>
        </div>
        <div class="flex justify-between gap-4 py-2">
          <dt class="text-muted-foreground">Tenant status</dt>
          <dd>{data.selected.tenant_status}</dd>
        </div>
      </dl>
    </Card.Content>
  </Card.Root>

  <Card.Root>
    <Card.Header>
      <Card.Title>Account</Card.Title>
    </Card.Header>
    <Card.Content class="flex gap-2">
      <Button href="/organisations/new" variant="outline">New organisation</Button>
      <form method="POST" action="/logout">
        <Button type="submit" variant="ghost">Sign out</Button>
      </form>
    </Card.Content>
  </Card.Root>
</div>
