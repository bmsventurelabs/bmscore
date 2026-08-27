import { Badge, Button, Flex, Stack, Text } from '@chakra-ui/react';
import { StatusBadge } from '@/components/status-badge';
import type { OrganisationSummary } from '@/lib/server/api';
import { switchOrganisationAction } from '@/lib/server/organisation-switch';

/**
 * A Server Component, so the switch form can post straight to the Server Action without
 * any client JavaScript. Switching writes a cookie, and Next.js only permits cookie
 * writes from a Server Action — which is also why this is a form and not a link.
 */
export function OrganisationList({
  organisations,
  currentOrganisationId,
}: {
  organisations: OrganisationSummary[];
  currentOrganisationId: string;
}) {
  return (
    <Stack gap={0} separator={<Flex borderTopWidth="1px" borderColor="border" />}>
      {organisations.map((organisation) => {
        const current = organisation.organisation_id === currentOrganisationId;
        return (
          <Flex
            key={organisation.organisation_id}
            align="center"
            justify="space-between"
            gap={3}
            py={3}
          >
            <Stack gap={0.5} minW={0}>
              <Flex align="center" gap={2}>
                <Text fontWeight="medium" truncate>
                  {organisation.name}
                </Text>
                {current ? (
                  <Badge size="sm" variant="subtle">
                    Current
                  </Badge>
                ) : null}
              </Flex>
              <Flex align="center" gap={2}>
                <Text fontSize="xs" color="fg.muted">
                  {organisation.role}
                </Text>
                <StatusBadge status={organisation.tenant_status} />
              </Flex>
            </Stack>

            {current ? null : (
              <form action={switchOrganisationAction}>
                <input
                  type="hidden"
                  name="organisation_id"
                  value={organisation.organisation_id}
                />
                <Button type="submit" variant="outline" size="xs">
                  Switch
                </Button>
              </form>
            )}
          </Flex>
        );
      })}
    </Stack>
  );
}
