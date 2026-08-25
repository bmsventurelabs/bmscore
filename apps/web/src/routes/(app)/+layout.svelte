<script lang="ts">
  import { page } from '$app/state';
  import { orgSwitchHref } from '$lib/url';
  import { Badge } from '$lib/components/ui/badge/index.js';
  import { Button } from '$lib/components/ui/button/index.js';
  import * as DropdownMenu from '$lib/components/ui/dropdown-menu/index.js';
  import * as Sheet from '$lib/components/ui/sheet/index.js';
  import { toggleMode } from 'mode-watcher';
  import HouseIcon from '@lucide/svelte/icons/house';
  import DatabaseIcon from '@lucide/svelte/icons/database';
  import WorkflowIcon from '@lucide/svelte/icons/workflow';
  import ListChecksIcon from '@lucide/svelte/icons/list-checks';
  import InboxIcon from '@lucide/svelte/icons/inbox';
  import BotIcon from '@lucide/svelte/icons/bot';
  import SettingsIcon from '@lucide/svelte/icons/settings';
  import LayoutTemplateIcon from '@lucide/svelte/icons/layout-template';
  import ChevronsUpDownIcon from '@lucide/svelte/icons/chevrons-up-down';
  import MenuIcon from '@lucide/svelte/icons/menu';
  import SunIcon from '@lucide/svelte/icons/sun';
  import MoonIcon from '@lucide/svelte/icons/moon';
  import LogOutIcon from '@lucide/svelte/icons/log-out';

  let { data, children } = $props();
  let mobileNavOpen = $state(false);

  /**
   * Navigation, grouped.
   *
   * The seven items used to be one flat list, which gave no hint that Assistants,
   * Workflows and Activity are one story while Records and Approvals are another. Two
   * labels are plainer than they were: "Runs" and "Agents" are engineering words, and
   * the people using this run building sites and vehicle fleets.
   *
   * **The routes are unchanged.** `/runs` is still `/runs`, and the API still calls a
   * run a run — only what the sidebar says changed, so every link and bookmark still
   * resolves.
   */
  const groups = [
    {
      heading: null,
      links: [{ href: '/dashboard', label: 'Home', icon: HouseIcon, count: false }],
    },
    {
      heading: 'Your work',
      links: [
        { href: '/data', label: 'Records', icon: DatabaseIcon, count: false },
        { href: '/approvals', label: 'Approvals', icon: InboxIcon, count: true },
      ],
    },
    {
      heading: 'Automation',
      links: [
        { href: '/agents', label: 'Assistants', icon: BotIcon, count: false },
        { href: '/workflows', label: 'Workflows', icon: WorkflowIcon, count: false },
        { href: '/runs', label: 'Activity', icon: ListChecksIcon, count: false },
      ],
    },
    {
      heading: 'Set up',
      links: [
        // Templates existed and worked, but was reachable only from a button inside
        // Settings — which made the best on-ramp for a new tenant the hardest to find.
        { href: '/templates', label: 'Templates', icon: LayoutTemplateIcon, count: false },
        { href: '/settings', label: 'Settings', icon: SettingsIcon, count: false },
      ],
    },
  ];

  const orgHref = (href: string) => `${href}?org=${data.selected.organisation_id}`;
  const isActive = (href: string) =>
    page.url.pathname === href || page.url.pathname.startsWith(`${href}/`);

  const initials = $derived(
    data.selected.name
      .split(/\s+/)
      .slice(0, 2)
      .map((word) => word[0]?.toUpperCase() ?? '')
      .join(''),
  );
</script>

