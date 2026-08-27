'use client';

import { useRef } from 'react';
import NextLink from 'next/link';
import { Avatar, Box, Button, Flex, Icon, Text } from '@chakra-ui/react';
import { LuChevronsUpDown, LuBuilding2, LuLogOut, LuUserCog } from 'react-icons/lu';
import { initialsFor } from '@/lib/people';
import {
  MenuContent,
  MenuItem,
  MenuItemGroup,
  MenuRoot,
  MenuSeparator,
  MenuTrigger,
} from '@/components/ui/menu';

export interface ProfileMenuOrganisation {
  organisation_id: string;
  name: string;
}

interface ProfileMenuProps {
  /** What to call the person — their display name, or their email if we have no name. */
  name: string;
  /** Shown under the name when it adds something. `null` while the profile is unknown. */
  email: string | null;
  organisationName: string;
  role: string;
  organisations: ProfileMenuOrganisation[];
  currentOrganisationId: string;
  /** Server Actions, passed down as props — this component holds no server logic. */
  onSignOut: () => Promise<void>;
  onSwitchOrganisation: (formData: FormData) => Promise<void>;
  /** Avatar only, to match a collapsed rail. */
  collapsed?: boolean;
}

/**
 * The account control, pinned bottom-left of both sidebars.
 *
 * This replaces the standalone "Sign out" button the old header carried. Sign-out is
 * still a `<form>` posting to a Server Action, never a link, because a GET logout lets
 * any page sign the user out with an `<img>` tag — Server Actions are POST-only and
 * origin-checked, which is the same protection without hand-rolling it.
 *
 * The forms sit *outside* the menu and are submitted by ref from `onSelect`. A submit
 * button nested inside a `MenuItem` never fires: selecting an item closes the menu,
 * which unmounts the portalled content — and the form with it — before the browser
 * gets to the submit. Keeping the form outside the portal is what makes the click work.
 */
export function ProfileMenu({
  name,
  email,
  organisationName,
  role,
  organisations,
  currentOrganisationId,
  onSignOut,
  onSwitchOrganisation,
  collapsed = false,
}: ProfileMenuProps) {
  const signOutForm = useRef<HTMLFormElement>(null);
  const switchForm = useRef<HTMLFormElement>(null);
  const switchTarget = useRef<HTMLInputElement>(null);

  const initials = initialsFor(name);
  // The email only earns its line when it is not already the name. For a profile with
  // no display name the two are identical, and repeating it would push the organisation
  // — the thing that actually changes as you switch — out of the menu button.
  const secondary = email && email !== name ? email : `${organisationName} · ${role}`;

  function switchTo(organisationId: string) {
    if (!switchTarget.current || !switchForm.current) return;
    switchTarget.current.value = organisationId;
    switchForm.current.requestSubmit();
  }

  return (
    <>
      <MenuRoot positioning={{ placement: 'top-start' }}>
        <MenuTrigger asChild>
          <Button
            variant="ghost"
            width="full"
            height="auto"
            px={2}
            py={2}
            justifyContent={collapsed ? 'center' : 'flex-start'}
            borderRadius="l2"
            aria-label={collapsed ? `${name} · ${organisationName}` : undefined}
          >
            {collapsed ? (
              <Avatar.Root size="xs">
                <Avatar.Fallback>{initials}</Avatar.Fallback>
              </Avatar.Root>
            ) : (
              <Flex align="center" gap={2.5} width="full" minW={0}>
                <Avatar.Root size="xs" flexShrink={0}>
                  <Avatar.Fallback>{initials}</Avatar.Fallback>
                </Avatar.Root>
                <Box textAlign="left" minW={0} flex="1">
                  <Text fontSize="xs" fontWeight="semibold" truncate>
                    {name}
                  </Text>
                  <Text fontSize="2xs" color="fg.muted" truncate>
                    {secondary}
                  </Text>
                </Box>
                <Icon as={LuChevronsUpDown} boxSize={3.5} color="fg.muted" flexShrink={0} />
              </Flex>
            )}
          </Button>
        </MenuTrigger>

        <MenuContent minW="14rem">
          <MenuItem value="account" asChild>
            <NextLink href="/account">
              <Icon as={LuUserCog} boxSize={4} />
              Account
            </NextLink>
          </MenuItem>

          {organisations.length > 1 ? (
            <>
              <MenuSeparator />
              <MenuItemGroup title="Organisations">
                {organisations.map((organisation) => (
                  <MenuItem
                    key={organisation.organisation_id}
                    value={organisation.organisation_id}
                    disabled={organisation.organisation_id === currentOrganisationId}
                    onSelect={() => switchTo(organisation.organisation_id)}
                  >
                    <Icon as={LuBuilding2} boxSize={4} />
                    {organisation.name}
                  </MenuItem>
                ))}
              </MenuItemGroup>
            </>
          ) : null}

          <MenuSeparator />
          <MenuItem
            value="sign-out"
            color="fg.error"
            _hover={{ bg: 'bg.error' }}
            onSelect={() => signOutForm.current?.requestSubmit()}
          >
            <Icon as={LuLogOut} boxSize={4} />
            Sign out
          </MenuItem>
        </MenuContent>
      </MenuRoot>

      <form ref={signOutForm} action={onSignOut} hidden />
      <form ref={switchForm} action={onSwitchOrganisation} hidden>
        <input ref={switchTarget} type="hidden" name="organisation_id" defaultValue="" />
      </form>
    </>
  );
}
