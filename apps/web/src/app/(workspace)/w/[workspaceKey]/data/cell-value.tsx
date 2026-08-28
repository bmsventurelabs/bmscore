'use client';

import { Badge, Flex, Icon, Text } from '@chakra-ui/react';
import { LuCheck, LuLink, LuPaperclip, LuUser, LuX } from 'react-icons/lu';
import { useDisplayPreferences } from '@/components/display-preferences';
import { formatCalendarDate, formatInstant } from '@/lib/format';
import { isResolved, labelFor, type PeopleIndex } from '@/lib/people';
import type { AttachedFile, FieldView, LinkedRecord, RecordFieldValue } from '@/lib/server/api';

/**
 * One cell, rendered read-only.
 *
 * The union it takes is the one the API returns: scalars for column-backed fields,
 * `LinkedRecord[]` for relationships and `AttachedFile[]` for attachments. Those two
 * arrive already hydrated with the list — one query per relationship field and one for
 * all file fields, not one per row — so nothing here needs to fetch.
 */
export function CellValue({
  field,
  value,
  people = {},
}: {
  field: FieldView;
  value: RecordFieldValue;
  /**
   * The organisation directory, already resolved. Passed down rather than fetched so a
   * page of 200 rows costs one directory request, not one per `user` cell.
   */
  people?: PeopleIndex;
}) {
  // From context rather than a prop: the callers between here and the layout are a
  // table, a row and a drawer, none of which has any business knowing about locales.
  const preferences = useDisplayPreferences();

  if (value === null || value === undefined || value === '') {
    return (
      <Text as="span" color="fg.subtle" fontSize="sm">
        —
      </Text>
    );
  }

  switch (field.type) {
    case 'boolean':
      return (
        <Icon
          asChild
          boxSize={4}
          color={value === true ? 'fg.success' : 'fg.subtle'}
          aria-label={value === true ? 'Yes' : 'No'}
        >
          {value === true ? <LuCheck /> : <LuX />}
        </Icon>
      );

    case 'single_select':
      return (
        <Badge size="sm" variant="subtle">
          {String(value)}
        </Badge>
      );

    case 'date':
      // The API casts DATE columns to text so they arrive as `YYYY-MM-DD`. Parsing that
      // with `new Date()` would read it as UTC midnight and shift the day for anyone
      // west of Greenwich — which is exactly why `formatCalendarDate` rearranges the
      // string's parts and never constructs a Date. The person's timezone is
      // deliberately not consulted here: a calendar date is the same day everywhere.
      return (
        <Text as="span" fontSize="sm">
          {formatCalendarDate(String(value), preferences)}
        </Text>
      );

    case 'datetime':
      // An instant, so the zone applies — the one half of the pair that has one.
      return (
        <Text as="span" fontSize="sm">
          {formatInstant(String(value), preferences)}
        </Text>
      );

    case 'number':
      return (
        <Text as="span" fontSize="sm" fontVariantNumeric="tabular-nums">
          {String(value)}
        </Text>
      );

    case 'user': {
      // A `user` field holds a Cognito `sub`, which is meaningless to read. The
      // directory turns it into a name; when it cannot — the person has left the
      // organisation, so there is no membership row left to name them by — the id is
      // shown muted rather than replaced by a placeholder that claims more than we know.
      const userId = String(value);
      const known = isResolved(people, userId);
      return (
        <Flex as="span" align="center" gap={1.5} minW={0}>
          <Icon asChild boxSize={3.5} color="fg.muted">
            <LuUser />
          </Icon>
          <Text
            as="span"
            fontSize="sm"
            truncate
            color={known ? undefined : 'fg.subtle'}
            title={known ? undefined : 'No longer a member of this organisation'}
          >
            {labelFor(people, userId)}
          </Text>
        </Flex>
      );
    }

    case 'relationship': {
      const links = Array.isArray(value) ? (value as LinkedRecord[]) : [];
      if (links.length === 0) {
        return (
          <Text as="span" color="fg.subtle" fontSize="sm">
            —
          </Text>
        );
      }
      return (
        <Flex as="span" align="center" gap={1} wrap="wrap">
          {links.slice(0, 3).map((link) => (
            <Badge key={link.id} size="sm" variant="outline">
              <LuLink />
              {/* A collection with no text-ish field has no label to show, so the id
                  stands in rather than an empty chip. */}
              {link.label ?? `#${link.id}`}
            </Badge>
          ))}
          {links.length > 3 ? (
            <Text as="span" fontSize="xs" color="fg.muted">
              +{links.length - 3}
            </Text>
          ) : null}
        </Flex>
      );
    }

    case 'file': {
      const files = Array.isArray(value) ? (value as AttachedFile[]) : [];
      if (files.length === 0) {
        return (
          <Text as="span" color="fg.subtle" fontSize="sm">
            —
          </Text>
        );
      }
      return (
        <Flex as="span" align="center" gap={1.5} minW={0}>
          <Icon asChild boxSize={3.5} color="fg.muted">
            <LuPaperclip />
          </Icon>
          <Text as="span" fontSize="sm" truncate>
            {files.length === 1 ? files[0]!.file_name : `${files.length} files`}
          </Text>
        </Flex>
      );
    }

    default:
      return (
        <Text as="span" fontSize="sm" truncate>
          {String(value)}
        </Text>
      );
  }
}