{#snippet navLinks(onNavigate: (() => void) | undefined)}
  <nav class="flex flex-col gap-5">
    {#each groups as group (group.heading ?? 'top')}
      <div class="flex flex-col gap-0.5">
        {#if group.heading}
          <h2 class="text-muted-foreground tracking-nav mb-1 px-3 text-xs uppercase">
            {group.heading}
          </h2>
        {/if}
        {#each group.links as link (link.href)}
          {@const Icon = link.icon}
          {@const active = isActive(link.href)}
          <a
            href={orgHref(link.href)}
            onclick={onNavigate}
            aria-current={active ? 'page' : undefined}
            class="flex min-h-11 items-center gap-3 border-l-[3px] px-3 text-sm transition-colors
              {active
              ? 'border-brand bg-sidebar-accent text-foreground font-semibold'
              : 'text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground border-transparent'}"
          >
            <Icon class="size-4 shrink-0 {active ? 'text-brand' : ''}" />
            <span class="flex-1">{link.label}</span>
            {#if link.count && data.pendingApprovals > 0}
              <Badge class="bg-brand text-brand-foreground">{data.pendingApprovals}</Badge>
            {/if}
          </a>
        {/each}
      </div>
    {/each}
  </nav>
{/snippet}

{#snippet accountMenu()}
  <DropdownMenu.Root>
    <DropdownMenu.Trigger>
      {#snippet child({ props })}
        <button
          {...props}
          class="hover:bg-sidebar-accent flex min-h-11 w-full items-center gap-3 px-3 text-left transition-colors"
        >
          <span
            class="bg-primary text-primary-foreground flex size-8 shrink-0 items-center justify-center text-xs"
            >{initials}</span
          >
          <span class="min-w-0 flex-1">
            <span class="block truncate text-sm font-semibold">{data.selected.name}</span>
            <span class="text-muted-foreground block truncate text-xs">{data.selected.role}</span>
          </span>
          <ChevronsUpDownIcon class="text-muted-foreground size-4 shrink-0" />
        </button>
      {/snippet}
    </DropdownMenu.Trigger>
    <DropdownMenu.Content class="w-56" align="start">
      <DropdownMenu.Item onclick={toggleMode} closeOnSelect={false}>
        <SunIcon class="size-4 dark:hidden" />
        <MoonIcon class="hidden size-4 dark:block" />
        <span class="dark:hidden">Dark theme</span>
        <span class="hidden dark:inline">Light theme</span>
      </DropdownMenu.Item>
      <DropdownMenu.Item>
        {#snippet child({ props })}
          <a {...props} href={orgHref('/settings')}>
            <SettingsIcon class="size-4" /> Settings
          </a>
        {/snippet}
      </DropdownMenu.Item>
      <DropdownMenu.Separator />
      <!--
        Sign out used to be `hidden md:block` in the sidebar, so on a phone there was no
        way to sign out at all. It lives here now, and the mobile drawer renders this
        same snippet.
      -->
      <DropdownMenu.Item variant="destructive">
        {#snippet child({ props })}
          <form method="POST" action="/logout" class="contents">
            <button {...props} type="submit" class="w-full">
              <LogOutIcon class="size-4" /> Sign out
            </button>
          </form>
        {/snippet}
      </DropdownMenu.Item>
    </DropdownMenu.Content>
  </DropdownMenu.Root>
{/snippet}

{#snippet orgSwitcher()}
  <DropdownMenu.Root>
    <DropdownMenu.Trigger>
      {#snippet child({ props })}
        <Button {...props} variant="outline" size="sm" class="w-full justify-between">
          <span class="truncate">{data.selected.name}</span>
          <ChevronsUpDownIcon class="size-4 shrink-0 opacity-60" />
        </Button>
      {/snippet}
    </DropdownMenu.Trigger>
    <DropdownMenu.Content class="w-56" align="start">
      {#each data.organisations as org (org.organisation_id)}
        <DropdownMenu.Item>
          {#snippet child({ props })}
            <a {...props} href={orgSwitchHref(page.url.pathname, org.organisation_id)}>
              <span class="truncate">{org.name}</span>
              {#if org.organisation_id === data.selected.organisation_id}
                <span class="text-brand-ink ml-auto text-xs font-semibold">current</span>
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
{/snippet}

<div class="bg-background flex min-h-screen flex-col md:flex-row">
  <a
    href="#main"
    class="bg-primary text-primary-foreground sr-only px-4 py-2 focus:not-sr-only focus:absolute focus:top-2 focus:left-2 focus:z-50"
  >
    Skip to content
  </a>

  <!-- Mobile gets a bar, not the entire sidebar stacked above the content. -->
  <header
    class="border-sidebar-border bg-sidebar sticky top-0 z-30 flex h-14 items-center gap-2 border-b px-3 md:hidden"
  >
    <Sheet.Root bind:open={mobileNavOpen}>
      <Sheet.Trigger>
        {#snippet child({ props })}
          <Button {...props} variant="ghost" size="icon-sm" aria-label="Open menu">
            <MenuIcon class="size-5" />
          </Button>
        {/snippet}
      </Sheet.Trigger>
      <Sheet.Content side="left" class="w-72 gap-0 p-0">
        <Sheet.Header class="border-b">
          <Sheet.Title>{data.selected.name}</Sheet.Title>
        </Sheet.Header>
        <div class="flex flex-1 flex-col gap-5 overflow-y-auto p-3">
          {@render orgSwitcher()}
          {@render navLinks(() => (mobileNavOpen = false))}
        </div>
        <div class="border-sidebar-border border-t p-3">{@render accountMenu()}</div>
      </Sheet.Content>
    </Sheet.Root>
    <span class="truncate text-sm font-semibold">{data.selected.name}</span>
  </header>

  <aside
    class="border-sidebar-border bg-sidebar hidden shrink-0 flex-col gap-5 border-r p-3 md:sticky md:top-0 md:flex md:h-screen md:w-64"
  >
    <a href={orgHref('/dashboard')} class="px-3 py-1 text-base tracking-tight">bmscore</a>
    {@render orgSwitcher()}
    {@render navLinks(undefined)}
    <div class="border-sidebar-border mt-auto border-t pt-3">
      {@render accountMenu()}
    </div>
  </aside>

  <!--
    Page padding lives here rather than on each page. Five of the twelve pages declared
    their own wrapper and the other five rendered flush against the viewport edge; the
    record grid opts back out, because it is a full-height layout that must bleed.
  -->
  <main id="main" class="min-w-0 flex-1 overflow-x-hidden p-6 lg:p-8">
    {@render children()}
  </main>
</div>
