'use client';

import { useEffect, useMemo, useState } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { Box, Flex, Input, Kbd, Stack, Text } from '@chakra-ui/react';
import { DialogBackdrop, DialogContent, DialogRoot } from '@/components/ui/dialog';
import { workspaceCommandTargets } from '@/lib/command-targets';

export interface CommandTarget {
  id: string;
  label: string;
  /** Shown greyed after the label — "Workspace", "Organisation", "Go to". */
  group: string;
  href: string;
  /** Extra words to match on that are not worth showing. */
  keywords?: string;
}

/**
 * The command palette — a **navigation** entry point, and deliberately only that.
 *
 * The roadmap draws the line explicitly: *"Search over records is a data feature and is
 * deliberately outside this roadmap."* That is not a scope dodge, it is a different
 * problem — searching records means a per-tenant index, a ranking decision and a
 * permission filter on every hit, and building a weak version of it inside a navigation
 * widget would make the good version harder to add later. So this matches destinations
 * the app already knows about, and nothing else.
 *
 * ## Matching
 *
 * Subsequence, not substring: typing `wsd` finds "Workspaces · Dispatch". It is what
 * every palette a person has used behaves like, and the alternative — requiring the
 * letters be adjacent — makes a palette feel broken for exactly the fast typists who
 * open one.
 */
function matches(query: string, target: CommandTarget): number | null {
  const haystack = `${target.group} ${target.label} ${target.keywords ?? ''}`.toLowerCase();
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) return 0;

  // A contiguous hit ranks above a scattered one, so "data" prefers "Data" to
  // "Dispatch automations".
  const direct = haystack.indexOf(needle);
  if (direct >= 0) return direct;

  let index = 0;
  let score = 1000;
  for (const char of needle) {
    const found = haystack.indexOf(char, index);
    if (found === -1) return null;
    score += found - index;
    index = found + 1;
  }
  return score;
}

export function CommandPalette({ targets }: { targets: CommandTarget[] }) {
  const router = useRouter();
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      // Cmd+K on a Mac, Ctrl+K elsewhere. `metaKey || ctrlKey` rather than sniffing the
      // platform: an external keyboard on a Mac and a Mac keyboard on Linux both exist,
      // and accepting either costs nothing.
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setOpen((current) => !current);
      }
    }

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  /*
    One palette exists, mounted by the organisation layout, because two would both bind
    Cmd-K. The workspace layout is below it and cannot pass anything up, so the
    workspace's own destinations are derived from the path instead — see
    `lib/command-targets.ts` for why that beats a registration context.
  */
  const all = useMemo(
    () => [...targets, ...workspaceCommandTargets(pathname)],
    [targets, pathname],
  );

  const results = useMemo(() => {
    return all
      .map((target) => ({ target, score: matches(query, target) }))
      .filter((entry): entry is { target: CommandTarget; score: number } => entry.score !== null)
      .sort((a, b) => a.score - b.score)
      .slice(0, 12)
      .map((entry) => entry.target);
  }, [all, query]);

  // Reset the highlight whenever the list changes underneath it, or Enter navigates to
  // whatever happens to be at an index that no longer means what it did.
  useEffect(() => {
    setActive(0);
  }, [query]);

  function go(target: CommandTarget | undefined) {
    if (!target) return;
    setOpen(false);
    setQuery('');
    router.push(target.href);
  }

  return (
    <DialogRoot
      open={open}
      onOpenChange={(event) => {
        setOpen(event.open);
        if (!event.open) setQuery('');
      }}
      placement="top"
      size="lg"
    >
      <DialogBackdrop />
      <DialogContent>
        <Box p={3} borderBottomWidth="1px" borderColor="border">
          <Input
            autoFocus
            value={query}
            placeholder="Go to…"
            variant="subtle"
            onChange={(event) => setQuery(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === 'ArrowDown') {
                event.preventDefault();
                setActive((current) => Math.min(current + 1, results.length - 1));
              } else if (event.key === 'ArrowUp') {
                event.preventDefault();
                setActive((current) => Math.max(current - 1, 0));
              } else if (event.key === 'Enter') {
                event.preventDefault();
                go(results[active]);
              }
            }}
          />
        </Box>

        <Stack gap={0} maxH="20rem" overflowY="auto" p={2}>
          {results.length === 0 ? (
            <Text fontSize="sm" color="fg.muted" px={2} py={3}>
              Nothing matches. The palette moves you around the app — searching your records is a
              different thing and is not here yet.
            </Text>
          ) : (
            results.map((target, index) => (
              /* `asChild`, not `as="button"` — see the note in `appearance-form.tsx`. */
              <Flex
                key={target.id}
                align="center"
                justify="space-between"
                gap={3}
                px={3}
                py={2}
                borderRadius="l2"
                textAlign="left"
                bg={index === active ? 'bg.selected' : 'transparent'}
                color={index === active ? 'fg.selected' : undefined}
                asChild
              >
                <button
                  type="button"
                  onMouseEnter={() => setActive(index)}
                  onClick={() => go(target)}
                >
                  <Text fontSize="sm" truncate>
                    {target.label}
                  </Text>
                  <Text fontSize="xs" color="fg.muted" flexShrink={0}>
                    {target.group}
                  </Text>
                </button>
              </Flex>
            ))
          )}
        </Stack>

        <Flex
          px={3}
          py={2}
          gap={3}
          borderTopWidth="1px"
          borderColor="border"
          color="fg.muted"
          fontSize="xs"
        >
          <Flex gap={1} align="center">
            <Kbd size="sm">↑</Kbd>
            <Kbd size="sm">↓</Kbd> to move
          </Flex>
          <Flex gap={1} align="center">
            <Kbd size="sm">↵</Kbd> to open
          </Flex>
          <Flex gap={1} align="center">
            <Kbd size="sm">esc</Kbd> to close
          </Flex>
        </Flex>
      </DialogContent>
    </DialogRoot>
  );
}
