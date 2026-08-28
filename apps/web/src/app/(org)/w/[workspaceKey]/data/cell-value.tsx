'use client';

import { Badge, Flex, Icon, Text } from '@chakra-ui/react';
import { LuCheck, LuLink, LuPaperclip, LuUser } from 'react-icons/lu';
import { useDisplayPreferences } from '@/components/display-preferences';
import { formatCalendarDate, formatInstant } from '@/lib/format';
import { initialsFor, isResolved, labelFor, type PeopleIndex } from '@/lib/people';
import { toneForChoice } from '@/lib/select-tone';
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
      <Text display="block" color="fg.subtle" fontSize="sm">
        —
      </Text>
    );
  }

  switch (field.type) {
    case 'boolean':
      /*
        A box, not a bare tick. In a dense grid a floating ✓/✗ reads as decoration; the
        outline gives the column a consistent left edge down the page, which is what makes
        a run of checkboxes scannable.
      */
      return (
        <Flex
          as="span"
          align="center"
          justify="center"
          boxSize={4}
          borderWidth="1px"
          borderRadius="sm"
          borderColor={value === true ? 'brand.primary' : 'border.strong'}
          bg={value === true ? 'brand.primary' : 'transparent'}
          color={value === true ? 'brand.primaryFg' : 'transparent'}
          aria-label={value === true ? 'Yes' : 'No'}
          role="img"
        >
          <Icon asChild boxSize={3}>
            <LuCheck />
          </Icon>
        </Flex>
      );

    case 'single_select':
      /*
        Coloured, and derived from the text. The backend stores no colour on a choice,
        so every select value used to be the same grey chip — which defeats the point of
        a status column, whose job is to let you see the shape of a table without reading
        it. `toneForChoice` explains why the colour is derived rather than semantic.
      */
      return (
        <Badge size="sm" variant="subtle" colorPalette={toneForChoice(String(value))}>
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
        <Text display="block" fontSize="sm" truncate>
          {formatCalendarDate(String(value), preferences)}
        </Text>
      );

    case 'datetime':
      // An instant, so the zone applies — the one half of the pair that has one.
      return (
        <Text display="block" fontSize="sm" truncate>
          {formatInstant(String(value), preferences)}
        </Text>
      );

    case 'number':
      return (
        <Text display="block" fontSize="sm" fontVariantNumeric="tabular-nums" truncate>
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
      const label = labelFor(people, userId);
      return (
        <Flex as="span" align="center" gap={2} minW={0}>
          {/*
            Initials rather than the same person glyph on every row. A column of identical
            icons carries no information; initials distinguish two people at a glance,
            which is the whole reason a person field is a column.

            Someone the directory cannot name gets a neutral placeholder and their raw id
            — see the note below on why that is the honest answer.
          */}
          <Flex
            as="span"
            align="center"
            justify="center"
            boxSize="1.25rem"
            flexShrink={0}
            borderRadius="full"
            bg={known ? 'brand.primarySubtle' : 'bg.muted'}
            color={known ? 'brand.primary' : 'fg.subtle'}
            fontSize="2xs"
            fontWeight="bold"
            lineHeight={1}
            aria-hidden
          >
            {known ? initialsFor(label) : <LuUser />}
          </Flex>
          <Text
            as="span"
            fontSize="sm"
            truncate
            color={known ? undefined : 'fg.subtle'}
            title={known ? undefined : 'No longer a member of this organisation'}
          >
            {label}
          </Text>
        </Flex>
      );
    }

    case 'relationship': {
      const links = Array.isArray(value) ? (value as LinkedRecord[]) : [];
      if (links.length === 0) {
        return (
          <Text display="block" color="fg.subtle" fontSize="sm">
            —
          </Text>
        );
      }
      return (
        <Flex as="span" align="center" gap={1} wrap="wrap" minW={0}>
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
          <Text display="block" color="fg.subtle" fontSize="sm">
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
      /*
        `display="block"`, not `as="span"`. Chakra's `truncate` is
        `overflow: hidden; text-overflow: ellipsis; white-space: nowrap`, and none of
        those do anything to a non-replaced *inline* box — so a long_text value ignored
        the cell's `maxWidth` and painted straight over the columns beside it. The cell
        clips too; both halves are needed.
      */
      return (
        <Text display="block" fontSize="sm" truncate>
          {String(value)}
        </Text>
      );
  }
}
