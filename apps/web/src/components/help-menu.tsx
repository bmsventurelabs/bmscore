'use client';

import { useState } from 'react';
import { Box, Button, Flex, Icon, Kbd, Stack, Text } from '@chakra-ui/react';
import { LuCircleHelp, LuKeyboard, LuScrollText } from 'react-icons/lu';
import {
  DialogBackdrop,
  DialogBody,
  DialogContent,
  DialogHeader,
  DialogRoot,
  DialogTitle,
} from '@/components/ui/dialog';
import { MenuContent, MenuItem, MenuRoot, MenuTrigger } from '@/components/ui/menu';

/**
 * The shortcuts this app actually has.
 *
 * Listed from one place so the dialog cannot drift from the handlers. Adding a shortcut
 * without adding it here is still possible — nothing enforces it — but the list being
 * beside the only other place shortcuts are registered makes the omission visible.
 */
const SHORTCUTS: { keys: string[]; what: string }[] = [
  { keys: ['⌘', 'K'], what: 'Open the command palette' },
  { keys: ['Ctrl', 'K'], what: 'The same, on Windows and Linux' },
  { keys: ['↑', '↓'], what: 'Move through the palette' },
  { keys: ['↵'], what: 'Open the highlighted result' },
  { keys: ['Esc'], what: 'Close the palette or a dialog' },
  { keys: ['Tab'], what: 'From the top of any page: skip to content' },
];

/**
 * Help, shortcuts and what changed.
 *
 * The changelog is a link rather than an embedded feed. A feed needs somewhere to fetch
 * from, and inventing an endpoint that serves a hard-coded array would be a stub that
 * lies about being connected to something — the same failure the `EmptyState` comment
 * warns about for Integrations. When there is a real changelog, this points at it.
 */
export function HelpMenu({ collapsed = false }: { collapsed?: boolean }) {
  const [shortcutsOpen, setShortcutsOpen] = useState(false);

  return (
    <>
      <MenuRoot positioning={{ placement: collapsed ? 'right-end' : 'top-start' }}>
        <MenuTrigger asChild>
          <Button
            variant="ghost"
            width="full"
            justifyContent={collapsed ? 'center' : 'flex-start'}
            px={collapsed ? 0 : 3}
            py={2}
            borderRadius="l2"
            fontSize="sm"
            fontWeight="medium"
            color="fg.muted"
            aria-label="Help"
          >
            <Icon as={LuCircleHelp} boxSize={4} />
            {collapsed ? null : (
              <Box flex="1" textAlign="left">
                Help
              </Box>
            )}
          </Button>
        </MenuTrigger>

        <MenuContent minW="14rem">
          <MenuItem value="shortcuts" onSelect={() => setShortcutsOpen(true)}>
            <Icon as={LuKeyboard} boxSize={4} />
            Keyboard shortcuts
          </MenuItem>
          <MenuItem value="changelog" asChild>
            <a
              href="https://github.com/wathugroup/bmscore/releases"
              target="_blank"
              rel="noreferrer"
            >
              <Icon as={LuScrollText} boxSize={4} />
              What&apos;s new
            </a>
          </MenuItem>
        </MenuContent>
      </MenuRoot>

      <DialogRoot
        open={shortcutsOpen}
        onOpenChange={(event) => setShortcutsOpen(event.open)}
        size="sm"
      >
        <DialogBackdrop />
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Keyboard shortcuts</DialogTitle>
          </DialogHeader>
          <DialogBody>
            <Stack gap={0} separator={<Box borderTopWidth="1px" borderColor="border" />}>
              {SHORTCUTS.map((shortcut) => (
                <Flex key={shortcut.what} justify="space-between" align="center" gap={4} py={2.5}>
                  <Text fontSize="sm">{shortcut.what}</Text>
                  <Flex gap={1} flexShrink={0}>
                    {shortcut.keys.map((key) => (
                      <Kbd key={key} size="sm">
                        {key}
                      </Kbd>
                    ))}
                  </Flex>
                </Flex>
              ))}
            </Stack>
          </DialogBody>
        </DialogContent>
      </DialogRoot>
    </>
  );
}
