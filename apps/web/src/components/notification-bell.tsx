'use client';

import { useRef } from 'react';
import NextLink from 'next/link';
import { Badge, Box, Button, Flex, Icon, Stack, Text } from '@chakra-ui/react';
import { LuBell, LuCircleCheckBig, LuTriangleAlert, LuUserPlus } from 'react-icons/lu';
import type { IconType } from 'react-icons';
import { useDisplayPreferences } from '@/components/display-preferences';
import { formatInstant } from '@/lib/format';
import type { NotificationView } from '@/lib/server/api';
import { MenuContent, MenuItem, MenuRoot, MenuSeparator, MenuTrigger } from '@/components/ui/menu';

const ICONS: Record<NotificationView['kind'], IconType> = {
  'approval.requested': LuCircleCheckBig,
  'workflow.failed': LuTriangleAlert,
  'member.joined': LuUserPlus,
};

/**
 * The bell, pinned in the sidebar above the profile menu.
 *
 * **It does not poll.** The badge is server-rendered with the page it sits on, so it is
 * as fresh as the last navigation and no fresher. A five-second poll on every open tab,
 * per user, against a per-tenant Aurora cluster that the economy capacity policy exists
 * to let sleep, would be a standing load on every customer to shave seconds off a
 * notice. If real-time matters later it should arrive as a push, not a timer.
 *
 * Marking read is a Server Action rather than a fetch, for the same reason sign-out is:
 * the forms live outside the menu's portal and are submitted by ref, because selecting
 * a menu item closes the menu and unmounts anything inside it before a nested submit
 * can fire.
 */
export function NotificationBell({
  notifications,
  unread,
  onMarkAllRead,
  collapsed = false,
}: {
  notifications: NotificationView[];
  unread: number;
  onMarkAllRead: () => Promise<void>;
  collapsed?: boolean;
}) {
  const markAllForm = useRef<HTMLFormElement>(null);
  const preferences = useDisplayPreferences();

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
            aria-label={unread > 0 ? `Notifications, ${String(unread)} unread` : 'Notifications'}
            position="relative"
          >
            <Icon as={LuBell} boxSize={4} />
            {collapsed ? null : (
              <Box flex="1" textAlign="left">
                Notifications
              </Box>
            )}
            {unread > 0 ? (
              <Badge size="sm" variant="solid" colorPalette="red" borderRadius="full">
                {unread > 99 ? '99+' : unread}
              </Badge>
            ) : null}
          </Button>
        </MenuTrigger>

        <MenuContent minW="20rem" maxW="24rem">
          {notifications.length === 0 ? (
            <Box px={3} py={4}>
              <Text fontSize="sm" color="fg.muted">
                Nothing yet. Approvals waiting on you, automations that fail and people joining will
                appear here.
              </Text>
            </Box>
          ) : (
            <>
              {notifications.slice(0, 8).map((notification) => {
                const body = (
                  <Flex gap={2.5} align="flex-start" width="full" minW={0}>
                    <Icon
                      as={ICONS[notification.kind]}
                      boxSize={4}
                      mt={0.5}
                      flexShrink={0}
                      color={notification.read ? 'fg.subtle' : 'fg'}
                    />
                    <Stack gap={0.5} minW={0} flex="1">
                      <Text
                        fontSize="sm"
                        fontWeight={notification.read ? 'normal' : 'semibold'}
                        lineClamp={2}
                      >
                        {notification.title}
                      </Text>
                      {notification.body ? (
                        <Text fontSize="xs" color="fg.muted" lineClamp={2}>
                          {notification.body}
                        </Text>
                      ) : null}
                      <Text fontSize="2xs" color="fg.subtle">
                        {formatInstant(notification.created_at, preferences)}
                      </Text>
                    </Stack>
                  </Flex>
                );

                return notification.link ? (
                  <MenuItem key={notification.id} value={notification.id} asChild>
                    <NextLink href={notification.link}>{body}</NextLink>
                  </MenuItem>
                ) : (
                  <MenuItem key={notification.id} value={notification.id}>
                    {body}
                  </MenuItem>
                );
              })}

              {unread > 0 ? (
                <>
                  <MenuSeparator />
                  <MenuItem
                    value="mark-all-read"
                    onSelect={() => markAllForm.current?.requestSubmit()}
                  >
                    Mark all as read
                  </MenuItem>
                </>
              ) : null}
            </>
          )}
        </MenuContent>
      </MenuRoot>

      <form ref={markAllForm} action={onMarkAllRead} hidden />
    </>
  );
}
