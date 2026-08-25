<script lang="ts">
  import { page } from '$app/state';
  import { orgSwitchHref } from '$lib/url';
  import { Button } from '$lib/components/ui/button/index.js';
  import * as DropdownMenu from '$lib/components/ui/dropdown-menu/index.js';
  import { Separator } from '$lib/components/ui/separator/index.js';
  import { toggleMode } from 'mode-watcher';
  import HouseIcon from '@lucide/svelte/icons/house';
  import DatabaseIcon from '@lucide/svelte/icons/database';
  import WorkflowIcon from '@lucide/svelte/icons/workflow';
  import ListChecksIcon from '@lucide/svelte/icons/list-checks';
  import InboxIcon from '@lucide/svelte/icons/inbox';
  import BotIcon from '@lucide/svelte/icons/bot';
  import SettingsIcon from '@lucide/svelte/icons/settings';
  import ChevronsUpDownIcon from '@lucide/svelte/icons/chevrons-up-down';
  import SunIcon from '@lucide/svelte/icons/sun';
  import MoonIcon from '@lucide/svelte/icons/moon';

  let { data, children } = $props();

  /*
   * Workflows, Runs and Approvals are Phase 4. plan.md §43 lists them, but a nav item
   * leading to an empty page is worse than no nav item, so they arrive with the
   * features. Agents landed in Phase 3; workflows, runs and approvals in Phase 4,
   * completing plan.md §43's navigation.
   */
  const links = [
    { href: '/dashboard', label: 'Home', icon: HouseIcon },
    { href: '/data', label: 'Data', icon: DatabaseIcon },
    { href: '/agents', label: 'Agents', icon: BotIcon },
    { href: '/workflows', label: 'Workflows', icon: WorkflowIcon },
    { href: '/runs', label: 'Runs', icon: ListChecksIcon },
    { href: '/approvals', label: 'Approvals', icon: InboxIcon },
    { href: '/settings', label: 'Settings', icon: SettingsIcon },
  ];

  const orgHref = (href: string) => `${href}?org=${data.selected.organisation_id}`;
  const isActive = (href: string) =>
    page.url.pathname === href || page.url.pathname.startsWith(`${href}/`);
</script>

<div class="flex min-h-screen flex-col bg-background md:flex-row">
  <aside
    class="flex shrink-0 flex-col gap-1 border-b border-sidebar-border bg-sidebar p-3 md:h-screen md:w-60 md:border-r md:border-b-0"
  >
    <div class="flex items-center justify-between gap-2">
      <a href={orgHref('/dashboard')} class="px-2 py-1 text-sm font-semibold tracking-tight"
        >bmscore</a
      >
      <Button variant="ghost" size="icon" onclick={toggleMode} aria-label="Toggle theme">
        <SunIcon class="size-4 dark:hidden" />
        <MoonIcon class="hidden size-4 dark:block" />
      </Button>
    </div>

    <!-- Organisation switcher (plan.md line 1721). -->
    <DropdownMenu.Root>
      <DropdownMenu.Trigger>
        {#snippet child({ props })}
          <Button {...props} variant="outline" class="w-full justify-between font-normal">
            <span class="truncate">{data.selected.name}</span>
            <ChevronsUpDownIcon class="size-4 shrink-0 opacity-60" />
          </Button>
        {/snippet}
      </DropdownMenu.Trigger>
      <DropdownMenu.Content class="w-56" align="start">
        <DropdownMenu.Label>Organisations</DropdownMenu.Label>
        <DropdownMenu.Separator />
        {#each data.organisations as org (org.organisation_id)}
          <DropdownMenu.Item>
            {#snippet child({ props })}
              <a {...props} href={orgSwitchHref(page.url.pathname, org.organisation_id)}>
                <span class="truncate">{org.name}</span>
                {#if org.organisation_id === data.selected.organisation_id}
                  <span class="ml-auto text-xs text-muted-foreground">current</span>
                {/if}
              </a>
            {/snippet}
          </DropdownMenu.Item>
        {/each}
        <DropdownMenu.Separator />
        <DropdownMenu.Item>
          {#snippet child({ props })}
            <a {...props} href="/organisations/new">New organisation</a>
          {/snippet}
        </DropdownMenu.Item>
      </DropdownMenu.Content>
    </DropdownMenu.Root>

    <Separator class="my-2" />

    <nav class="flex gap-1 md:flex-col">
      {#each links as link (link.href)}
        {@const Icon = link.icon}
        <a
          href={orgHref(link.href)}
          class="flex items-center gap-2 rounded-md px-2 py-1.5 text-sm transition-colors
                 {isActive(link.href)
            ? 'bg-sidebar-accent font-medium text-sidebar-accent-foreground'
            : 'text-muted-foreground hover:bg-sidebar-accent/60 hover:text-sidebar-accent-foreground'}"
          aria-current={isActive(link.href) ? 'page' : undefined}
        >
          <Icon class="size-4" />
          {link.label}
        </a>
      {/each}
    </nav>

    <form method="POST" action="/logout" class="mt-auto hidden md:block">
      <Button
        type="submit"
        variant="ghost"
        size="sm"
        class="w-full justify-start text-muted-foreground"
      >
        Sign out
      </Button>
    </form>
  </aside>

  <main class="min-w-0 flex-1 overflow-x-hidden">
    {@render children()}
  </main>
</div>
