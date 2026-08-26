import { Alert } from '@chakra-ui/react';

/**
 * Inline form feedback. Deliberately inline rather than a toast: these messages
 * report something the user has to act on, and a toast that disappears takes the
 * instructions with it.
 */
export function FormAlert({
  status = 'error',
  children,
}: {
  status?: 'error' | 'success' | 'info';
  children: React.ReactNode;
}) {
  return (
    <Alert.Root status={status}>
      <Alert.Indicator />
      <Alert.Content>
        <Alert.Description>{children}</Alert.Description>
      </Alert.Content>
    </Alert.Root>
  );
}
