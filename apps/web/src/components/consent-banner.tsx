'use client';

import { useTransition } from 'react';
import NextLink from 'next/link';
import { Box, Button, Flex, Link as ChakraLink, Stack, Text } from '@chakra-ui/react';
import { decideCookiesAction } from '@/lib/server/compliance-actions';

/**
 * The cookie banner.
 *
 * Shown only when the decision is **absent** — not when it is `false`. That distinction
 * is the whole reason `analytics_cookies` is a tri-state rather than a boolean: a banner
 * that cannot tell "declined" from "not asked" re-asks the person who already said no.
 *
 * Accept and decline are equally prominent, and decline is not hidden behind a
 * "manage preferences" step. A consent flow where refusing takes more clicks than
 * agreeing is one that has been designed to produce a particular answer.
 *
 * **There are no non-essential cookies yet.** The app sets four, all of them session and
 * preference: the access and refresh tokens, the current organisation and workspace, and
 * a display-only email. That is said in the copy rather than implied, because a banner
 * asking about analytics that do not exist would be theatre.
 */
export function ConsentBanner() {
  const [pending, startTransition] = useTransition();

  function decide(accept: boolean) {
    startTransition(() => {
      const data = new FormData();
      data.set('accept', String(accept));
      void decideCookiesAction(data);
    });
  }

  return (
    <Box
      position="fixed"
      bottom={0}
      left={0}
      right={0}
      zIndex={50}
      bg="bg.panel"
      borderTopWidth="1px"
      borderColor="border"
      px={{ base: 4, md: 6 }}
      py={4}
      shadow="lg"
    >
      <Flex
        maxW="6xl"
        mx="auto"
        gap={4}
        align={{ base: 'stretch', md: 'center' }}
        direction={{ base: 'column', md: 'row' }}
      >
        <Stack gap={1} flex="1">
          <Text fontSize="sm" fontWeight="medium">
            Cookies
          </Text>
          <Text fontSize="sm" color="fg.muted">
            We use cookies to keep you signed in and to remember which organisation you were
            looking at. Those are essential and cannot be turned off. We do not currently set
            any analytics cookies — this asks whether we may if that changes.{' '}
            <ChakraLink asChild fontWeight="medium">
              <NextLink href="/legal/privacy">Read more</NextLink>
            </ChakraLink>
          </Text>
        </Stack>

        <Flex gap={2} flexShrink={0}>
          <Button size="sm" variant="outline" loading={pending} onClick={() => decide(false)}>
            Decline
          </Button>
          <Button size="sm" loading={pending} onClick={() => decide(true)}>
            Accept
          </Button>
        </Flex>
      </Flex>
    </Box>
  );
}
