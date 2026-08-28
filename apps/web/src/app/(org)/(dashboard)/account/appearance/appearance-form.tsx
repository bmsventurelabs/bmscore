'use client';

import { useTransition } from 'react';
import { useTheme } from 'next-themes';
import { Box, Card, Flex, Icon, Stack, Text } from '@chakra-ui/react';
import { LuMonitor, LuMoon, LuSun } from 'react-icons/lu';
import type { IconType } from 'react-icons';
import { updateThemeAction } from '../actions';

type ThemeChoice = 'system' | 'light' | 'dark';

const CHOICES: { value: ThemeChoice; label: string; description: string; icon: IconType }[] = [
  {
    value: 'light',
    label: 'Light',
    description: 'Always light, whatever this device is set to.',
    icon: LuSun,
  },
  {
    value: 'dark',
    label: 'Dark',
    description: 'Always dark, whatever this device is set to.',
    icon: LuMoon,
  },
  {
    value: 'system',
    label: 'Match this device',
    description: 'Follows the light or dark setting of whatever you are using.',
    icon: LuMonitor,
  },
];

/**
 * The colour-mode control.
 *
 * `components/ui/color-mode.tsx` has existed since the Chakra setup and was imported by
 * nothing — the provider was wired, `enableSystem` was off, and there was no way to
 * reach dark mode at all. This is the thing that was missing.
 *
 * Each choice does **two** things, and both are needed:
 *
 *   `setTheme` applies it here, immediately, with no round trip. A theme switch that
 *   waited for a server response would flash.
 *
 *   `updateThemeAction` stores it on the profile, so the next browser this person signs
 *   in from starts the way they left it rather than at the default.
 *
 * The write is fired inside a transition and its result is ignored: the visible change
 * has already happened, and failing to persist a colour preference is not worth an
 * error message on a settings page.
 */
export function AppearanceForm({ stored }: { stored: ThemeChoice | undefined }) {
  const { theme, setTheme } = useTheme();
  const [, startTransition] = useTransition();

  // `theme` is what next-themes holds — which after `ThemeSync` agrees with the stored
  // value, and before hydration is undefined. Falling back to `stored` keeps the
  // selected card correct on the server-rendered pass rather than flashing to light.
  const current = (theme as ThemeChoice | undefined) ?? stored ?? 'light';

  function choose(value: ThemeChoice) {
    setTheme(value);
    startTransition(() => {
      const data = new FormData();
      data.set('theme', value);
      void updateThemeAction(data);
    });
  }

  return (
    <Stack gap={3}>
      <Flex gap={3} wrap="wrap">
        {CHOICES.map((choice) => {
          const selected = current === choice.value;
          return (
            /*
              `asChild` rather than `as="button"`: `CardRootProps` is
              `HTMLChakraProps<'div'>`, so `as` restyles the element without widening
              its props and `type` does not typecheck on it. `asChild` merges the card's
              styles onto a real `<button>`, which keeps the attribute and the types.
            */
            <Card.Root
              key={choice.value}
              textAlign="left"
              width={{ base: 'full', sm: '15rem' }}
              cursor="pointer"
              borderWidth="2px"
              borderColor={selected ? 'border.selected' : 'border'}
              _hover={{ borderColor: selected ? 'border.selected' : 'border.strong' }}
              transition="border-color 0.12s"
              asChild
            >
              <button type="button" onClick={() => choose(choice.value)} aria-pressed={selected}>
              <Card.Body>
                <Stack gap={2}>
                  <Box>
                    <Icon as={choice.icon} boxSize={5} />
                  </Box>
                  <Text fontSize="sm" fontWeight="semibold">
                    {choice.label}
                  </Text>
                  <Text fontSize="xs" color="fg.muted">
                    {choice.description}
                  </Text>
                </Stack>
              </Card.Body>
              </button>
            </Card.Root>
          );
        })}
      </Flex>

      <Text fontSize="xs" color="fg.muted">
        Saved to your account, so it follows you to your next browser.
      </Text>
    </Stack>
  );
}
