import { Badge } from '@chakra-ui/react';
import { publishState, type PublishInput } from '@/lib/publish-state';

/**
 * One chip saying whether what you are looking at is what is running.
 *
 * Shared by both versioned editors and both list panels — `lib/publish-state.ts` holds
 * the ladder and why it is ordered the way it is. The version numbers ride in the
 * `title`, not the label: they matter at the moment of publishing, not while orienting.
 */
const TONES = {
  published: 'green',
  draft: 'orange',
  unpublished: 'gray',
  disabled: 'gray',
} as const;

export function PublishBadge(props: PublishInput & { size?: 'sm' | 'md' }) {
  const { size = 'sm', ...input } = props;
  const state = publishState(input);

  return (
    <Badge
      size={size}
      variant="subtle"
      colorPalette={TONES[state.tone]}
      title={state.detail ?? undefined}
    >
      {state.label}
    </Badge>
  );
}
