'use client';

import { useState } from 'react';
import { Flex, Icon, Text } from '@chakra-ui/react';
import { LuChevronDown } from 'react-icons/lu';
import { DrawerBackdrop, DrawerContent, DrawerRoot } from '@/components/ui/drawer';
import { ToolbarButton } from '@/components/ui/toolbar-button';
import { BELOW_MD, useMediaQuery } from '@/components/use-media-query';
import * as InspectorPanel from './inspector-panel';

/**
 * The secondary list every tool has — tables, automations, agents — and what becomes of
 * it when there is no room.
 *
 * ## The problem this exists to solve
 *
 * The list is 15rem. On a 375px screen that is 240 of 375 pixels, leaving about 135 for
 * the thing you came to look at: a data grid you cannot read, a canvas you cannot see, an
 * instructions box two words wide. Three panes shrunk until none of them works is worse
 * than one pane that works, which is the rule this responsive pass set for itself.
 *
 * So below `md` the list is not narrowed, it is **moved**: a full-width button naming the
 * section, and the same list inside a drawer. Nothing is hidden and nothing is
 * reformatted — it is the identical `children`, in a container with room for them.
 *
 * ## Why the trigger is a row rather than a floating button
 *
 * A fixed button over the content is one more thing covering a screen already short of
 * space, and it has to guess a corner no tool is using. A row at the top of the column
 * costs 2.5rem once, sits where a heading would, and reads as navigation.
 *
 * Choosing an item closes the drawer — the click lands on a link, so without this the
 * list would still be sitting over the thing it just navigated to.
 */
export function ToolSidebar({
  /** What the list is of: "Tables", "Automations", "Agents". */
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const narrow = useMediaQuery(BELOW_MD);

  return (
    <>
      {narrow ? (
        <Flex
          flexShrink={0}
          align="center"
          px={3}
          py={2}
          borderBottomWidth="1px"
          borderColor="border"
          bg="bg.panel"
        >
          <ToolbarButton type="button" onClick={() => setOpen(true)} aria-expanded={open}>
            <Text as="span" fontWeight="semibold">
              {title}
            </Text>
            <Icon asChild boxSize={3.5}>
              <LuChevronDown />
            </Icon>
          </ToolbarButton>
        </Flex>
      ) : (
        <InspectorPanel.Root side="start" width="narrow">
          {children}
        </InspectorPanel.Root>
      )}

      {narrow ? (
        <DrawerRoot
          open={open}
          onOpenChange={(event) => setOpen(event.open)}
          placement="start"
          size="xs"
        >
          <DrawerBackdrop />
          <DrawerContent>
            {/*
              The same `InspectorPanel.Root` the wide layout uses, and it has to be here:
              `children` are its slots, and a slot without its provider throws
              `useInspectorPanelStyles returned is 'undefined'` rather than rendering
              unstyled. `width="full"` overrides the 15rem — inside a drawer the panel
              *is* the container.

              The click handler closes the drawer after a choice. Every item is a link, so
              without it the list would stay open over the thing it just navigated to.
            */}
            <InspectorPanel.Root
              side="start"
              width="narrow"
              borderRightWidth={0}
              css={{ width: '100%' }}
              height="full"
              minH={0}
              onClick={() => setOpen(false)}
            >
              {children}
            </InspectorPanel.Root>
          </DrawerContent>
        </DrawerRoot>
      ) : null}
    </>
  );
}
