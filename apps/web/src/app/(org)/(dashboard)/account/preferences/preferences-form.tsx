'use client';

import { useActionState, useEffect, useState } from 'react';
import {
  Button,
  Card,
  DataList,
  Field,
  Input,
  NativeSelect,
  SimpleGrid,
  Stack,
  Text,
} from '@chakra-ui/react';
import { Checkbox } from '@/components/ui/checkbox';
import { FormAlert } from '@/components/form-alert';
import {
  DATE_FORMAT_OPTIONS,
  formatCalendarDate,
  formatInstant,
  type DisplayPreferences,
} from '@/lib/format';
import { updatePreferencesAction, type AccountState } from '../actions';

export interface NotificationPreferences {
  approvals?: boolean;
  workflow_failures?: boolean;
  membership_changes?: boolean;
  product_updates?: boolean;
}

/**
 * Locale, timezone, date format and which emails to send.
 *
 * The preview at the bottom is not decoration. It shows a calendar date and an instant
 * side by side, formatted by the two functions in `lib/format.ts`, because the single
 * most confusing thing about these settings is that **timezone does not apply to
 * both** — and the fastest way to explain that is to let somebody set the zone to Tokyo
 * and watch the calendar date not move.
 *
 * Every notification checkbox defaults to on when the stored value is absent. A person
 * who has never opened this page should not have been silently muted for an approval
 * waiting on them.
 */
export function PreferencesForm({
  preferences,
  notifications,
  timezones,
}: {
  preferences: DisplayPreferences;
  notifications: NotificationPreferences;
  timezones: string[];
}) {
  const [state, formAction, pending] = useActionState<AccountState, FormData>(
    updatePreferencesAction,
    {},
  );

  /**
   * The three display fields, held here so the preview can react as they change.
   *
   * **Controlled, not `defaultValue`.** They started uncontrolled, and after a save the
   * server re-rendered with the newly stored values while the DOM kept the selects on
   * their original options — so the page showed "UTC" above a preview reading
   * Vancouver, which looks exactly like a save that silently failed. One source of
   * truth for what is on screen is the fix.
   */
  const [draft, setDraft] = useState<DisplayPreferences>(preferences);

  // Re-seed when the server sends new values — after a successful save, and after a
  // navigation back to this tab. Keyed on the primitives rather than the object, which
  // is a fresh identity on every render and would clobber typing.
  useEffect(() => {
    setDraft({
      locale: preferences.locale,
      timezone: preferences.timezone,
      date_format: preferences.date_format,
    });
  }, [preferences.locale, preferences.timezone, preferences.date_format]);

  return (
    <form action={formAction}>
      <Stack gap={5}>
        {state.error ? <FormAlert>{state.error}</FormAlert> : null}
        {state.ok ? <FormAlert status="success">Preferences saved.</FormAlert> : null}

        <SimpleGrid columns={{ base: 1, md: 3 }} gap={4}>
          <Field.Root>
            <Field.Label>Language</Field.Label>
            <Input
              name="locale"
              value={draft.locale ?? ''}
              placeholder="en-ZA"
              maxLength={35}
              // The value is read *now*, not inside the updater: React may invoke a
              // lazy state updater after the synthetic event has been cleaned up, and
              // `currentTarget` is null by then.
              onChange={(event) => {
                const locale = event.currentTarget.value;
                setDraft((current) => ({ ...current, locale }));
              }}
            />
            <Field.HelperText>A BCP 47 tag. Blank means en-GB.</Field.HelperText>
          </Field.Root>

          <Field.Root>
            <Field.Label>Timezone</Field.Label>
            <NativeSelect.Root>
              <NativeSelect.Field
                name="timezone"
                value={draft.timezone ?? ''}
                onChange={(event) => {
                  const timezone = event.currentTarget.value;
                  setDraft((current) => ({ ...current, timezone }));
                }}
              >
                <option value="">UTC (the default)</option>
                {timezones.map((zone) => (
                  <option key={zone} value={zone}>
                    {zone}
                  </option>
                ))}
              </NativeSelect.Field>
              <NativeSelect.Indicator />
            </NativeSelect.Root>
            <Field.HelperText>
              Used for times, never for calendar dates. Unset means UTC.
            </Field.HelperText>
          </Field.Root>

          <Field.Root>
            <Field.Label>Date format</Field.Label>
            <NativeSelect.Root>
              <NativeSelect.Field
                name="date_format"
                value={draft.date_format ?? 'iso'}
                onChange={(event) => {
                  const format = event.currentTarget.value as DisplayPreferences['date_format'];
                  setDraft((current) => ({ ...current, date_format: format }));
                }}
              >
                {DATE_FORMAT_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label} — {option.example}
                  </option>
                ))}
              </NativeSelect.Field>
              <NativeSelect.Indicator />
            </NativeSelect.Root>
          </Field.Root>
        </SimpleGrid>

        <Card.Root variant="subtle">
          <Card.Body>
            <Stack gap={3}>
              <Text fontSize="sm" fontWeight="medium">
                How things will read
              </Text>
              <DataList.Root orientation="horizontal" size="sm">
                <DataList.Item>
                  <DataList.ItemLabel>A date</DataList.ItemLabel>
                  <DataList.ItemValue>{formatCalendarDate('2026-03-01', draft)}</DataList.ItemValue>
                </DataList.Item>
                <DataList.Item>
                  <DataList.ItemLabel>A date and time</DataList.ItemLabel>
                  <DataList.ItemValue>
                    {formatInstant('2026-03-01T22:30:00.000Z', draft)}
                  </DataList.ItemValue>
                </DataList.Item>
              </DataList.Root>
              {/*
                The sentence that stops a bug report. A calendar date has no timezone —
                a deadline of 1 March is 1 March everywhere — and applying one to it is
                precisely how `2026-03-01` becomes 28 February for anybody west of
                Greenwich. The two rows above are formatted by two different functions
                for that reason.
              */}
              <Text fontSize="xs" color="fg.muted">
                Changing the timezone moves the second row and never the first. A calendar date
                is the same day everywhere; only an instant has a zone.
              </Text>
            </Stack>
          </Card.Body>
        </Card.Root>

        <Stack gap={2}>
          <Text fontSize="sm" fontWeight="medium">
            Email me about
          </Text>
          <Checkbox name="notify_approvals" defaultChecked={notifications.approvals ?? true}>
            Approvals waiting on me
          </Checkbox>
          <Checkbox
            name="notify_workflow_failures"
            defaultChecked={notifications.workflow_failures ?? true}
          >
            Automations that fail
          </Checkbox>
          <Checkbox
            name="notify_membership_changes"
            defaultChecked={notifications.membership_changes ?? true}
          >
            People joining or leaving my organisations
          </Checkbox>
          <Checkbox
            name="notify_product_updates"
            defaultChecked={notifications.product_updates ?? false}
          >
            Product updates
          </Checkbox>
          <Text fontSize="xs" color="fg.muted">
            Stored now and honoured when the notification centre ships. Nothing sends these
            emails yet.
          </Text>
        </Stack>

        <Button type="submit" alignSelf="flex-start" loading={pending}>
          Save preferences
        </Button>
      </Stack>
    </form>
  );
}
